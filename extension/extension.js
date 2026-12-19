/* Workspace Session Restore
 *
 * Captures the live window layout (apps, workspaces, positions) continuously
 * and restores it after login. Runs inside gnome-shell, so it works for both
 * Wayland and X11 windows.
 *
 * Trigger files in ~/.config/workspace-restore/:
 *   trigger-save    -> capture the current layout immediately
 *   trigger-restore -> restore (file may contain an alternative session path)
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const TAG = 'workspace-restore';
const HOME = GLib.get_home_dir();
const DIR = GLib.build_filenamev([HOME, '.config', 'workspace-restore']);
const SESSION = GLib.build_filenamev([DIR, 'session.json']);
const CONFIG = GLib.build_filenamev([DIR, 'config.json']);
const TRIG_SAVE = 'trigger-save';
const TRIG_RESTORE = 'trigger-restore';

const DEFAULTS = {
    autoRestore: true,      // restore automatically shortly after login
    restoreDelaySec: 3,
    autostartGraceSec: 6,   // let autostart apps show up before we spawn ours
    spawnIntervalMs: 600,
    debounceSaveSec: 45,    // save this long after the last window opened/closed
    blacklist: [],          // substrings matched against app key / argv0
};

// argv0 basenames that are plumbing, not a restorable user app
const SKIP_ARGV0 = [
    'bwrap', 'Xwayland', 'xwaylandvideobridge', 'mutter-x11-frames',
    'gnome-shell', 'gjs', 'gsd-', 'gnome-keyring-', 'ibus-', 'xdg-', 'gvfs',
    'at-spi', 'dbus-broker', 'polkit-', 'steamwebhelper', 'Xvfb', 'fcitx',
    'conky', 'node', 'python', 'python3',
];

const _decoder = new TextDecoder();

function log(msg) {
    console.log(`[${TAG}] ${msg}`);
}

function readFile(path) {
    try {
        const [, bytes] = GLib.file_get_contents(path);
        return _decoder.decode(bytes);
    } catch (e) {
        return null;
    }
}

function readArgv(pid) {
    const raw = readFile(`/proc/${pid}/cmdline`);
    if (!raw)
        return null;
    const argv = raw.split('\0').filter(s => s.length);
    return argv.length ? argv : null;
}

function readEnv(pid, name) {
    const raw = readFile(`/proc/${pid}/environ`);
    if (!raw)
        return null;
    for (const kv of raw.split('\0')) {
        if (kv.startsWith(`${name}=`))
            return kv.substring(name.length + 1);
    }
    return null;
}

function readCwd(pid) {
    try {
        return Gio.File.new_for_path(`/proc/${pid}/cwd`).read_symbolic_link(null);
    } catch (e) {
        return null;
    }
}

function winPid(win) {
    try {
        return win.get_pid();
    } catch (e) {
        return -1;
    }
}

function selfPid() {
    try {
        return GLib.get_pid();
    } catch (e) {
        return -1;
    }
}

function usableArgv(argv) {
    if (!argv)
        return false;
    const base = GLib.path_get_basename(argv[0]);
    return !SKIP_ARGV0.some(s =>
        s.endsWith('-') ? base.startsWith(s) : base === s);
}

function winId(win) {
    try {
        return win.get_id();
    } catch (e) {
        try {
            return win.get_stable_sequence();
        } catch (e2) {
            return -1;
        }
    }
}

function wmClass(win) {
    let wm = null;
    try {
        wm = win.get_wm_class();
    } catch (e) { /* ignore */ }
    if (!wm)
        return null;
    if (typeof wm === 'string')
        return wm;
    return wm[1] || wm[0] || null;
}

function wsIndexOf(win) {
    const wm = global.workspace_manager;
    const id = winId(win);
    for (let i = 0; i < wm.get_n_workspaces(); i++) {
        const ws = wm.get_workspace_by_index(i);
        if (ws.list_windows().some(w => winId(w) === id))
            return i;
    }
    return -1;
}

function wsContains(ws, win) {
    const id = winId(win);
    return ws.list_windows().some(w => winId(w) === id);
}

function findWindowById(id) {
    return global.display.get_tab_list(Meta.TabList.NORMAL_ALL, null)
        .find(w => winId(w) === id) ?? null;
}

class SessionManager {
    constructor() {
        this._config = { ...DEFAULTS };
        this._timers = [];
        this._lastSavedJson = null;
        this._dirtyTimer = null;
        this._restore = null;
        this._monitor = null;
        this._pendingSave = false;
        this._intervalId = 0;
        this._heartbeatId = 0;
        // winId → firstSeen timestamp for untitled windows we defer
        // claiming in ambiguous multi-window apps.
        this._untitled = new Map();
    }

    enable() {
        GLib.mkdir_with_parents(DIR, 0o755);
        this._loadConfig();

        this._display = global.display;
        this._createSig = this._display.connect('window-created',
            (display, win) => {
                let t = null;
                try {
                    t = win.get_title();
                } catch (e) { /* ignore */ }
                log(`window-created: ${t ?? '(untitled)'}`);
                this._onWindowCreated(win);
            });
        // MetaDisplay has no window-destroyed signal; the window manager has.
        this._destroySig = global.window_manager.connect('destroy',
            () => this._markDirty());

        this._monitor = Gio.File.new_for_path(DIR).monitor_directory(
            Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._monitor.connect('changed', (mon, file, _other, ev) => {
            if (ev === Gio.FileMonitorEvent.DELETED)
                return;
            const name = file.get_basename();
            if (name !== TRIG_SAVE && name !== TRIG_RESTORE)
                return;
            // The monitor delivers several events per trigger (create +
            // write + our own unlink); only act while the file exists.
            if (!file.query_exists(null))
                return;
            if (name === TRIG_SAVE) {
                this._requestSave(true);
                this._rmTrigger(name);
            } else if (name === TRIG_RESTORE) {
                const alt = (readFile(GLib.build_filenamev([DIR, name])) || '')
                    .trim();
                this._startRestore(alt.length ? alt : null);
                this._rmTrigger(name);
            }
        });

        // Safety net: periodic full save in case no window events happen.
        this._intervalId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, 600,
            () => {
                this._requestSave(false);
                return GLib.SOURCE_CONTINUE;
            });

        // Independent 5 s heartbeat: re-claims windows for the running
        // restore (robust against missed signals) and finalizes it on
        // deadline even if a timer chain ever dies.
        this._heartbeatId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT,
            5, () => {
                this._heartbeat();
                return GLib.SOURCE_CONTINUE;
            });

        // Baseline capture: only when no restore will consume the file.
        // (Otherwise the fresh-boot capture would clobber the saved session
        // before the delayed restore has read it.)
        const willRestore = this._config.autoRestore &&
            GLib.file_test(SESSION, GLib.FileTest.EXISTS);
        if (!willRestore)
            this._requestSave(false);

        if (this._config.autoRestore) {
            this._timeout(this._config.restoreDelaySec * 1000, () =>
                this._startRestore(null));
        }
        log('enabled');
    }

    disable() {
        // Persist the final layout on logout/shutdown.
        this._save(true);
        if (this._intervalId)
            GLib.Source.remove(this._intervalId);
        this._intervalId = 0;
        if (this._heartbeatId)
            GLib.Source.remove(this._heartbeatId);
        this._heartbeatId = 0;
        this._timers.forEach(id => GLib.Source.remove(id));
        this._timers = [];
        if (this._dirtyTimer)
            GLib.Source.remove(this._dirtyTimer);
        this._dirtyTimer = null;
        this._display.disconnect(this._createSig);
        global.window_manager.disconnect(this._destroySig);
        if (this._monitor)
            this._monitor.cancel();
        this._monitor = null;
        this._restore = null;
        log('disabled');
    }

    _loadConfig() {
        const raw = readFile(CONFIG);
        if (raw) {
            try {
                this._config = { ...DEFAULTS, ...JSON.parse(raw) };
            } catch (e) {
                log(`bad config.json: ${e.message}`);
            }
        } else {
            try {
                GLib.file_set_contents(CONFIG,
                    JSON.stringify(this._config, null, 2));
            } catch (e) { /* non-fatal */ }
        }
    }

    _timeout(ms, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timers = this._timers.filter(t => t !== id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._timers.push(id);
        return id;
    }

    _rmTrigger(name) {
        // Only unlink: re-writing the file would re-arm the monitor.
        try {
            GLib.unlink(GLib.build_filenamev([DIR, name]));
        } catch (e) { /* ignore */ }
    }

    /* ------------------------------ capture ------------------------------ */

    _markDirty() {
        if (this._dirtyTimer)
            return;
        this._dirtyTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            this._config.debounceSaveSec * 1000, () => {
                this._dirtyTimer = null;
                this._requestSave(false);
                return GLib.SOURCE_REMOVE;
            });
    }

    _requestSave(force) {
        if (this._restore) {
            // Never write the session file while a restore is still consuming it.
            this._pendingSave = true;
            return;
        }
        this._pendingSave = false;
        this._save(force);
    }

    _isCapturable(win) {
        if (!win)
            return false;
        try {
            const t = win.get_window_type();
            if (t !== Meta.WindowType.NORMAL && t !== Meta.WindowType.DIALOG)
                return false;
        } catch (e) {
            return false;
        }
        const pid = winPid(win);
        return pid > 0 && pid !== selfPid();
    }

    _windowKey(win) {
        try {
            const app = this._app(win);
            if (app) {
                const id = app.get_id();
                if (id)
                    return `app:${id.toLowerCase()}`;
            }
        } catch (e) { /* fall through */ }
        const wm = wmClass(win);
        if (wm)
            return `class:${wm.toLowerCase()}`;
        const desc = win.get_description ? win.get_description() : null;
        return desc ? `desc:${desc.toLowerCase()}` : null;
    }

    _blacklisted(key, argv) {
        const argv0 = argv ? GLib.path_get_basename(argv[0]) : '';
        return this._config.blacklist.some(b =>
            key.includes(b.toLowerCase()) || argv0.toLowerCase().includes(b.toLowerCase()));
    }

    _capture() {
        const entries = [];
        for (const win of global.display.get_tab_list(Meta.TabList.NORMAL, null)) {
            if (!this._isCapturable(win))
                continue;
            const key = this._windowKey(win);
            if (!key)
                continue;
            const pid = winPid(win);
            const argv = readArgv(pid);
            if (!this._hasApp(win) && !usableArgv(argv))
                continue; // background plumbing without a relaunch path
            if (this._blacklisted(key, argv))
                continue;

            const rect = win.get_frame_rect();
            let maximized = win.maximized || 0;
            try {
                if (!maximized && win.fullscreen_mode > 0)
                    maximized = Meta.MaximizeFlags.BOTH;
            } catch (e) { /* no fullscreen info */ }

            const app = this._app(win);
            entries.push({
                key,
                appId: app ? app.get_id() : null,
                appimage: readEnv(pid, 'APPIMAGE'),
                title: win.get_title() || null,
                ws: wsIndexOf(win),
                monitor: win.get_monitor(),
                x: rect.x, y: rect.y, w: rect.width, h: rect.height,
                maximized,
                minimized: !!win.minimized,
                argv: usableArgv(argv) ? argv : null,
                cwd: readCwd(pid),
                argv0: argv ? GLib.path_get_basename(argv[0]) : null,
            });
        }
        return entries;
    }

    _app(win) {
        try {
            return Shell.WindowTracker.get_default().get_window_app(win);
        } catch (e) {
            return null;
        }
    }

    _hasApp(win) {
        return this._app(win) !== null;
    }

    _save(force) {
        try {
            const data = {
                version: 1,
                saved: new Date().toISOString(),
                entries: this._capture(),
            };
            const json = JSON.stringify(data, null, 1);
            if (!force && json === this._lastSavedJson)
                return;
            this._lastSavedJson = json;
            const tmp = `${SESSION}.tmp`;
            GLib.file_set_contents(tmp, json);
            try {
                GLib.rename(tmp, SESSION);
            } catch (e) {
                GLib.file_set_contents(SESSION, json);
                GLib.unlink(tmp);
            }
            log(`saved ${data.entries.length} windows`);
        } catch (e) {
            log(`save failed: ${e.message}`);
        }
    }

    /* ------------------------------ restore ------------------------------ */

    _startRestore(altPath) {
        if (this._restore) {
            log('restore already running, ignoring trigger');
            return;
        }
        const path = altPath || SESSION;
        let data = null;
        try {
            data = JSON.parse(readFile(path) || 'null');
        } catch (e) {
            log(`restore: bad session file: ${e.message}`);
            return;
        }
        if (!data || !data.entries?.length) {
            log(`restore: nothing to restore (${path})`);
            this._requestSave(true);
            return;
        }
        const entries = data.entries
            .filter(e => e && e.key)
            .sort((a, b) => (a.ws ?? 0) - (b.ws ?? 0));
        this._restore = {
            pending: entries.map(e => ({ e, claimed: false, spawned: false })),
            path,
            deadline: GLib.get_monotonic_time() / 1000 + 180000,
            lastSpawn: GLib.get_monotonic_time() / 1000,
            allClaimedAt: null,
            launchCount: {},    // key → launch attempts
            lastKeySpawn: {},   // key → ms timestamp of last launch
        };
        this._untitled.clear();
        log(`restore started from ${path} (${entries.length} entries)`);

        // Claim windows that are already open (autostart apps).
        for (const win of global.display.get_tab_list(Meta.TabList.NORMAL, null)) {
            if (this._isCapturable(win))
                this._tryClaim(win);
        }

        // Let autostart windows appear, then spawn what is still missing.
        this._timeout(this._config.autostartGraceSec * 1000, () => {
            const spawnNext = () => {
                if (!this._restore)
                    return;
                const r = this._restore;
                const p = r.pending.find(x => !x.claimed && !x.spawned &&
                    this._mayLaunch(x));
                const anyLeft = r.pending.some(x => !x.claimed && !x.spawned);
                if (!p) {
                    if (anyLeft)
                        // Remaining entries belong to an app that is still
                        // opening its own windows — retry shortly.
                        this._timeout(2500, spawnNext);
                    else
                        this._finishRestore();
                    return;
                }
                p.spawned = true;
                const now = GLib.get_monotonic_time() / 1000;
                r.lastSpawn = now;
                r.launchCount[p.e.key] = (r.launchCount[p.e.key] || 0) + 1;
                r.lastKeySpawn[p.e.key] = now;
                this._launch(p.e);
                this._timeout(this._config.spawnIntervalMs, spawnNext);
            };
            spawnNext();
        });
    }

    _onWindowCreated(win) {
        if (this._restore && this._isCapturable(win))
            this._tryClaim(win);
        this._markDirty();
    }

    _tryClaim(win) {
        const key = this._windowKey(win);
        if (!key)
            return false;
        const pending = this._restore.pending;
        const cands = pending.filter(x => !x.claimed && x.e.key === key);
        if (!cands.length)
            return false;
        const title = (win.get_title() || '').trim();
        const id = winId(win);
        if (cands.length > 1 && !title) {
            // Multiple entries for this app (e.g. browser windows): the
            // title is needed to pick the right entry — Gecko apps may
            // swap content between windows after their session restore.
            // Defer until titled, with a timeout fallback.
            const now = GLib.get_monotonic_time() / 1000;
            const seen = this._untitled.get(id);
            if (seen === undefined) {
                this._untitled.set(id, now);
                return false;
            }
            if (now - seen < 6000)
                return false;
        }
        this._untitled.delete(id);
        let p = null;
        if (title)
            p = cands.find(x => x.e.title === title) ||
                cands.find(x => x.e.title &&
                    (x.e.title.includes(title) || title.includes(x.e.title)));
        if (!p)
            p = cands[0];
        p.claimed = true;
        p.winId = id;
        log(`claimed "${p.e.title || p.e.argv0 || p.e.key}"`);
        // Apply now and once more after the app had time to settle (some
        // apps resize themselves after mapping).
        this._timeout(350, () => this._apply(p));
        this._timeout(1600, () => this._apply(p));
        if (this._restore.pending.every(x => x.claimed))
            this._timeout(2000, () => this._finishRestore());
        return true;
    }

    // Launch at most one instance per app while that app is still
    // producing windows itself (browsers reopen their extra windows via
    // session restore); only spawn again once all its windows are claimed.
    _mayLaunch(p) {
        const r = this._restore;
        if (!r)
            return true;
        const key = p.e.key;
        if (!(r.launchCount[key] || 0))
            return true;
        const now = GLib.get_monotonic_time() / 1000;
        const windows = global.display.get_tab_list(Meta.TabList.NORMAL, null)
            .filter(w => this._isCapturable(w) && this._windowKey(w) === key)
            .length;
        const claimed = r.pending.filter(x => x.claimed && x.e.key === key)
            .length;
        return windows <= claimed && now - (r.lastKeySpawn[key] || 0) > 4000;
    }

    _apply(p) {
        const win = findWindowById(p.winId);
        if (!win)
            return;
        const e = p.e;
        try {
            if (win.minimized)
                win.unminimize();

            const wm = global.workspace_manager;
            if (e.ws >= 0) {
                const idx = Math.min(e.ws, wm.get_n_workspaces() - 1);
                const target = wm.get_workspace_by_index(idx);
                if (target && !wsContains(target, win))
                    win.change_workspace(target);
            }
            if (e.monitor >= 0 && win.get_monitor() !== e.monitor)
                win.move_to_monitor(e.monitor);

            const flags = e.maximized || 0;
            const rect = win.get_frame_rect();
            const same = rect.x === e.x && rect.y === e.y &&
                rect.width === e.w && rect.height === e.h;
            if (flags) {
                if (win.maximized !== flags || !same) {
                    win.unmaximize();
                    win.move_resize_frame(true, e.x, e.y, e.w, e.h);
                    win.maximize(flags);
                }
            } else {
                if (win.maximized)
                    win.unmaximize();
                if (!same) {
                    // On Wayland, plain move_resize_frame often only applies
                    // the size; a preceding move_frame is required (same
                    // approach tiling-assistant uses).
                    win.move_frame(true, e.x, e.y);
                    win.move_resize_frame(true, e.x, e.y, e.w, e.h);
                }
            }
            if (e.minimized)
                win.minimize();
        } catch (err) {
            log(`apply failed for ${e.argv0 || e.key}: ${err.message}`);
        }
    }

    _heartbeat() {
        const r = this._restore;
        if (!r)
            return;
        const now = GLib.get_monotonic_time() / 1000;

        // Re-scan for windows of unclaimed entries (in case a
        // window-created signal was lost) and keep applying geometry of
        // claimed ones (idempotent once everything matches).
        for (const p of r.pending) {
            if (p.claimed) {
                this._apply(p);
            }
        }
        if (r.pending.some(x => !x.claimed)) {
            for (const win of global.display
                .get_tab_list(Meta.TabList.NORMAL, null)) {
                if (this._isCapturable(win))
                    this._tryClaim(win);
            }
        }

        // Rescue path: spawn an entry the normal spawn chain never got to.
        const unspawned = r.pending.find(x => !x.claimed && !x.spawned &&
            this._mayLaunch(x));
        if (unspawned && now - r.lastSpawn > 30000) {
            r.lastSpawn = now;
            unspawned.spawned = true;
            r.launchCount[unspawned.e.key] =
                (r.launchCount[unspawned.e.key] || 0) + 1;
            r.lastKeySpawn[unspawned.e.key] = now;
            log('heartbeat spawning missed entry');
            this._launch(unspawned.e);
        }

        if (r.pending.every(x => x.claimed)) {
            r.allClaimedAt = r.allClaimedAt ?? now;
            if (now - r.allClaimedAt > 4000)
                this._finishRestore();
        } else {
            r.allClaimedAt = null;
            if (now > r.deadline) {
                log(`restore deadline hit (${r.pending.filter(x => !x.claimed).length} missing)`);
                this._finishRestore();
            }
        }
    }

    _finishRestore() {
        if (!this._restore)
            return;
        const r = this._restore;
        const total = r.pending.length;
        const missing = r.pending.filter(x => !x.claimed);
        if (missing.length && GLib.get_monotonic_time() / 1000 < r.deadline) {
            // Still waiting for slow apps (Steam, ...) to show their windows.
            this._timeout(15000, () => this._finishRestore());
            return;
        }
        this._restore = null;
        const lost = missing.map(x => x.e.argv0 || x.e.appId || x.e.key);
        log(`restore finished: ${total - missing.length}/${total}` +
            (lost.length ? `, missing: ${lost.join(', ')}` : ''));
        if (lost.length) {
            Main.notify('Workspace Session Restore',
                `${total - lost.length}/${total} windows restored, missing: ` +
                lost.slice(0, 6).join(', ') + (lost.length > 6 ? ' …' : ''));
        }
        // Late geometry pins: Gecko browsers re-apply their own saved
        // window sizes some seconds after startup — re-assert ours.
        const pins = r.pending.filter(x => x.claimed);
        const pin = attempt => {
            if (attempt > 3)
                return;
            for (const p of pins)
                this._apply(p);
            this._timeout(5000, () => pin(attempt + 1));
        };
        this._timeout(5000, () => pin(1));
        // Snapshot the restored layout once every geometry is in place.
        this._timeout(3000, () => this._requestSave(true));
    }

    _launch(e) {
        try {
            if (e.appId) {
                const info = Gio.DesktopAppInfo.new(e.appId);
                if (info) {
                    const ctx = global.create_app_launch_context(0, -1);
                    if (info.launch([], ctx)) {
                        log(`launched ${e.appId}`);
                        return;
                    }
                }
            }
            let argv = e.argv;
            if (e.appimage)
                argv = [e.appimage, ...(e.argv ? e.argv.slice(1) : [])];
            if (!argv) {
                log(`no relaunch path for ${e.key}`);
                return;
            }
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_SILENCE |
                    Gio.SubprocessFlags.STDERR_SILENCE,
            });
            if (e.cwd && GLib.file_test(e.cwd, GLib.FileTest.IS_DIR))
                launcher.set_cwd(e.cwd);
            launcher.spawnv(argv);
            log(`spawned ${argv[0]}`);
        } catch (err) {
            log(`launch failed for ${e.argv0 || e.key}: ${err.message}`);
        }
    }
}

export default class WorkspaceRestoreExtension extends Extension {
    enable() {
        this._mgr = new SessionManager();
        this._mgr.enable();
    }

    disable() {
        this._mgr?.disable();
        this._mgr = null;
    }
}
