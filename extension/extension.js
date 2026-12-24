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
 * SPDX-License-Identifier: MIT
 */

import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import { Extension } from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';

const TAG = 'workspace-restore';
const HOME = GLib.get_home_dir();
const DIR = GLib.build_filenamev([HOME, '.config', 'workspace-restore']);
const SESSION = GLib.build_filenamev([DIR, 'session.json']);
const PRESERVE = GLib.build_filenamev([DIR, 'session-preserve']);
const CONFIG = GLib.build_filenamev([DIR, 'config.json']);
const TRIG_SAVE = 'trigger-save';
const TRIG_RESTORE = 'trigger-restore';
const TRIG_CLEAR = 'trigger-clear';
const SAVE_ACK = GLib.build_filenamev([DIR, 'save-ack']);

const DEFAULTS = {
    autoRestore: true,      // restore automatically shortly after login
    restoreDelaySec: 3,
    autostartGraceSec: 6,   // let autostart apps show up before we spawn ours
    spawnIntervalMs: 600,
    debounceSaveSec: 45,    // save this long after the last window opened/closed
    blacklist: [],          // substrings matched against app key / argv0
};

// Most missing apps get the original three-minute deadline. A multi-window
// app whose windows or titles are still arriving gets additional bounded time;
// this is especially important for Gecko session restore on Wayland.
const RESTORE_DEADLINE_MS = 180000;
const RESTORE_GRACE_MS = 300000;
const RESTORE_MAX_DEADLINE_MS = 600000;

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
            // Namespace the fallback: stable-sequence numbers must never
            // collide with another window's real id in comparisons.
            return `seq:${win.get_stable_sequence()}`;
        } catch (e2) {
            return -1;
        }
    }
}

function frameMatches(win, e) {
    const rect = win.get_frame_rect();
    return rect.x === e.x && rect.y === e.y &&
        rect.width === e.w && rect.height === e.h;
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
        this._restoreFinishing = null;
        this._restoreGeneration = 0;
        this._autoRestorePending = false;
        this._autoRestoreTimer = null;
        this._restoreIncomplete = false;
        this._monitor = null;
        this._pendingSave = false;
        this._pendingSaveExplicit = false;
        this._watchedWindows = new Map();
        this._intervalId = 0;
        this._heartbeatId = 0;
    }

    enable() {
        GLib.mkdir_with_parents(DIR, 0o755);
        this._loadConfig();
        this._restoreIncomplete = this._restoreIncomplete ||
            GLib.file_test(PRESERVE, GLib.FileTest.EXISTS);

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
        for (const win of this._display.get_tab_list(Meta.TabList.NORMAL_ALL, null))
            this._watchWindow(win);
        // MetaDisplay has no window-destroyed signal; the window manager has.
        this._destroySig = global.window_manager.connect('destroy',
            (wm, win) => this._onWindowDestroyed(win));

        this._monitor = Gio.File.new_for_path(DIR).monitor_directory(
            Gio.FileMonitorFlags.WATCH_MOVES, null);
        this._monitor.connect('changed', (mon, file, _other, ev) => {
            if (ev === Gio.FileMonitorEvent.DELETED)
                return;
            // RENAMED has the source in file and destination in _other;
            // MOVED_IN already has the destination in file. Follow the
            // destination so atomic wsctl triggers work in either case.
            const target = ev === Gio.FileMonitorEvent.RENAMED && _other
                ? _other : file;
            const name = target.get_basename();
            if (name !== TRIG_SAVE && name !== TRIG_RESTORE && name !== TRIG_CLEAR)
                return;
            // The monitor delivers several events per trigger (create +
            // write + our own unlink); only act while the file exists.
            if (!target.query_exists(null))
                return;
            if (name === TRIG_SAVE) {
                const token = (readFile(target.get_path()) || '').trim();
                // Do not cancel a pending auto-restore here: _requestSave
                // defers with an explicit ack, so the pre-login session is
                // never overwritten by a save issued before the restore ran.
                this._requestSave(true, true, token);
                this._rmTrigger(name);
            } else if (name === TRIG_RESTORE) {
                // wsctl publishes this file atomically after writing its payload.
                const alt = (readFile(target.get_path()) || '').trim();
                this._startRestore(alt.length ? alt : null);
                this._rmTrigger(name);
            } else if (name === TRIG_CLEAR) {
                // Invalidate every restore-owned callback before acknowledging
                // the clear, so an old snapshot cannot recreate the session.
                this._cancelAutoRestore();
                this._restoreGeneration++;
                this._restore = null;
                this._restoreFinishing = null;
                this._pendingSave = false;
                this._pendingSaveExplicit = false;
                if (this._dirtyTimer) {
                    GLib.Source.remove(this._dirtyTimer);
                    this._dirtyTimer = null;
                }
                this._setRestoreIncomplete(false);
                // Clear is an explicit reset. wsctl performs the final unlink
                // and reports any remaining filesystem error to the user.
                this._restoreIncomplete = false;
                try {
                    if (GLib.file_test(SESSION, GLib.FileTest.EXISTS))
                        GLib.unlink(SESSION);
                } catch (e) {
                    log(`could not delete session during clear: ${e.message}`);
                }
                this._rmTrigger(TRIG_SAVE);
                this._rmTrigger(TRIG_RESTORE);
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

        // Baseline capture only when no session exists. An existing session is
        // kept until normal save/restore logic can safely handle it.
        const hasSession = GLib.file_test(SESSION, GLib.FileTest.EXISTS);
        const willRestore = this._config.autoRestore && hasSession;
        if (!hasSession)
            this._requestSave(false);

        // Do not restore a baseline file created by this same enable() call.
        if (willRestore) {
            this._autoRestorePending = true;
            this._autoRestoreTimer = this._timeout(
                this._config.restoreDelaySec * 1000, () => {
                    this._autoRestoreTimer = null;
                    this._autoRestorePending = false;
                    this._startRestore(null, true);
                });
        }
        log('enabled');
    }

    disable() {
        // Never replace a session that is being restored or was only partially
        // restored. An explicit wsctl save remains available after restore.
        const preserveSession = this._restore || this._restoreFinishing ||
            this._autoRestorePending || this._restoreIncomplete ||
            GLib.file_test(PRESERVE, GLib.FileTest.EXISTS);
        if (!preserveSession)
            this._save(true);
        this._cancelAutoRestore();
        this._restoreGeneration++;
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
        for (const [win, ids] of this._watchedWindows) {
            for (const id of ids) {
                try {
                    win.disconnect(id);
                } catch (e) { /* window already destroyed */ }
            }
        }
        this._watchedWindows.clear();
        this._display.disconnect(this._createSig);
        global.window_manager.disconnect(this._destroySig);
        if (this._monitor)
            this._monitor.cancel();
        this._monitor = null;
        this._restore = null;
        this._restoreFinishing = null;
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

    _setRestoreIncomplete(value) {
        if (value) {
            try {
                const tmp = `${PRESERVE}.tmp`;
                GLib.file_set_contents(tmp, '1');
                GLib.rename(tmp, PRESERVE);
                this._restoreIncomplete = true;
                return true;
            } catch (e) {
                // Fall back to a direct write if atomic rename is unavailable.
                try {
                    GLib.file_set_contents(PRESERVE, '1');
                    this._restoreIncomplete = true;
                    return true;
                } catch (e2) {
                    // Fail safe for this process; report that reload persistence
                    // could not be guaranteed.
                    this._restoreIncomplete = true;
                    log(`could not persist restoration preservation: ${e.message}; ${e2.message}`);
                    return false;
                }
            }
        }
        try {
            if (GLib.file_test(PRESERVE, GLib.FileTest.EXISTS))
                GLib.unlink(PRESERVE);
            this._restoreIncomplete = false;
            return true;
        } catch (e) {
            // Do not claim that preservation was cleared if the marker remains.
            this._restoreIncomplete = true;
            log(`could not clear restoration preservation: ${e.message}`);
            return false;
        }
    }

    _writeSaveAck(token, status) {
        if (!token)
            return;
        try {
            const tmp = `${SAVE_ACK}.tmp`;
            GLib.file_set_contents(tmp, JSON.stringify({ token, status }));
            GLib.rename(tmp, SAVE_ACK);
        } catch (e) {
            log(`could not write save acknowledgement: ${e.message}`);
        }
    }

    _timeout(ms, fn, generation = null) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
            this._timers = this._timers.filter(t => t !== id);
            if (generation !== null && generation !== this._restoreGeneration)
                return GLib.SOURCE_REMOVE;
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._timers.push(id);
        return id;
    }

    _cancelAutoRestore() {
        this._autoRestorePending = false;
        if (!this._autoRestoreTimer)
            return;
        GLib.Source.remove(this._autoRestoreTimer);
        this._timers = this._timers.filter(t => t !== this._autoRestoreTimer);
        this._autoRestoreTimer = null;
    }

    _rmTrigger(name) {
        // Only unlink: re-writing the file would re-arm the monitor.
        try {
            GLib.unlink(GLib.build_filenamev([DIR, name]));
        } catch (e) { /* ignore */ }
    }

    /* ------------------------------ capture ------------------------------ */

    _watchWindow(win) {
        if (this._watchedWindows.has(win))
            return;
        const signals = [
            'position-changed', 'size-changed', 'workspace-changed',
            'notify::minimized', 'notify::maximized-horizontally',
            'notify::maximized-vertically', 'notify::title',
        ];
        const ids = [];
        for (const signal of signals) {
            try {
                ids.push(win.connect(signal, () => {
                    // Gecko windows can be created before their titles are
                    // available. Re-check ambiguous same-app claims as soon
                    // as a title arrives instead of waiting for the heartbeat.
                    if (signal === 'notify::title' && this._restore &&
                        this._isCapturable(win))
                        this._tryClaim(win);
                    this._markDirty();
                }));
            } catch (e) { /* optional signal on this Shell version */ }
        }
        try {
            // Meta.Window::unmanaged is emitted for the Meta.Window itself;
            // Shell.WM::destroy is only a fallback for actor teardown.
            ids.push(win.connect('unmanaged', () => this._onWindowDestroyed(win)));
        } catch (e) { /* older Shell versions use the WM fallback */ }
        this._watchedWindows.set(win, ids);
    }

    _unwatchWindow(win) {
        const ids = this._watchedWindows.get(win);
        if (!ids)
            return;
        for (const id of ids) {
            try {
                win.disconnect(id);
            } catch (e) { /* window already destroyed */ }
        }
        this._watchedWindows.delete(win);
    }

    _markDirty() {
        if (this._dirtyTimer) {
            GLib.Source.remove(this._dirtyTimer);
            this._dirtyTimer = null;
        }
        this._dirtyTimer = GLib.timeout_add(GLib.PRIORITY_DEFAULT,
            this._config.debounceSaveSec * 1000, () => {
                this._dirtyTimer = null;
                this._requestSave(false);
                return GLib.SOURCE_REMOVE;
            });
    }

    _requestSave(force, explicit = false, token = null) {
        if (this._restore || this._restoreFinishing || this._autoRestorePending) {
            // Defer automatic and explicit saves until restore has finished.
            this._pendingSave = true;
            if (explicit)
                this._pendingSaveExplicit = true;
            this._writeSaveAck(token, 'deferred');
            return false;
        }
        if (this._restoreIncomplete && !explicit) {
            // Preserve the source session until the user explicitly saves.
            this._pendingSave = true;
            this._writeSaveAck(token, 'deferred');
            return false;
        }
        const saved = this._save(force);
        if (!saved) {
            // In particular, a failed explicit save must not clear the
            // incomplete-restore preservation guard.
            this._pendingSave = true;
            if (explicit)
                this._pendingSaveExplicit = true;
            this._writeSaveAck(token, 'failed');
            return false;
        }
        if (explicit && !this._setRestoreIncomplete(false)) {
            this._pendingSave = true;
            this._pendingSaveExplicit = true;
            this._writeSaveAck(token, 'failed');
            return false;
        }
        this._pendingSave = false;
        this._pendingSaveExplicit = false;
        this._writeSaveAck(token, 'ok');
        return true;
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

    _isRunningApp(appId) {
        if (typeof appId !== 'string' || !appId)
            return false;
        try {
            const wanted = appId.toLowerCase();
            return Shell.AppSystem.get_default().get_running().some(app =>
                (app.get_id() || '').toLowerCase() === wanted);
        } catch (e) {
            // If the shell cannot answer, retain the existing launch fallback.
            return false;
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
                return true;
            const tmp = `${SESSION}.tmp`;
            GLib.file_set_contents(tmp, json);
            try {
                GLib.rename(tmp, SESSION);
            } catch (e) {
                GLib.file_set_contents(SESSION, json);
                try {
                    GLib.unlink(tmp);
                } catch (e2) { /* best-effort temporary-file cleanup */ }
            }
            this._lastSavedJson = json;
            log(`saved ${data.entries.length} windows`);
            return true;
        } catch (e) {
            log(`save failed: ${e.message}`);
            return false;
        }
    }

    /* ------------------------------ restore ------------------------------ */

    _startRestore(altPath, fromAuto = false) {
        if (this._restore) {
            log('restore already running, ignoring trigger');
            return;
        }
        // An explicit restore request supersedes a pending automatic one,
        // even when its input turns out to be invalid.
        if (!fromAuto)
            this._cancelAutoRestore();
        const path = altPath || SESSION;
        const preserveOnFailure = fromAuto || Boolean(altPath) ||
            GLib.file_test(SESSION, GLib.FileTest.EXISTS);
        let data = null;
        let parseError = null;
        try {
            const raw = readFile(path);
            data = raw ? JSON.parse(raw) : null;
        } catch (e) {
            parseError = e;
            log(`restore: bad session file: ${e.message}`);
        }
        const valid = Boolean(data && Array.isArray(data.entries) &&
            data.entries.every(e => e && e.key));
        const entries = valid
            ? data.entries.slice().sort((a, b) => (a.ws ?? 0) - (b.ws ?? 0))
            : [];
        if (!valid) {
            if (!parseError)
                log(`restore: invalid session file (${path})`);
            if (preserveOnFailure) {
                // Do not recreate a deleted session or overwrite a malformed
                // one while an automatic or alternative restore is pending.
                this._setRestoreIncomplete(true);
            } else {
                this._requestSave(true);
            }
            return;
        }
        // A valid empty layout is a successful restore, not a failure. Let the
        // normal finalization path preserve the file and take a later snapshot.
        this._restoreFinishing = null;
        const generation = ++this._restoreGeneration;
        const now = GLib.get_monotonic_time() / 1000;
        this._restore = {
            pending: entries.map(e => ({ e, claimed: false, spawned: false })),
            path,
            generation,
            deadline: now + RESTORE_DEADLINE_MS,
            maxDeadline: now + RESTORE_MAX_DEADLINE_MS,
            lastSpawn: now,
            allClaimedAt: null,
            launchCount: {},    // key → successful launch attempts
            lastKeySpawn: {},   // key → ms timestamp of last successful launch
        };
        log(`restore started from ${path} (${entries.length} entries)`);

        // Claim windows that are already open (autostart apps).
        for (const win of global.display.get_tab_list(Meta.TabList.NORMAL, null)) {
            if (this._isCapturable(win))
                this._tryClaim(win);
        }

        // Let autostart windows appear, then spawn what is still missing.
        this._timeout(this._config.autostartGraceSec * 1000, () => {
            const spawnNext = () => {
                const r = this._restore;
                if (!r || r.generation !== generation)
                    return;
                const p = r.pending.find(x => !x.claimed && !x.spawned &&
                    this._mayLaunch(x));
                const anyLeft = r.pending.some(x => !x.claimed && !x.spawned);
                if (!p) {
                    if (anyLeft)
                        // Remaining entries belong to an app that is still
                        // opening its own windows — retry shortly.
                        this._timeout(2500, spawnNext, generation);
                    else
                        this._finishRestore(generation);
                    return;
                }
                p.spawned = true;
                const now = GLib.get_monotonic_time() / 1000;
                r.lastSpawn = now;
                const launched = this._launch(p.e);
                if (launched === false) {
                    // A failed attempt is retryable; do not leave it stuck as
                    // spawned until the restore deadline.
                    p.spawned = false;
                    this._timeout(2500, spawnNext, generation);
                    return;
                }
                if (launched === true)
                    this._noteLaunch(p.e.key, now);
                // null means there is no relaunch path. Leave it spawned so
                // this restore does not repeatedly log the same permanent error.
                this._timeout(this._config.spawnIntervalMs, spawnNext, generation);
            };
            spawnNext();
        }, generation);
    }

    _onWindowDestroyed(windowOrActor) {
        // Shell.WM's destroy signal supplies a MetaWindowActor, whereas the
        // rest of this class works with Meta.Window objects.
        let win = windowOrActor;
        if (win && typeof win.get_meta_window === 'function') {
            try {
                win = win.get_meta_window() || win;
            } catch (e) { /* use the actor as a last resort */ }
        }
        const id = winId(win);
        this._unwatchWindow(win);
        const r = this._restore || this._restoreFinishing;
        if (r) {
            let changed = false;
            for (const p of r.pending) {
                // The object identity remains reliable when a destroyed MetaWindow
                // no longer returns the same ID from get_id().
                const sameWindow = p.window === win ||
                    (id !== -1 && p.winId === id);
                if (p.claimed && sameWindow) {
                    // A destroyed claimed window is missing again. Make it
                    // eligible for claiming/relaunching instead of counting it
                    // as successfully restored at finalization.
                    p.claimed = false;
                    p.winId = null;
                    p.window = null;
                    p.spawned = false;
                    changed = true;
                }
            }
            if (changed) {
                r.allClaimedAt = null;
                this._setRestoreIncomplete(true);
                log('restore window destroyed; entry returned to pending');
            }
        }
        this._markDirty();
    }

    _onWindowCreated(win) {
        this._watchWindow(win);
        if (this._restore && this._isCapturable(win))
            this._tryClaim(win);
        this._markDirty();
    }

    _tryClaim(win) {
        const r = this._restore;
        if (!r)
            return false;
        const key = this._windowKey(win);
        if (!key)
            return false;
        const cands = r.pending.filter(x => !x.claimed && x.e.key === key);
        if (!cands.length)
            return false;
        const title = (win.get_title() || '').trim();
        const id = winId(win);
        if (id === -1 || r.pending.some(x => x.claimed && x.winId === id))
            return false;
        let p = null;
        if (cands.length === 1) {
            p = cands[0];
        } else {
            // Never guess between multiple same-app entries. Exact title
            // matches take precedence over partial matches; any remaining
            // ambiguity leaves the window pending. Keep the restore alive for
            // a bounded grace period so a late title can resolve it.
            if (!title) {
                this._extendRestore(GLib.get_monotonic_time() / 1000);
                return false;
            }
            let matches = cands.filter(x => x.e.title === title);
            if (!matches.length) {
                matches = cands.filter(x => x.e.title &&
                    (x.e.title.includes(title) || title.includes(x.e.title)));
            }
            if (matches.length !== 1) {
                this._extendRestore(GLib.get_monotonic_time() / 1000);
                return false;
            }
            p = matches[0];
        }
        p.claimed = true;
        p.winId = id;
        p.window = win;
        log(`claimed "${p.e.title || p.e.argv0 || p.e.key}"`);
        // Apply now and once more after the app had time to settle (some
        // apps resize themselves after mapping).
        this._timeout(350, () => this._apply(p), r.generation);
        this._timeout(1600, () => this._apply(p), r.generation);
        if (r.pending.every(x => x.claimed))
            this._timeout(2000, () => this._finishRestore(r.generation), r.generation);
        return true;
    }

    _extendRestore(now) {
        const r = this._restore;
        if (!r || !Number.isFinite(r.deadline))
            return;
        const maxDeadline = Number.isFinite(r.maxDeadline)
            ? r.maxDeadline : r.deadline + RESTORE_MAX_DEADLINE_MS;
        // Heartbeats may report the same ambiguous window repeatedly. The
        // hard cap prevents that from keeping a restore alive forever.
        r.deadline = Math.min(maxDeadline,
            Math.max(r.deadline, now + RESTORE_GRACE_MS));
    }

    _noteLaunch(key, now) {
        const r = this._restore;
        if (!r)
            return;
        r.launchCount[key] = (r.launchCount[key] || 0) + 1;
        r.lastKeySpawn[key] = now;
        if (r.pending.filter(x => x.e.key === key).length > 1)
            this._extendRestore(now);
    }

    // Launch at most one instance per app while that app is still
    // producing windows itself (browsers reopen their extra windows via
    // session restore); only spawn again once all its windows are claimed.
    _mayLaunch(p) {
        const r = this._restore;
        if (!r)
            return true;
        const key = p.e.key;
        if (!(r.launchCount[key] || 0)) {
            const sameAppEntries = r.pending.filter(x => x.e.key === key);
            if (sameAppEntries.length > 1 && this._isRunningApp(p.e.appId)) {
                // A running browser may still be restoring hidden windows.
                // Another launch can create duplicate windows or tabs, so wait
                // for the existing process to produce claimable windows.
                return false;
            }
            return true;
        }
        const now = GLib.get_monotonic_time() / 1000;
        const windows = global.display.get_tab_list(Meta.TabList.NORMAL, null)
            .filter(w => this._isCapturable(w) && this._windowKey(w) === key)
            .length;
        const claimed = r.pending.filter(x => x.claimed && x.e.key === key)
            .length;
        const unclaimed = r.pending.filter(x => !x.claimed && x.e.key === key)
            .length;
        // A browser can take minutes to produce its first capturable window.
        // Do not launch another instance while the first one has produced no
        // claimed window; that would create duplicate browser windows.
        if (unclaimed > 1 && claimed === 0)
            return false;
        return windows <= claimed && now - (r.lastKeySpawn[key] || 0) > 4000;
    }

    _apply(p) {
        const e = p.e;
        try {
            const win = findWindowById(p.winId);
            if (!win)
                return;

            const flags = e.maximized || 0;
            const hasGeometry = [e.x, e.y, e.w, e.h]
                .every(value => Number.isFinite(value));
            const wsRequested = Number.isInteger(e.ws) && e.ws >= 0;
            const monitorRequested = Number.isInteger(e.monitor) && e.monitor >= 0;
            const same = hasGeometry && frameMatches(win, e);
            // Out-of-range monitors (unplugged screen) are skipped, not chased.
            const monitorOk = !monitorRequested ||
                e.monitor >= global.display.get_n_monitors() ||
                win.get_monitor() === e.monitor;
            const wsOk = !wsRequested || wsIndexOf(win) === e.ws;
            const maximizedOk = flags ?
                (win.maximized || 0) === flags : !(win.maximized || 0);
            const geometryOk = maximizedOk && (!hasGeometry || same);
            // Idempotent exit: re-applying to a window that already matches the
            // saved state would unminimize/re-minimize minimized windows on every
            // heartbeat and pin, flashing them repeatedly.
            if (monitorOk && wsOk && geometryOk &&
                !!e.minimized === !!win.minimized)
                return;

            if (win.minimized)
                win.unminimize();

            if (!wsOk) {
                const wm = global.workspace_manager;
                const idx = Math.min(e.ws, wm.get_n_workspaces() - 1);
                const target = wm.get_workspace_by_index(idx);
                if (target && !wsContains(target, win))
                    win.change_workspace(target);
            }
            if (!monitorOk)
                win.move_to_monitor(e.monitor);

            if (flags) {
                // Workspace/monitor changes and unminimizing can alter the
                // frame, so check its current state before deciding.
                const geometryMismatch = hasGeometry && !frameMatches(win, e);
                if ((win.maximized || 0) !== flags || geometryMismatch) {
                    win.unmaximize();
                    if (hasGeometry)
                        win.move_resize_frame(true, e.x, e.y, e.w, e.h);
                    win.maximize(flags);
                }
            } else {
                if (win.maximized)
                    win.unmaximize();
                // Unmaximizing can change the frame too; check it afresh.
                if (hasGeometry && !frameMatches(win, e)) {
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
            log(`apply failed for ${e?.argv0 || e?.key || 'unknown'}: ${err.message}`);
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
            log('heartbeat spawning missed entry');
            const launched = this._launch(unspawned.e);
            if (launched === false) {
                // The next heartbeat can retry after the normal backoff.
                unspawned.spawned = false;
            } else if (launched === true) {
                this._noteLaunch(unspawned.e.key, now);
            }
            // null means no relaunch path; leave it marked as attempted.
        }

        const slowMultiWindowApp = r.pending.some(x => {
            if (x.claimed)
                return false;
            const key = x.e.key;
            if (r.pending.filter(y => y.e.key === key).length <= 1)
                return false;
            return Boolean(r.launchCount && r.launchCount[key]) ||
                this._isRunningApp(x.e.appId);
        });
        if (slowMultiWindowApp)
            this._extendRestore(now);

        if (r.pending.every(x => x.claimed)) {
            r.allClaimedAt = r.allClaimedAt ?? now;
            if (now - r.allClaimedAt > 4000)
                this._finishRestore(r.generation);
        } else {
            r.allClaimedAt = null;
            if (now > r.deadline) {
                log(`restore deadline hit (${r.pending.filter(x => !x.claimed).length} missing)`);
                this._finishRestore(r.generation);
            }
        }
    }

    _finishRestore(generation = null) {
        const r = this._restore;
        if (!r || (generation !== null && r.generation !== generation))
            return;
        const total = r.pending.length;
        const missing = r.pending.filter(x => !x.claimed);
        if (missing.length && GLib.get_monotonic_time() / 1000 < r.deadline) {
            // Still waiting for slow apps (Steam, ...) to show their windows.
            this._timeout(15000, () => this._finishRestore(r.generation), r.generation);
            return;
        }
        const explicitSave = this._pendingSaveExplicit;
        this._pendingSave = false;
        this._pendingSaveExplicit = false;
        // A save deferred by an incomplete restore must not overwrite the
        // source session. The CLI asks the user to retry after the restore;
        // only a fresh explicit save may accept the current, partial layout.
        const saveAfterRestore = !missing.length;
        this._restoreFinishing = saveAfterRestore ? r : null;
        this._restore = null;
        // Automatic saves stay blocked after an incomplete restore. This
        // preserves missing entries instead of silently deleting them.
        // Once preservation is requested, only a successful explicit save
        // clears it; a later complete automatic restore must not do so.
        if (missing.length)
            this._setRestoreIncomplete(true);
        const lost = missing.map(x => x.e.argv0 || x.e.appId || x.e.key);
        log(`restore finished: ${total - missing.length}/${total}` +
            (lost.length ? `, missing: ${lost.join(', ')}` : ''));
        if (lost.length) {
            Main.notify('Workspace Session Restore',
                `${total - lost.length}/${total} windows restored, missing: ` +
                lost.slice(0, 6).join(', ') + (lost.length > 6 ? ' …' : ''));
        }
        // Late geometry pins: Gecko browsers re-apply their own saved
        // window sizes some seconds after startup — re-assert ours. A new
        // restore increments the generation and invalidates these callbacks.
        const pins = r.pending.filter(x => x.claimed);
        const pin = attempt => {
            if (attempt > 3 || this._restoreGeneration !== r.generation)
                return;
            for (const p of pins)
                this._apply(p);
            this._timeout(5000, () => pin(attempt + 1), r.generation);
        };
        this._timeout(5000, () => pin(1), r.generation);
        if (saveAfterRestore) {
            // Snapshot only a complete restore, or an explicit user request.
            // Keep the finishing entry visible until this callback so a window
            // destroyed in the meantime can cancel an automatic snapshot.
            this._timeout(3000, () => {
                // A save requested while the snapshot was pending must not be
                // lost when the callback captured the earlier explicit flag.
                const pendingExplicit = this._pendingSaveExplicit;
                this._pendingSave = false;
                this._pendingSaveExplicit = false;
                this._restoreFinishing = null;
                const saveExplicit = explicitSave || pendingExplicit;
                // A destroyed window or an earlier incomplete restore keeps
                // the preservation guard set. Deferred requests must not
                // bypass it; an explicit save after finalization can retry.
                if (this._restoreIncomplete)
                    return;
                this._requestSave(true, saveExplicit);
            }, r.generation);
        }
    }

    // Returns true on launch, false on a retryable error, and null when no
    // relaunch path exists (which is permanent for this restore attempt).
    _launch(e) {
        let desktopAttempted = false;
        if (e.appId) {
            try {
                const info = GioUnix.DesktopAppInfo.new(e.appId);
                if (info) {
                    const ctx = global.create_app_launch_context(0, -1);
                    desktopAttempted = true;
                    if (info.launch([], ctx)) {
                        log(`launched ${e.appId}`);
                        return true;
                    }
                }
            } catch (err) {
                desktopAttempted = true;
                log(`desktop launch failed for ${e.appId}; trying argv fallback: ${err.message}`);
            }
        }

        // Keep fallback launching outside the desktop-launch try block: a
        // broken desktop entry must not prevent a valid argv/AppImage launch.
        try {
            let argv = e.argv;
            if (e.appimage)
                argv = [e.appimage, ...(e.argv ? e.argv.slice(1) : [])];
            if (!argv) {
                log(`no relaunch path for ${e.key}`);
                return desktopAttempted ? false : null;
            }
            const launcher = new Gio.SubprocessLauncher({
                flags: Gio.SubprocessFlags.STDOUT_SILENCE |
                    Gio.SubprocessFlags.STDERR_SILENCE,
            });
            if (e.cwd && GLib.file_test(e.cwd, GLib.FileTest.IS_DIR))
                launcher.set_cwd(e.cwd);
            launcher.spawnv(argv);
            log(`spawned ${argv[0]}`);
            return true;
        } catch (err) {
            log(`launch failed for ${e.argv0 || e.key}: ${err.message}`);
            return false;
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
