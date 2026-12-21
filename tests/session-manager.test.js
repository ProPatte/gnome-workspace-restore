const assert = require('assert');
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const vm = require('vm');

let nowMs = 1000000;
let nextTimerId = 1;
const timers = new Map();
const files = new Map();
const PRESERVE_PATH = '/tmp/.config/workspace-restore/session-preserve';
const SAVE_ACK_PATH = '/tmp/.config/workspace-restore/save-ack';
const notifications = [];
let monitorCallback = null;

const GLib = {
    PRIORITY_DEFAULT: 0,
    PRIORITY_LOW: 0,
    SOURCE_REMOVE: false,
    SOURCE_CONTINUE: true,
    FileTest: { EXISTS: 1, IS_DIR: 2 },
    get_home_dir: () => '/tmp',
    build_filenamev: parts => parts.join('/'),
    get_monotonic_time: () => nowMs * 1000,
    file_get_contents: path => {
        if (!files.has(path))
            throw new Error('missing');
        return [true, new TextEncoder().encode(files.get(path))];
    },
    file_test: path => files.has(path) || fs.existsSync(path),
    timeout_add: (priority, ms, fn) => {
        const id = nextTimerId++;
        timers.set(id, { fn, ms, removed: false });
        return id;
    },
    timeout_add_seconds: (priority, seconds, fn) =>
        GLib.timeout_add(priority, seconds * 1000, fn),
    Source: { remove: id => {
        const timer = timers.get(id);
        if (timer)
            timer.removed = true;
    } },
    mkdir_with_parents: () => {},
    file_set_contents: (path, data) => files.set(path, data),
    rename: (from, to) => {
        files.set(to, files.get(from));
        files.delete(from);
    },
    unlink: path => files.delete(path),
    path_get_basename: path => path.split('/').pop(),
};

const display = {
    get_tab_list: () => [],
    connect: () => 1,
    disconnect: () => {},
};
const context = {
    GLib,
    Gio: {
        FileMonitorFlags: { WATCH_MOVES: 1 },
        FileMonitorEvent: { DELETED: 2, RENAMED: 8, MOVED_IN: 9 },
        File: { new_for_path: () => ({
            monitor_directory: () => ({
                connect: (signal, callback) => { monitorCallback = callback; },
                cancel: () => {},
            }),
        }) },
    },
    GioUnix: {},
    Meta: {
        TabList: { NORMAL: 0, NORMAL_ALL: 1 },
        WindowType: { NORMAL: 0, DIALOG: 1 },
        MaximizeFlags: { BOTH: 3 },
    },
    Shell: {},
    Main: { notify: (...args) => notifications.push(args) },
    global: {
        display,
        window_manager: { connect: () => 1, disconnect: () => {} },
        workspace_manager: {},
    },
    console: { log: () => {} },
    TextDecoder,
    TextEncoder,
};
vm.createContext(context);
let source = fs.readFileSync(
    path.join(__dirname, '..', 'extension', 'extension.js'), 'utf8');
source = source.replace(/^import .*;\n/gm, '');
source = source.replace(/export default class WorkspaceRestoreExtension[\s\S]*$/, '');
source += '\nglobalThis.SessionManager = SessionManager;';
vm.runInContext(source, context);
const SessionManager = context.SessionManager;

test('session manager regression suite', () => {
    function manager(preserveMarker = false) {
        if (!preserveMarker) {
            files.delete(PRESERVE_PATH);
            files.delete(SAVE_ACK_PATH);
        }
        const m = new SessionManager();
        m._saveCalls = [];
        m._save = force => {
            m._saveCalls.push(force);
            return true;
        };
        m._apply = () => {};
        m._launch = () => true;
        m._timeoutCalls = [];
        m._timeout = (ms, fn, generation = null) => {
            const call = { ms, fn, generation };
            m._timeoutCalls.push(call);
            return m._timeoutCalls.length;
        };
        return m;
    }

    // Incomplete restores preserve the source and suppress automatic saves.
    {
        const m = manager();
        m._restore = {
            pending: [
                { e: { key: 'a' }, claimed: true },
                { e: { key: 'b' }, claimed: false },
            ],
            generation: 1,
            deadline: 0,
        };
        m._finishRestore(1);
        assert.strictEqual(m._restoreIncomplete, true);
        assert.strictEqual(files.has(PRESERVE_PATH), true);
        assert.strictEqual(m._timeoutCalls.some(call => call.ms === 3000), false);
        m._requestSave(false);
        assert.strictEqual(m._saveCalls.length, 0);
        m._requestSave(true, true);
        assert.strictEqual(m._saveCalls.length, 1);
        assert.strictEqual(m._restoreIncomplete, false);
        assert.strictEqual(files.has(PRESERVE_PATH), false);
    }

    // Complete restores still schedule their normal snapshot.
    {
        const m = manager();
        m._restore = {
            pending: [{ e: { key: 'a' }, claimed: true }],
            generation: 2,
            deadline: 0,
        };
        m._finishRestore(2);
        assert.strictEqual(m._restoreIncomplete, false);
        assert.strictEqual(m._timeoutCalls.some(call => call.ms === 3000), true);
    }

    // An unreadable alternative path never requests a default-session save.
    {
        const m = manager();
        let saves = 0;
        m._requestSave = () => saves++;
        m._startRestore('/definitely/missing/session.json');
        assert.strictEqual(saves, 0);
    }

    // An invalid manual restore cancels a pending automatic restore.
    {
        const m = manager();
        m._autoRestorePending = true;
        m._autoRestoreTimer = 123;
        m._timers = [123];
        m._startRestore('/definitely/missing/session.json');
        assert.strictEqual(m._autoRestorePending, false);
        assert.strictEqual(m._autoRestoreTimer, null);
        assert.strictEqual(m._timers.includes(123), false);
    }

    // Ambiguous same-app windows are not arbitrarily claimed.
    {
        const m = manager();
        m._windowKey = () => 'app:test';
        m._restore = {
            generation: 3,
            pending: [
                { e: { key: 'app:test', title: 'One' }, claimed: false },
                { e: { key: 'app:test', title: 'Two' }, claimed: false },
            ],
        };
        const win = { get_id: () => 42, get_title: () => 'Unknown' };
        assert.strictEqual(m._tryClaim(win), false);
        assert.strictEqual(m._restore.pending.some(p => p.claimed), false);
        win.get_title = () => 'Two';
        assert.strictEqual(m._tryClaim(win), true);
        assert.strictEqual(m._restore.pending[1].claimed, true);
        assert.strictEqual(m._restore.pending[0].claimed, false);
    }

    // A window cannot claim two entries, and identical titles stay ambiguous.
    {
        const m = manager();
        m._windowKey = () => 'app:test';
        m._restore = {
            generation: 5,
            pending: [
                { e: { key: 'app:test', title: 'One' }, claimed: false },
                { e: { key: 'app:test', title: 'Two' }, claimed: false },
            ],
        };
        const win = { get_id: () => 42, get_title: () => 'One' };
        assert.strictEqual(m._tryClaim(win), true);
        win.get_title = () => 'Two';
        assert.strictEqual(m._tryClaim(win), false);
        assert.strictEqual(m._restore.pending[1].claimed, false);

        const ambiguous = manager();
        ambiguous._windowKey = () => 'app:test';
        ambiguous._restore = {
            generation: 6,
            pending: [
                { e: { key: 'app:test', title: 'Same' }, claimed: false },
                { e: { key: 'app:test', title: 'Same' }, claimed: false },
            ],
        };
        assert.strictEqual(ambiguous._tryClaim({
            get_id: () => 43, get_title: () => 'Same',
        }), false);
    }

    // Destroy handling still works if get_id() changes during destruction.
    {
        const m = manager();
        m._unwatchWindow = () => {};
        m._markDirty = () => {};
        const win = { get_id: () => 42 };
        m._restore = {
            pending: [{
                e: { key: 'app:test' }, claimed: true, winId: 42, window: win,
            }],
        };
        win.get_id = () => -1;
        m._onWindowDestroyed(win);
        assert.strictEqual(m._restore.pending[0].claimed, false);
        assert.strictEqual(m._restoreIncomplete, true);
    }

    // Failed launches are made eligible for another attempt.
    {
        const m = manager();
        m._config.autostartGraceSec = 0;
        m._config.spawnIntervalMs = 600;
        m._cancelAutoRestore = () => {};
        m._isCapturable = () => false;
        const defaultPath = '/tmp/.config/workspace-restore/session.json';
        files.set(defaultPath, JSON.stringify({
            entries: [{ key: 'app:test', title: 'Test', ws: 0 }],
        }));
        let attempts = 0;
        m._launch = () => ++attempts === 1 ? false : true;
        m._startRestore(null);
        const grace = m._timeoutCalls.find(call => call.ms === 0);
        assert(grace);
        grace.fn();
        const spawnTimers = m._timeoutCalls.filter(call => call.ms === 2500);
        assert.strictEqual(spawnTimers.length, 1);
        assert.strictEqual(m._restore.pending[0].spawned, false);
        spawnTimers[0].fn();
        assert.strictEqual(attempts, 2);
        assert.strictEqual(m._restore.pending[0].spawned, true);
    }

    function disableManager() {
        const m = manager();
        m._display = { disconnect: () => {} };
        m._createSig = 1;
        m._destroySig = 1;
        m._monitor = null;
        m._timers = [];
        m._autoRestoreTimer = null;
        return m;
    }

    // Disable preserves active, finishing, pending, and incomplete restores.
    for (const state of ['active', 'finishing', 'pending', 'incomplete']) {
        const m = disableManager();
        if (state === 'active')
            m._restore = {};
        if (state === 'finishing')
            m._restoreFinishing = {};
        if (state === 'pending')
            m._autoRestorePending = true;
        if (state === 'incomplete')
            m._restoreIncomplete = true;
        m.disable();
        assert.strictEqual(m._saveCalls.length, 0, state);
    }
    {
        const m = disableManager();
        m.disable();
        assert.strictEqual(m._saveCalls.length, 1);
    }

    // Incomplete preservation survives a new manager until explicit save.
    {
        files.clear();
        GLib.file_test = path => files.has(path);
        const sessionPath = '/tmp/.config/workspace-restore/session.json';
        files.set(sessionPath, JSON.stringify({ entries: [{ key: 'app:test' }] }));
        const first = disableManager();
        first._setRestoreIncomplete(true);
        first.disable();
        assert.strictEqual(first._saveCalls.length, 0);
        assert.strictEqual(files.has(PRESERVE_PATH), true);

        const second = manager(true);
        second._config.autoRestore = false;
        second.enable();
        assert.strictEqual(second._restoreIncomplete, true);
        second._requestSave(false);
        assert.strictEqual(second._saveCalls.length, 0);
        assert.strictEqual(second._requestSave(true, true), true);
        assert.strictEqual(files.has(PRESERVE_PATH), false);
        second.disable();
    }

    // Generation-scoped timers become no-ops after a new restore starts.
    {
        timers.clear();
        const m = new SessionManager();
        let called = 0;
        m._restoreGeneration = 1;
        const id = m._timeout(100, () => called++, 1);
        m._restoreGeneration = 2;
        timers.get(id).fn();
        assert.strictEqual(called, 0);
        assert.strictEqual(m._timers.includes(id), false);
    }

    // Dirty timers are reset rather than merely throttled.
    {
        timers.clear();
        const m = new SessionManager();
        m._requestSave = () => {};
        m._markDirty();
        const first = m._dirtyTimer;
        m._markDirty();
        const second = m._dirtyTimer;
        assert.notStrictEqual(first, second);
        assert.strictEqual(timers.get(first).removed, true);
        assert.strictEqual(timers.get(second).removed, false);
    }

    // A destroy during the deferred post-restore snapshot cancels that snapshot.
    {
        const m = manager();
        m._restore = {
            pending: [{ e: { key: 'app:test' }, claimed: true, winId: 42 }],
            generation: 4,
            deadline: 0,
        };
        m._finishRestore(4);
        assert.notStrictEqual(m._restoreFinishing, null);
        m._unwatchWindow = () => {};
        m._markDirty = () => {};
        m._onWindowDestroyed({ get_id: () => 42 });
        assert.strictEqual(m._restoreIncomplete, true);
        const snapshot = m._timeoutCalls.find(call => call.ms === 3000);
        assert(snapshot);
        snapshot.fn();
        assert.strictEqual(m._saveCalls.length, 0);
    }

    // An explicit save requested during the deferred snapshot is not lost.
    {
        const m = manager();
        m._restore = {
            pending: [{ e: { key: 'app:test' }, claimed: true, winId: 42 }],
            generation: 7,
            deadline: 0,
        };
        m._finishRestore(7);
        assert.strictEqual(m._requestSave(true, true), false);
        assert.strictEqual(m._saveCalls.length, 0);
        const snapshot = m._timeoutCalls.find(call => call.ms === 3000);
        assert(snapshot);
        snapshot.fn();
        assert.deepStrictEqual(m._saveCalls, [true]);
        assert.strictEqual(m._restoreIncomplete, false);
    }

    // A valid empty layout completes instead of blocking future saves.
    {
        files.clear();
        GLib.file_test = path => files.has(path);
        const sessionPath = '/tmp/.config/workspace-restore/session.json';
        files.set(sessionPath, JSON.stringify({ entries: [] }));
        const m = manager();
        m._config.autostartGraceSec = 0;
        m._cancelAutoRestore = () => {};
        m._isCapturable = () => false;
        m._startRestore(null, true);
        assert.notStrictEqual(m._restore, null);
        assert.strictEqual(m._restore.pending.length, 0);
        const grace = m._timeoutCalls.find(call => call.ms === 0);
        assert(grace);
        grace.fn();
        assert.strictEqual(m._restore, null);
        assert.notStrictEqual(m._restoreFinishing, null);
        const snapshot = m._timeoutCalls.find(call => call.ms === 3000);
        assert(snapshot);
        snapshot.fn();
        assert.deepStrictEqual(m._saveCalls, [true]);
        assert.strictEqual(m._restoreIncomplete, false);
    }

    // Failed auto-restore validation preserves a deleted or malformed session.
    {
        files.clear();
        GLib.file_test = path => files.has(path);
        const m = manager();
        let saves = 0;
        m._requestSave = () => { saves++; return true; };
        m._startRestore(null, true);
        assert.strictEqual(m._restoreIncomplete, true);
        assert.strictEqual(saves, 0);

        const sessionPath = '/tmp/.config/workspace-restore/session.json';
        files.set(sessionPath, 'not json');
        const malformed = manager();
        malformed._requestSave = () => { saves++; return true; };
        malformed._startRestore(null);
        assert.strictEqual(malformed._restoreIncomplete, true);
        assert.strictEqual(saves, 0);
    }

    // Destroying a claimed window makes its entry pending again.
    {
        const m = manager();
        m._unwatchWindow = () => {};
        m._markDirty = () => {};
        m._restore = {
            pending: [{ e: { key: 'app:test' }, claimed: true, winId: 42, spawned: true }],
            allClaimedAt: 1,
        };
        m._onWindowDestroyed({ get_id: () => 42 });
        assert.strictEqual(m._restore.pending[0].claimed, false);
        assert.strictEqual(m._restore.pending[0].spawned, false);
        assert.strictEqual(m._restoreIncomplete, true);
    }

    // Each watched window handles its own unmanaged notification.
    {
        const m = manager();
        const callbacks = {};
        let nextSignal = 1;
        const win = {
            get_id: () => 42,
            connect: (signal, callback) => {
                callbacks[signal] = callback;
                return nextSignal++;
            },
            disconnect: () => {},
        };
        m._markDirty = () => {};
        m._watchWindow(win);
        assert.strictEqual(typeof callbacks.unmanaged, 'function');
        m._restore = {
            pending: [{
                e: { key: 'app:test' }, claimed: true, winId: 42, window: win,
            }],
        };
        callbacks.unmanaged();
        assert.strictEqual(m._restore.pending[0].claimed, false);
        assert.strictEqual(m._restoreIncomplete, true);
    }

    // Shell.WM destroy callbacks pass an actor, not the Meta.Window itself.
    {
        const m = manager();
        m._unwatchWindow = () => {};
        m._markDirty = () => {};
        const win = { get_id: () => 42 };
        const actor = { get_meta_window: () => win };
        m._restore = {
            pending: [{
                e: { key: 'app:test' }, claimed: true, winId: 42, window: win,
            }],
        };
        m._onWindowDestroyed(actor);
        assert.strictEqual(m._restore.pending[0].claimed, false);
        assert.strictEqual(m._restoreIncomplete, true);
    }

    // A failed explicit save does not clear the preservation guard.
    {
        const m = manager();
        let saves = 0;
        m._restoreIncomplete = true;
        m._save = () => { saves++; return false; };
        assert.strictEqual(m._requestSave(true, true), false);
        assert.strictEqual(m._restoreIncomplete, true);
        m._requestSave(false);
        assert.strictEqual(saves, 1);
        m._save = () => { saves++; return true; };
        assert.strictEqual(m._requestSave(true, true), true);
        assert.strictEqual(m._restoreIncomplete, false);
        assert.strictEqual(saves, 2);
    }

    // Save acknowledgements identify deferred, successful, and failed requests.
    {
        const m = manager();
        m._restore = {};
        assert.strictEqual(m._requestSave(true, true, 'token-deferred'), false);
        assert.deepStrictEqual(JSON.parse(files.get(SAVE_ACK_PATH)), {
            token: 'token-deferred', status: 'deferred',
        });
        m._restore = null;
        assert.strictEqual(m._requestSave(true, true, 'token-ok'), true);
        assert.deepStrictEqual(JSON.parse(files.get(SAVE_ACK_PATH)), {
            token: 'token-ok', status: 'ok',
        });
        m._save = () => false;
        assert.strictEqual(m._requestSave(true, true, 'token-failed'), false);
        assert.deepStrictEqual(JSON.parse(files.get(SAVE_ACK_PATH)), {
            token: 'token-failed', status: 'failed',
        });
    }

    // A preservation-marker cleanup failure fails the explicit request safely.
    {
        const m = manager();
        files.set(PRESERVE_PATH, '1');
        const originalUnlink = GLib.unlink;
        GLib.unlink = path => {
            if (path === PRESERVE_PATH)
                throw new Error('marker is read-only');
            originalUnlink(path);
        };
        try {
            assert.strictEqual(m._requestSave(true, true, 'token-marker-failure'), false);
            assert.strictEqual(m._restoreIncomplete, true);
            assert.deepStrictEqual(JSON.parse(files.get(SAVE_ACK_PATH)), {
                token: 'token-marker-failure', status: 'failed',
            });
        } finally {
            GLib.unlink = originalUnlink;
            files.delete(PRESERVE_PATH);
        }
    }

    // A throwing desktop launcher still permits the argv fallback.
    {
        context.GioUnix.DesktopAppInfo = { new: () => ({
            launch: () => { throw new Error('desktop failure'); },
        }) };
        context.global.create_app_launch_context = () => ({});
        context.Gio.SubprocessFlags = { STDOUT_SILENCE: 1, STDERR_SILENCE: 2 };
        let spawned = 0;
        context.Gio.SubprocessLauncher = class {
            set_cwd() {}
            spawnv() { spawned++; }
        };
        const m = new SessionManager();
        const result = m._launch({
            appId: 'broken.desktop', argv: ['/bin/true'], key: 'app:test',
        });
        assert.strictEqual(result, true);
        assert.strictEqual(spawned, 1);
    }

    // Atomic rename events are handled using the destination trigger file.
    {
        files.clear();
        GLib.file_test = path => files.has(path);
        monitorCallback = null;
        const m = manager();
        m.enable();
        assert.notStrictEqual(monitorCallback, null);
        const triggerPath = '/tmp/.config/workspace-restore/trigger-restore';
        const layoutPath = '/tmp/named-layout.json';
        files.set(triggerPath, layoutPath);
        files.set(layoutPath, JSON.stringify({
            entries: [{ key: 'app:test', title: 'Named', ws: 0 }],
        }));
        const source = {
            get_basename: () => '.trigger.tmp',
            get_path: () => '/tmp/.config/workspace-restore/.trigger.tmp',
            query_exists: () => false,
        };
        const target = {
            get_basename: () => 'trigger-restore',
            get_path: () => triggerPath,
            query_exists: () => files.has(triggerPath),
        };
        monitorCallback(null, source, target,
            context.Gio.FileMonitorEvent.RENAMED);
        assert.notStrictEqual(m._restore, null);
        assert.strictEqual(m._restore.path, layoutPath);
        assert.strictEqual(files.has(triggerPath), false);
        m.disable();
    }

    // MOVED_IN already reports the destination in file, not in other.
    {
        files.clear();
        GLib.file_test = path => files.has(path);
        monitorCallback = null;
        const m = manager();
        m.enable();
        const triggerPath = '/tmp/.config/workspace-restore/trigger-restore';
        const layoutPath = '/tmp/moved-layout.json';
        files.set(triggerPath, layoutPath);
        files.set(layoutPath, JSON.stringify({
            entries: [{ key: 'app:test', title: 'Moved', ws: 0 }],
        }));
        const destination = {
            get_basename: () => 'trigger-restore',
            get_path: () => triggerPath,
            query_exists: () => files.has(triggerPath),
        };
        const outsideSource = {
            get_basename: () => 'outside-trigger',
            get_path: () => '/tmp/outside-trigger',
            query_exists: () => false,
        };
        monitorCallback(null, destination, outsideSource,
            context.Gio.FileMonitorEvent.MOVED_IN);
        assert.notStrictEqual(m._restore, null);
        assert.strictEqual(m._restore.path, layoutPath);
        assert.strictEqual(files.has(triggerPath), false);
        m.disable();
    }

    // Clear invalidates active restores and removes session/preservation state.
    {
        files.clear();
        GLib.file_test = path => files.has(path);
        monitorCallback = null;
        const m = manager();
        m.enable();
        const sessionPath = '/tmp/.config/workspace-restore/session.json';
        const triggerPath = '/tmp/.config/workspace-restore/trigger-clear';
        files.set(sessionPath, 'old session');
        files.set(PRESERVE_PATH, '1');
        files.set(triggerPath, '');
        m._restore = { generation: 4, pending: [] };
        m._restoreFinishing = {};
        m._restoreGeneration = 4;
        m._autoRestorePending = true;
        m._pendingSave = true;
        m._pendingSaveExplicit = true;
        m._dirtyTimer = 999;
        const source = {
            get_basename: () => '.trigger-clear.tmp',
            get_path: () => '/tmp/.config/workspace-restore/.trigger-clear.tmp',
            query_exists: () => false,
        };
        const target = {
            get_basename: () => 'trigger-clear',
            get_path: () => triggerPath,
            query_exists: () => files.has(triggerPath),
        };
        monitorCallback(null, source, target,
            context.Gio.FileMonitorEvent.RENAMED);
        assert.strictEqual(m._restore, null);
        assert.strictEqual(m._restoreFinishing, null);
        assert.strictEqual(m._autoRestorePending, false);
        assert.strictEqual(m._pendingSave, false);
        assert.strictEqual(m._pendingSaveExplicit, false);
        assert.strictEqual(m._restoreIncomplete, false);
        assert.strictEqual(m._restoreGeneration, 5);
        assert.strictEqual(m._dirtyTimer, null);
        assert.strictEqual(files.has(sessionPath), false);
        assert.strictEqual(files.has(PRESERVE_PATH), false);
        assert.strictEqual(files.has(triggerPath), false);
        m.disable();
    }

    // First run saves a baseline but does not schedule a restore for that baseline.
    {
        files.clear();
        GLib.file_test = path => files.has(path);
        const m = manager();
        m.enable();
        assert.strictEqual(m._autoRestorePending, false);
        assert.strictEqual(m._autoRestoreTimer, null);
        assert.strictEqual(m._timeoutCalls.length, 0);
        assert.strictEqual(m._saveCalls.length, 1);
        m.disable();
    }

    // Existing sessions are not overwritten on enable with auto-restore off.
    {
        files.clear();
        GLib.file_test = path => files.has(path);
        const sessionPath = '/tmp/.config/workspace-restore/session.json';
        files.set(sessionPath, JSON.stringify({ entries: [{ key: 'app:test' }] }));
        const m = manager();
        m._config.autoRestore = false;
        m.enable();
        assert.strictEqual(m._saveCalls.length, 0);
        assert.strictEqual(m._autoRestorePending, false);
        m.disable();
        assert.strictEqual(m._saveCalls.length, 1);
    }

    // An existing session schedules auto-restore without a baseline overwrite.
    {
        files.clear();
        GLib.file_test = path => files.has(path);
        const sessionPath = '/tmp/.config/workspace-restore/session.json';
        files.set(sessionPath, JSON.stringify({ entries: [{ key: 'app:test' }] }));
        const m = manager();
        m.enable();
        assert.strictEqual(m._autoRestorePending, true);
        assert.notStrictEqual(m._autoRestoreTimer, null);
        assert.strictEqual(m._saveCalls.length, 0);
        assert.strictEqual(m._timeoutCalls.some(call => call.ms === 3000), true);
        m.disable();
    }
});
