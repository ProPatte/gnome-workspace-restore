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
    file_test: path => files.has(path),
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
    get_n_monitors: () => 1,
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
source += '\nglobalThis.SessionManager = SessionManager; globalThis.winId = winId;';
vm.runInContext(source, context);
const SessionManager = context.SessionManager;
const winId = context.winId;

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

test('incomplete restores preserve the source and suppress automatic saves', () => {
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
});

test('an explicit save deferred by an incomplete restore is not applied later', () => {
    const m = manager();
    m._restore = {
        pending: [
            { e: { key: 'a' }, claimed: true },
            { e: { key: 'b' }, claimed: false },
        ],
        generation: 8,
        deadline: 0,
    };
    assert.strictEqual(m._requestSave(true, true, 'token-incomplete'), false);
    assert.strictEqual(m._pendingSaveExplicit, true);
    m._finishRestore(8);
    assert.strictEqual(m._restoreIncomplete, true);
    assert.strictEqual(files.has(PRESERVE_PATH), true);
    assert.strictEqual(m._timeoutCalls.some(call => call.ms === 3000), false);
    assert.deepStrictEqual(m._saveCalls, []);
    m._requestSave(false);
    assert.deepStrictEqual(m._saveCalls, []);
    // A fresh request after finalization is an explicit acceptance of the
    // partial layout and is therefore allowed to clear preservation.
    assert.strictEqual(m._requestSave(true, true, 'token-after'), true);
    assert.deepStrictEqual(m._saveCalls, [true]);
    assert.strictEqual(files.has(PRESERVE_PATH), false);
});

test('complete restores still schedule their normal snapshot', () => {
    const m = manager();
    m._restore = {
        pending: [{ e: { key: 'a' }, claimed: true }],
        generation: 2,
        deadline: 0,
    };
    m._finishRestore(2);
    assert.strictEqual(m._restoreIncomplete, false);
    assert.strictEqual(m._timeoutCalls.some(call => call.ms === 3000), true);
});

test('an unreadable alternative path never requests a default-session save', () => {
    const m = manager();
    let saves = 0;
    m._requestSave = () => saves++;
    m._startRestore('/definitely/missing/session.json');
    assert.strictEqual(saves, 0);
});

test('an invalid manual restore cancels a pending automatic restore', () => {
    const m = manager();
    m._autoRestorePending = true;
    m._autoRestoreTimer = 123;
    m._timers = [123];
    m._startRestore('/definitely/missing/session.json');
    assert.strictEqual(m._autoRestorePending, false);
    assert.strictEqual(m._autoRestoreTimer, null);
    assert.strictEqual(m._timers.includes(123), false);
});

test('ambiguous same-app windows are not arbitrarily claimed', () => {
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
});

test('a window cannot claim two entries, and identical titles stay ambiguous', () => {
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
});

test('destroy handling still works if get_id() changes during destruction', () => {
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
});

test('failed launches are made eligible for another attempt', () => {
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
});

test('disable preserves active, finishing, pending, and incomplete restores', () => {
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
    const m = disableManager();
    m.disable();
    assert.strictEqual(m._saveCalls.length, 1);
});

test('incomplete preservation survives a new manager until explicit save', () => {
    files.clear();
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
});

test('generation-scoped timers become no-ops after a new restore starts', () => {
    timers.clear();
    const m = new SessionManager();
    let called = 0;
    m._restoreGeneration = 1;
    const id = m._timeout(100, () => called++, 1);
    m._restoreGeneration = 2;
    timers.get(id).fn();
    assert.strictEqual(called, 0);
    assert.strictEqual(m._timers.includes(id), false);
});

test('dirty timers are reset rather than merely throttled', () => {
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
});

test('a destroy during the deferred post-restore snapshot cancels that snapshot', () => {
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
});

test('an explicit save requested during the deferred snapshot is not lost', () => {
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
});

test('a deferred explicit save cannot bypass preservation after a destroy', () => {
    const m = manager();
    m._restore = {
        pending: [{ e: { key: 'app:test' }, claimed: true, winId: 42 }],
        generation: 9,
        deadline: 0,
    };
    m._finishRestore(9);
    assert.strictEqual(m._requestSave(true, true), false);
    m._unwatchWindow = () => {};
    m._markDirty = () => {};
    m._onWindowDestroyed({ get_id: () => 42 });
    assert.strictEqual(m._restoreIncomplete, true);
    const snapshot = m._timeoutCalls.find(call => call.ms === 3000);
    assert(snapshot);
    snapshot.fn();
    assert.deepStrictEqual(m._saveCalls, []);
    assert.strictEqual(files.has(PRESERVE_PATH), true);
});

test('a valid empty layout completes instead of blocking future saves', () => {
    files.clear();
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
});

test('failed auto-restore validation preserves a deleted or malformed session', () => {
    files.clear();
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
    files.delete(sessionPath);
});

test('destroying a claimed window makes its entry pending again', () => {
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
});

test('each watched window handles its own unmanaged notification', () => {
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
});

test('Shell.WM destroy callbacks pass an actor, not the Meta.Window itself', () => {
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
});

test('a failed explicit save does not clear the preservation guard', () => {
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
});

test('save acknowledgements identify deferred, successful, and failed requests', () => {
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
});

test('a preservation-marker cleanup failure fails the explicit request safely', () => {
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
});

test('a throwing desktop launcher still permits the argv fallback', () => {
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
    delete context.GioUnix.DesktopAppInfo;
    delete context.global.create_app_launch_context;
    delete context.Gio.SubprocessFlags;
    delete context.Gio.SubprocessLauncher;
});

test('atomic rename events are handled using the destination trigger file', () => {
    files.clear();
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
});

test('MOVED_IN already reports the destination in file, not in other', () => {
    files.clear();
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
});

test('clear invalidates active restores and removes session/preservation state', () => {
    files.clear();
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
});

test('first run saves a baseline but does not schedule a restore for that baseline', () => {
    files.clear();
    const m = manager();
    m.enable();
    assert.strictEqual(m._autoRestorePending, false);
    assert.strictEqual(m._autoRestoreTimer, null);
    assert.strictEqual(m._timeoutCalls.length, 0);
    assert.strictEqual(m._saveCalls.length, 1);
    m.disable();
});

test('existing sessions are not overwritten on enable with auto-restore off', () => {
    files.clear();
    const sessionPath = '/tmp/.config/workspace-restore/session.json';
    files.set(sessionPath, JSON.stringify({ entries: [{ key: 'app:test' }] }));
    const m = manager();
    m._config.autoRestore = false;
    m.enable();
    assert.strictEqual(m._saveCalls.length, 0);
    assert.strictEqual(m._autoRestorePending, false);
    m.disable();
    assert.strictEqual(m._saveCalls.length, 1);
});

test('an existing session schedules auto-restore without a baseline overwrite', () => {
    files.clear();
    const sessionPath = '/tmp/.config/workspace-restore/session.json';
    files.set(sessionPath, JSON.stringify({ entries: [{ key: 'app:test' }] }));
    const m = manager();
    m.enable();
    assert.strictEqual(m._autoRestorePending, true);
    assert.notStrictEqual(m._autoRestoreTimer, null);
    assert.strictEqual(m._saveCalls.length, 0);
    assert.strictEqual(m._timeoutCalls.some(call => call.ms === 3000), true);
    m.disable();
});

test('an explicit save during the auto-restore delay is deferred, not applied', () => {
    files.clear();
    monitorCallback = null;
    const sessionPath = '/tmp/.config/workspace-restore/session.json';
    files.set(sessionPath, JSON.stringify({ entries: [{ key: 'app:test' }] }));
    const m = manager();
    m.enable();
    assert.strictEqual(m._autoRestorePending, true);
    const triggerPath = '/tmp/.config/workspace-restore/trigger-save';
    files.set(triggerPath, 'token-defer');
    const target = {
        get_basename: () => 'trigger-save',
        get_path: () => triggerPath,
        query_exists: () => files.has(triggerPath),
    };
    monitorCallback(null, target, null,
        context.Gio.FileMonitorEvent.MOVED_IN);
    assert.strictEqual(m._autoRestorePending, true);
    assert.strictEqual(m._saveCalls.length, 0);
    assert.deepStrictEqual(JSON.parse(files.get(SAVE_ACK_PATH)), {
        token: 'token-defer', status: 'deferred',
    });
    assert.strictEqual(files.has(triggerPath), false);
    m.disable();
});

test('winId fallback does not collide with real window ids', () => {
    const real = winId({ get_id: () => 42 });
    const seq = winId({
        get_id: () => { throw new Error('no id'); },
        get_stable_sequence: () => 42,
    });
    assert.strictEqual(real, 42);
    assert.strictEqual(seq, 'seq:42');
    assert.notStrictEqual(seq, real);
    assert.strictEqual(winId({
        get_id: () => { throw new Error('no id'); },
        get_stable_sequence: () => { throw new Error('no seq'); },
    }), -1);
});

test('a fully applied minimized window is not churned by repeated applies', () => {
    const m = new SessionManager();
    let unminimized = 0;
    let minimized = 0;
    let monitorMoves = 0;
    const win = {
        get_id: () => 77,
        minimized: true,
        maximized: 0,
        get_frame_rect: () => ({ x: 10, y: 10, width: 100, height: 100 }),
        get_monitor: () => 0,
        unminimize() { unminimized++; this.minimized = false; },
        minimize() { minimized++; this.minimized = true; },
        change_workspace: () => {},
        move_to_monitor: () => { monitorMoves++; },
        move_frame: () => {},
        move_resize_frame: () => {},
    };
    const savedTabList = context.global.display.get_tab_list;
    const savedWsManager = context.global.workspace_manager;
    const savedMonitorCount = context.global.display.get_n_monitors;
    context.global.display.get_tab_list = () => [win];
    context.global.workspace_manager = {
        get_n_workspaces: () => 2,
        get_workspace_by_index: index => ({
            list_windows: () => (index === 0 ? [win] : []),
        }),
    };
    try {
        const e = {
            key: 'k', ws: 0, monitor: 0, x: 10, y: 10, w: 100, h: 100,
            maximized: 0, minimized: true, argv0: 'test',
        };
        m._apply({ winId: 77, e });
        assert.strictEqual(unminimized, 0);
        assert.strictEqual(minimized, 0);
        m._apply({ winId: 77, e });
        assert.strictEqual(unminimized, 0);

        // A drifted minimized window is still corrected, once.
        m._apply({ winId: 77, e: { ...e, x: 20 } });
        assert.strictEqual(unminimized, 1);
        assert.strictEqual(minimized, 1);
        assert.strictEqual(win.minimized, true);

        // An out-of-range monitor index (unplugged screen) is not chased,
        // but a valid different monitor still moves the window.
        m._apply({ winId: 77, e: { ...e, monitor: 5 } });
        assert.strictEqual(monitorMoves, 0);
        context.global.display.get_n_monitors = () => 2;
        m._apply({ winId: 77, e: { ...e, monitor: 1 } });
        assert.strictEqual(monitorMoves, 1);
    } finally {
        context.global.display.get_tab_list = savedTabList;
        context.global.workspace_manager = savedWsManager;
        context.global.display.get_n_monitors = savedMonitorCount;
    }
});

test('apply uses the Meta.Display monitor count API', () => {
    const m = new SessionManager();
    let monitorCountCalls = 0;
    const win = {
        get_id: () => 77,
        minimized: false,
        maximized: 0,
        get_frame_rect: () => ({ x: 10, y: 10, width: 100, height: 100 }),
        get_monitor: () => 0,
    };
    const savedTabList = context.global.display.get_tab_list;
    const savedWsManager = context.global.workspace_manager;
    const savedGetNMonitors = context.global.display.get_n_monitors;
    context.global.display.get_tab_list = () => [win];
    context.global.display.get_n_monitors = () => {
        monitorCountCalls++;
        return 1;
    };
    context.global.workspace_manager = {
        get_n_workspaces: () => 1,
        get_workspace_by_index: () => ({ list_windows: () => [win] }),
    };
    try {
        const e = {
            key: 'k', ws: 0, monitor: 0, x: 10, y: 10, w: 100, h: 100,
            maximized: 0, minimized: false, argv0: 'test',
        };
        assert.doesNotThrow(() => m._apply({ winId: 77, e }));
        assert.strictEqual(monitorCountCalls > 0, true);
    } finally {
        context.global.display.get_tab_list = savedTabList;
        context.global.workspace_manager = savedWsManager;
        context.global.display.get_n_monitors = savedGetNMonitors;
    }
});

test('apply rechecks geometry after workspace and monitor changes', () => {
    const m = new SessionManager();
    let currentWs = 1;
    let currentMonitor = 0;
    let rect = { x: 10, y: 10, width: 100, height: 100 };
    const calls = [];
    const win = {
        get_id: () => 77,
        minimized: false,
        maximized: 0,
        get_frame_rect: () => ({ ...rect }),
        get_monitor: () => currentMonitor,
        change_workspace: target => {
            currentWs = target.index;
            calls.push('workspace');
        },
        move_to_monitor: monitor => {
            currentMonitor = monitor;
            rect = { x: 0, y: 0, width: 200, height: 200 };
            calls.push('monitor');
        },
        move_frame: (user, x, y) => {
            calls.push('move_frame');
            rect = { ...rect, x, y };
        },
        move_resize_frame: (user, x, y, w, h) => {
            calls.push('resize');
            rect = { x, y, width: w, height: h };
        },
        unmaximize: () => calls.push('unmaximize'),
        maximize: () => calls.push('maximize'),
        unminimize: () => calls.push('unminimize'),
        minimize: () => calls.push('minimize'),
    };
    const savedTabList = context.global.display.get_tab_list;
    const savedWsManager = context.global.workspace_manager;
    const savedGetNMonitors = context.global.display.get_n_monitors;
    context.global.display.get_tab_list = () => [win];
    context.global.display.get_n_monitors = () => 2;
    context.global.workspace_manager = {
        get_n_workspaces: () => 2,
        get_workspace_by_index: index => ({
            index,
            list_windows: () => index === currentWs ? [win] : [],
        }),
    };
    try {
        const e = {
            key: 'k', ws: 0, monitor: 1, x: 10, y: 10, w: 100, h: 100,
            maximized: 0, minimized: false, argv0: 'test',
        };
        m._apply({ winId: 77, e });
        assert.strictEqual(currentWs, 0);
        assert.strictEqual(currentMonitor, 1);
        assert.strictEqual(calls.includes('move_frame'), true);
        assert.strictEqual(calls.includes('resize'), true);
        assert.deepStrictEqual(rect, { x: 10, y: 10, width: 100, height: 100 });
    } finally {
        context.global.display.get_tab_list = savedTabList;
        context.global.workspace_manager = savedWsManager;
        context.global.display.get_n_monitors = savedGetNMonitors;
    }
});

test('apply treats missing layout fields as unspecified', () => {
    const m = new SessionManager();
    const workspaceIndices = [];
    const monitorMoves = [];
    const geometryCalls = [];
    const win = {
        get_id: () => 77,
        minimized: false,
        maximized: 0,
        get_frame_rect: () => ({ x: 1, y: 2, width: 3, height: 4 }),
        get_monitor: () => 0,
        change_workspace: () => geometryCalls.push('workspace'),
        move_to_monitor: monitor => monitorMoves.push(monitor),
        move_frame: () => geometryCalls.push('move_frame'),
        move_resize_frame: () => geometryCalls.push('resize'),
        unmaximize: () => geometryCalls.push('unmaximize'),
        maximize: () => geometryCalls.push('maximize'),
        unminimize: () => geometryCalls.push('unminimize'),
        minimize: () => geometryCalls.push('minimize'),
    };
    const savedTabList = context.global.display.get_tab_list;
    const savedWsManager = context.global.workspace_manager;
    context.global.display.get_tab_list = () => [win];
    context.global.workspace_manager = {
        get_n_workspaces: () => 1,
        get_workspace_by_index: index => {
            workspaceIndices.push(index);
            return { list_windows: () => [win] };
        },
    };
    try {
        assert.doesNotThrow(() => m._apply({
            winId: 77, e: { key: 'k', argv0: 'test' },
        }));
        assert.deepStrictEqual(workspaceIndices, []);
        assert.deepStrictEqual(monitorMoves, []);
        assert.deepStrictEqual(geometryCalls, []);
    } finally {
        context.global.display.get_tab_list = savedTabList;
        context.global.workspace_manager = savedWsManager;
    }
});

test('apply contains window probe failures', () => {
    const m = new SessionManager();
    const win = {
        get_id: () => 77,
        minimized: false,
        maximized: 0,
        get_frame_rect: () => { throw new Error('destroyed window'); },
        get_monitor: () => 0,
    };
    const savedTabList = context.global.display.get_tab_list;
    context.global.display.get_tab_list = () => [win];
    try {
        assert.doesNotThrow(() => m._apply({
            winId: 77,
            e: {
                key: 'k', ws: 0, monitor: 0, x: 0, y: 0, w: 10, h: 10,
                maximized: 0, minimized: false, argv0: 'test',
            },
        }));
    } finally {
        context.global.display.get_tab_list = savedTabList;
    }
});

test('a slow multi-window app is not launched twice before its first claim', () => {
    const m = manager();
    const key = 'app:librewolf.desktop';
    const first = { e: { key }, claimed: false, spawned: true };
    const second = { e: { key }, claimed: false, spawned: false };
    m._windowKey = () => key;
    m._isCapturable = () => true;
    m._restore = {
        pending: [first, second],
        launchCount: { [key]: 1 },
        lastKeySpawn: { [key]: nowMs - 5000 },
    };
    const savedTabList = context.global.display.get_tab_list;
    context.global.display.get_tab_list = () => [];
    try {
        assert.strictEqual(m._mayLaunch(second), false);
        first.claimed = true;
        first.winId = 42;
        assert.strictEqual(m._mayLaunch(second), true);
    } finally {
        context.global.display.get_tab_list = savedTabList;
    }
});

test('an already-running multi-window app is not launched again', () => {
    const m = manager();
    const key = 'app:librewolf.desktop';
    const first = { e: { key, appId: 'librewolf.desktop' }, claimed: false };
    const second = { e: { key, appId: 'librewolf.desktop' }, claimed: false };
    m._restore = {
        pending: [first, second],
        launchCount: { [key]: 0 },
        lastKeySpawn: {},
    };
    const savedAppSystem = context.Shell.AppSystem;
    let running = [{ get_id: () => 'LibreWolf.desktop' }];
    context.Shell.AppSystem = {
        get_default: () => ({ get_running: () => running }),
    };
    try {
        assert.strictEqual(m._mayLaunch(first), false);
        assert.strictEqual(m._mayLaunch(second), false);
        running = [];
        assert.strictEqual(m._mayLaunch(first), true);
    } finally {
        context.Shell.AppSystem = savedAppSystem;
    }
});

test('a running multi-window app gets grace even before a launch', () => {
    const m = manager();
    const key = 'app:librewolf.desktop';
    const start = nowMs;
    const savedNow = nowMs;
    const savedTabList = context.global.display.get_tab_list;
    m._windowKey = () => key;
    m._isCapturable = () => true;
    m._isRunningApp = () => true;
    m._restore = {
        generation: 5,
        pending: [
            { e: { key, appId: 'librewolf.desktop', title: 'One' }, claimed: false, spawned: false },
            { e: { key, appId: 'librewolf.desktop', title: 'Two' }, claimed: false, spawned: false },
        ],
        deadline: start + 1000,
        maxDeadline: start + 400000,
        lastSpawn: start,
        launchCount: {},
        lastKeySpawn: {},
        allClaimedAt: null,
    };
    context.global.display.get_tab_list = () => [];
    try {
        nowMs = start + 200000;
        m._heartbeat();
        assert.notStrictEqual(m._restore, null);
        assert.strictEqual(m._restore.deadline, start + 400000);
    } finally {
        nowMs = savedNow;
        context.global.display.get_tab_list = savedTabList;
    }
});

test('ambiguous same-app windows get bounded grace without being guessed', () => {
    const m = manager();
    const key = 'app:test';
    const start = nowMs;
    m._windowKey = () => key;
    m._restore = {
        generation: 3,
        deadline: start + 1000,
        maxDeadline: start + 400000,
        pending: [
            { e: { key, title: 'One' }, claimed: false },
            { e: { key, title: 'Two' }, claimed: false },
        ],
    };
    const win = { get_id: () => 42, get_title: () => '' };
    const savedNow = nowMs;
    try {
        assert.strictEqual(m._tryClaim(win), false);
        assert.strictEqual(m._restore.deadline, start + 300000);
        assert.strictEqual(m._restore.pending.some(p => p.claimed), false);

        nowMs = start + 100000;
        assert.strictEqual(m._tryClaim(win), false);
        assert.strictEqual(m._restore.deadline, start + 400000);
        assert.strictEqual(m._restore.pending.some(p => p.claimed), false);

        win.get_title = () => 'Two';
        assert.strictEqual(m._tryClaim(win), true);
        assert.strictEqual(m._restore.pending[0].claimed, false);
        assert.strictEqual(m._restore.pending[1].claimed, true);
    } finally {
        nowMs = savedNow;
    }
});

test('a launched multi-window app keeps a bounded grace without visible windows', () => {
    const m = manager();
    const key = 'app:librewolf.desktop';
    const start = nowMs;
    const savedNow = nowMs;
    const savedTabList = context.global.display.get_tab_list;
    m._windowKey = () => key;
    m._isCapturable = () => true;
    m._restore = {
        generation: 5,
        pending: [
            { e: { key, title: 'One' }, claimed: false, spawned: true },
            { e: { key, title: 'Two' }, claimed: false, spawned: false },
        ],
        deadline: start + 1000,
        maxDeadline: start + 400000,
        lastSpawn: start,
        launchCount: { [key]: 1 },
        lastKeySpawn: { [key]: start },
        allClaimedAt: null,
    };
    context.global.display.get_tab_list = () => [];
    try {
        nowMs = start + 200000;
        m._heartbeat();
        assert.notStrictEqual(m._restore, null);
        assert.strictEqual(m._restore.deadline, start + 400000);
    } finally {
        nowMs = savedNow;
        context.global.display.get_tab_list = savedTabList;
    }
});

test('late untitled windows can be claimed after the original deadline', () => {
    const m = manager();
    const key = 'app:librewolf.desktop';
    const start = nowMs;
    const savedNow = nowMs;
    const savedTabList = context.global.display.get_tab_list;
    const windows = [];
    const makeWindow = (id, title) => ({
        get_id: () => id,
        get_title: () => title,
    });
    const first = makeWindow(42, '');
    const second = makeWindow(43, '');
    windows.push(first);
    m._windowKey = () => key;
    m._isCapturable = () => true;
    m._restore = {
        generation: 5,
        pending: [
            { e: { key, title: 'One' }, claimed: false, spawned: true },
            { e: { key, title: 'Two' }, claimed: false, spawned: false },
        ],
        deadline: start + 1000,
        maxDeadline: start + 400000,
        lastSpawn: start,
        launchCount: { [key]: 1 },
        lastKeySpawn: { [key]: start },
        allClaimedAt: null,
    };
    context.global.display.get_tab_list = () => windows;
    try {
        assert.strictEqual(m._tryClaim(first), false);
        nowMs = start + 200000;
        windows.push(second);
        m._heartbeat();
        assert.notStrictEqual(m._restore, null);
        assert.strictEqual(m._restore.pending.some(p => p.claimed), false);

        first.get_title = () => 'One';
        second.get_title = () => 'Two';
        m._heartbeat();
        assert.strictEqual(m._restore.pending[0].claimed, true);
        assert.strictEqual(m._restore.pending[1].claimed, true);
    } finally {
        nowMs = savedNow;
        context.global.display.get_tab_list = savedTabList;
    }
});

test('title notifications re-check ambiguous same-app claims', () => {
    const m = manager();
    const key = 'app:test';
    const callbacks = {};
    let nextSignal = 1;
    const win = {
        get_id: () => 42,
        get_title: () => '',
        connect: (signal, callback) => {
            callbacks[signal] = callback;
            return nextSignal++;
        },
        disconnect: () => {},
    };
    m._windowKey = () => key;
    m._isCapturable = () => true;
    m._markDirty = () => {};
    m._restore = {
        generation: 4,
        deadline: nowMs + 1000,
        maxDeadline: nowMs + 400000,
        pending: [
            { e: { key, title: 'One' }, claimed: false },
            { e: { key, title: 'Two' }, claimed: false },
        ],
    };
    m._watchWindow(win);
    assert.strictEqual(typeof callbacks['notify::title'], 'function');
    callbacks['notify::title']();
    assert.strictEqual(m._restore.pending.some(p => p.claimed), false);
    win.get_title = () => 'Two';
    callbacks['notify::title']();
    assert.strictEqual(m._restore.pending[0].claimed, false);
    assert.strictEqual(m._restore.pending[1].claimed, true);
});

test('only multi-window launches extend the restore deadline', () => {
    const m = manager();
    const start = nowMs;
    m._restore = {
        pending: [
            { e: { key: 'app:single' }, claimed: false },
            { e: { key: 'app:multi' }, claimed: false },
            { e: { key: 'app:multi' }, claimed: false },
        ],
        deadline: start + 1000,
        maxDeadline: start + 600000,
        launchCount: {},
        lastKeySpawn: {},
    };
    m._noteLaunch('app:single', start);
    assert.strictEqual(m._restore.deadline, start + 1000);
    m._noteLaunch('app:multi', start);
    assert.strictEqual(m._restore.launchCount['app:multi'], 1);
    assert.strictEqual(m._restore.lastKeySpawn['app:multi'], start);
    assert.strictEqual(m._restore.deadline, start + 300000);
});
