const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');

const wsctl = path.join(__dirname, '..', 'wsctl');
const tempRoot = fs.existsSync('/tmp/opencode') ? '/tmp/opencode' : os.tmpdir();

function fixture(t) {
    const root = fs.mkdtempSync(path.join(tempRoot, 'wsctl-test-'));
    const home = path.join(root, 'home');
    const config = path.join(home, '.config', 'workspace-restore');
    const layouts = path.join(config, 'layouts');
    const session = path.join(config, 'session.json');
    fs.mkdirSync(layouts, { recursive: true });
    fs.writeFileSync(session, JSON.stringify({
        saved: '2026-12-21T00:00:00.000Z', entries: [],
    }));

    t.after(() => {
        // Remove only known files and empty directories, never a recursive tree.
        const knownFiles = [
            path.join(root, 'work.json'),
            path.join(root, 'explicit.json'),
            session,
            path.join(config, 'trigger-save'),
            path.join(config, 'trigger-restore'),
            path.join(config, 'trigger-clear'),
            path.join(config, 'session-preserve'),
            path.join(config, 'save-ack'),
            path.join(config, 'save-ack.tmp'),
            path.join(layouts, 'work.json'),
            path.join(layouts, 'unconfirmed.json'),
            path.join(layouts, 'deferred.json'),
        ];
        for (const file of knownFiles) {
            if (fs.existsSync(file))
                fs.unlinkSync(file);
        }
        for (const dir of [layouts, config, path.dirname(config), home, root]) {
            try {
                fs.rmdirSync(dir);
            } catch (e) { /* leave unexpected files for inspection */ }
        }
    });

    return { root, home, config, layouts, session };
}

function mockSave(f, status = 'ok') {
    // Stand in for the extension's monitor. Only an ok response publishes a
    // replacement session; deferred and failed responses leave it untouched.
    return spawn('bash', ['-c', `
        while [ ! -f "$1/trigger-save" ]; do sleep 0.05; done
        token=$(cat "$1/trigger-save")
        if [ "$3" = ok ]; then
            printf '%s' '{"saved":"2026-12-21T00:00:01.000Z","entries":[]}' > "$2.tmp"
            mv -f "$2.tmp" "$2"
        fi
        printf '{"token":"%s","status":"%s"}' "$token" "$3" > "$1/save-ack.tmp"
        mv -f "$1/save-ack.tmp" "$1/save-ack"
        rm -f "$1/trigger-save"
    `, 'mock-save', f.config, f.session, status], { stdio: 'ignore' });
}

function mockSaveWithoutSession(f) {
    return spawn('bash', ['-c', `
        while [ ! -f "$1/trigger-save" ]; do sleep 0.05; done
        token=$(cat "$1/trigger-save")
        printf '{"token":"%s","status":"ok"}' "$token" > "$1/save-ack.tmp"
        mv -f "$1/save-ack.tmp" "$1/save-ack"
        rm -f "$1/trigger-save"
    `, 'mock-save', f.config], { stdio: 'ignore' });
}

function runRaw(f, args, extraEnv = {}, mockStatus = 'ok') {
    const mock = args[0] === 'save' && mockStatus ? mockSave(f, mockStatus) : null;
    const result = spawnSync('bash', [wsctl, ...args], {
        cwd: f.root,
        env: { ...process.env, HOME: f.home, ...extraEnv },
        encoding: 'utf8',
    });
    if (mock)
        mock.kill();
    return result;
}

function run(f, args, extraEnv = {}) {
    const result = runRaw(f, args, extraEnv, 'ok');
    assert.strictEqual(result.status, 0, result.stderr || result.stdout);
    return result;
}

test('wsctl stores .json names as layouts and publishes a complete trigger', t => {
    const f = fixture(t);
    run(f, ['save', 'work.json']);
    const layout = path.join(f.layouts, 'work.json');
    assert.strictEqual(fs.existsSync(layout), true);
    assert.strictEqual(fs.existsSync(path.join(f.root, 'work.json')), false);

    run(f, ['restore', 'work.json']);
    assert.strictEqual(
        fs.readFileSync(path.join(f.config, 'trigger-restore'), 'utf8'), layout);
});

test('wsctl does not copy a layout when save is not confirmed', t => {
    const f = fixture(t);
    const result = runRaw(f, ['save', 'unconfirmed'],
        { WSCTL_SAVE_TIMEOUT: '0' }, null);
    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr, /save not confirmed/);
    assert.strictEqual(fs.existsSync(path.join(f.layouts, 'unconfirmed.json')), false);
});

test('wsctl does not copy a layout for a deferred save', t => {
    const f = fixture(t);
    const result = runRaw(f, ['save', 'deferred'], {}, 'deferred');
    assert.strictEqual(result.status, 2, result.stderr || result.stdout);
    assert.match(result.stderr, /deferred/);
    assert.strictEqual(fs.existsSync(path.join(f.layouts, 'deferred.json')), false);
});

test('wsctl clear keeps named layouts', t => {
    const f = fixture(t);
    run(f, ['save', 'work.json']);
    const layout = path.join(f.layouts, 'work.json');
    assert.strictEqual(fs.existsSync(layout), true);
    fs.writeFileSync(path.join(f.config, 'session-preserve'), '1');
    run(f, ['clear'], { WSCTL_CLEAR_TIMEOUT: '0' });
    assert.strictEqual(fs.existsSync(f.session), false);
    assert.strictEqual(fs.existsSync(path.join(f.config, 'session-preserve')), false);
    assert.strictEqual(fs.existsSync(layout), true);
});

test('wsctl retains explicit paths containing a slash', t => {
    const f = fixture(t);
    run(f, ['save', './explicit.json']);
    const explicit = path.join(f.root, 'explicit.json');
    assert.strictEqual(fs.existsSync(explicit), true);
    assert.strictEqual(fs.existsSync(path.join(f.layouts, 'explicit.json')), false);

    run(f, ['restore', './explicit.json']);
    assert.strictEqual(
        fs.readFileSync(path.join(f.config, 'trigger-restore'), 'utf8'),
        fs.realpathSync(explicit));
});

test('wsctl fails with a clear error when the confirmed session file is missing', t => {
    const f = fixture(t);
    fs.unlinkSync(f.session);
    // Acknowledges the save without (re)creating the session file.
    const mock = mockSaveWithoutSession(f);
    const result = spawnSync('bash', [wsctl, 'save', 'missing'], {
        cwd: f.root,
        env: { ...process.env, HOME: f.home, WSCTL_SAVE_TIMEOUT: '5' },
        encoding: 'utf8',
    });
    mock.kill();
    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr, /session file missing/);
    assert.strictEqual(fs.existsSync(path.join(f.layouts, 'missing.json')), false);
});

test('wsctl plain save fails when the confirmed session file is missing', t => {
    const f = fixture(t);
    fs.unlinkSync(f.session);
    const mock = mockSaveWithoutSession(f);
    const result = spawnSync('bash', [wsctl, 'save'], {
        cwd: f.root,
        env: { ...process.env, HOME: f.home, WSCTL_SAVE_TIMEOUT: '5' },
        encoding: 'utf8',
    });
    mock.kill();
    assert.notStrictEqual(result.status, 0);
    assert.match(result.stderr, /session file missing/);
});

test('wsctl status tolerates corrupt entry fields', t => {
    const f = fixture(t);
    fs.writeFileSync(f.session, JSON.stringify({
        entries: [{ key: 'x' }, null, { key: 'y', ws: ['bad'] }],
    }));
    const result = run(f, ['status']);
    assert.match(result.stdout, /unknown time/);
    assert.match(result.stdout, /workspace \?:/);
    assert.strictEqual(result.stderr.includes('Traceback'), false);
});

test('wsctl usage lists all commands on unknown input', t => {
    const f = fixture(t);
    const result = runRaw(f, ['bogus'], {}, null);
    assert.strictEqual(result.status, 1);
    for (const cmd of ['save', 'restore', 'layouts', 'status', 'clear'])
        assert.match(result.stdout, new RegExp(`wsctl ${cmd} `));
});
