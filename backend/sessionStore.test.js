/**
 * Tests for the file-backed express-session store.
 *
 * Each test uses its own temp directory, so nothing touches the real
 * sessions.json. The last test runs the store under express-session to check
 * that a signed-in session survives a "restart" (a new store on the same file).
 *
 * Written by DJ Leamen 2024-2026
 */

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const express = require('express');
const session = require('express-session');
const { FileSessionStore } = require('./sessionStore');
const { csrfProtection } = require('./csrf');

const originalLog = console.log;
const originalWarn = console.warn;
console.log = () => {};
console.warn = () => {};
test.after(() => {
    console.log = originalLog;
    console.warn = originalWarn;
});

const tempFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'scrozam-sessions-')), 'sessions.json');

const promisify = (store) => ({
    get: (sid) => new Promise((resolve, reject) => store.get(sid, (e, s) => (e ? reject(e) : resolve(s)))),
    set: (sid, sess) => new Promise((resolve, reject) => store.set(sid, sess, (e) => (e ? reject(e) : resolve()))),
    touch: (sid, sess) => new Promise((resolve) => store.touch(sid, sess, resolve)),
    destroy: (sid) => new Promise((resolve) => store.destroy(sid, resolve)),
    length: () => new Promise((resolve) => store.length((e, n) => resolve(n))),
});

const sessionExpiringIn = (ms, data = {}) => ({
    cookie: { expires: new Date(Date.now() + ms).toISOString(), httpOnly: true },
    ...data,
});

const readStoreFile = (filePath) => JSON.parse(fs.readFileSync(filePath, 'utf8'));

test('stores, returns copies of, and destroys sessions', async (t) => {
    const store = new FileSessionStore({ filePath: tempFile() });
    t.after(() => store.close());
    const s = promisify(store);

    await s.set('a', sessionExpiringIn(60_000, { userId: 'u1' }));
    const loaded = await s.get('a');
    assert.equal(loaded.userId, 'u1');

    loaded.userId = 'changed';
    assert.equal((await s.get('a')).userId, 'u1');

    await s.destroy('a');
    assert.equal(await s.get('a'), null);
    assert.equal(await s.get('missing'), null);
});

test('expired sessions are not returned and are pruned', async (t) => {
    const store = new FileSessionStore({ filePath: tempFile() });
    t.after(() => store.close());
    const s = promisify(store);

    await s.set('old', sessionExpiringIn(-1_000, { userId: 'u1' }));
    await s.set('fresh', sessionExpiringIn(60_000, { userId: 'u2' }));
    assert.equal(await s.get('old'), null);

    await s.set('old2', sessionExpiringIn(-1_000));
    assert.equal(store.prune(), 1);
    assert.equal(await s.length(), 1);
});

test('sessions without a cookie expiry fall back to the TTL', async (t) => {
    const store = new FileSessionStore({ filePath: tempFile(), ttlMs: 5_000 });
    t.after(() => store.close());

    await promisify(store).set('a', { cookie: {}, userId: 'u1' });
    const { expires } = store.sessions.get('a');
    assert.ok(expires > Date.now() && expires <= Date.now() + 5_000);
});

test('caps the number of sessions, evicting those closest to expiry', async (t) => {
    const store = new FileSessionStore({ filePath: tempFile(), maxSessions: 2 });
    t.after(() => store.close());
    const s = promisify(store);

    await s.set('soon', sessionExpiringIn(10_000));
    await s.set('later', sessionExpiringIn(60_000));
    await s.set('latest', sessionExpiringIn(120_000));

    assert.equal(await s.length(), 2);
    assert.equal(await s.get('soon'), null);
    assert.ok(await s.get('later'));
    assert.ok(await s.get('latest'));
});

test('evicts anonymous sessions before signed-in ones', async (t) => {
    const store = new FileSessionStore({ filePath: tempFile(), maxSessions: 2 });
    t.after(() => store.close());
    const s = promisify(store);

    await s.set('user-soon', sessionExpiringIn(10_000, { userId: 'u1' }));
    await s.set('user-later', sessionExpiringIn(20_000, { userId: 'u2' }));
    // A flood of anonymous sessions (e.g. GET /csrf-token without a cookie)
    // only displaces other anonymous sessions.
    for (let i = 0; i < 5; i += 1) {
        await s.set(`anon-${i}`, sessionExpiringIn(60_000 + i, { csrfToken: 't' }));
    }

    assert.ok(await s.get('user-soon'));
    assert.ok(await s.get('user-later'));
    assert.equal(await s.length(), 2);
});

test('persists to disk with owner-only permissions and reloads', async () => {
    const filePath = tempFile();
    const first = new FileSessionStore({ filePath });
    await promisify(first).set('a', sessionExpiringIn(60_000, { userId: 'u1' }));
    await promisify(first).set('gone', sessionExpiringIn(-1));
    first.close();

    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['sessions.json']);

    const second = new FileSessionStore({ filePath });
    try {
        assert.equal((await promisify(second).get('a')).userId, 'u1');
        assert.equal(second.sessions.has('gone'), false);
    } finally {
        second.close();
    }
});

test('coalesces writes', async (t) => {
    const filePath = tempFile();
    const store = new FileSessionStore({ filePath, saveDelayMs: 50 });
    t.after(() => store.close());
    const s = promisify(store);

    await s.set('a', sessionExpiringIn(60_000));
    await s.set('b', sessionExpiringIn(60_000));
    assert.equal(fs.existsSync(filePath), false);

    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(filePath, 'utf8'))).sort(), ['a', 'b']);
});

test('small touches wait for the next save; large ones schedule one', async () => {
    const filePath = tempFile();
    const store = new FileSessionStore({ filePath });
    const s = promisify(store);

    await s.set('a', sessionExpiringIn(60_000));
    store.flush();

    await s.touch('a', sessionExpiringIn(120_000));
    assert.equal(store.saveTimer, null);
    assert.ok(store.sessions.get('a').expires > Date.now() + 100_000);

    await s.touch('a', sessionExpiringIn(2 * 60 * 60 * 1000));
    assert.notEqual(store.saveTimer, null);

    // Whatever wasn't written yet is written on close.
    await s.touch('a', sessionExpiringIn(2 * 60 * 60 * 1000 + 60_000));
    store.close();
    assert.equal(readStoreFile(filePath).a.expires, store.sessions.get('a').expires);
});

test('small touches that add up to the threshold schedule a save', async (t) => {
    const store = new FileSessionStore({ filePath: tempFile() });
    t.after(() => store.close());
    const s = promisify(store);
    const minute = 60_000;

    await s.set('a', sessionExpiringIn(minute));
    store.flush();
    for (let i = 2; i <= 60; i += 1) {
        await s.touch('a', sessionExpiringIn(i * minute));
        assert.equal(store.saveTimer, null, `touch ${i} scheduled a save too early`);
    }
    await s.touch('a', sessionExpiringIn(61 * minute + 1_000));
    assert.notEqual(store.saveTimer, null);
});

test('removing a signed-in session is written before destroy() returns', async (t) => {
    const filePath = tempFile();
    const store = new FileSessionStore({ filePath, saveDelayMs: 60_000 });
    t.after(() => store.close());
    const s = promisify(store);

    await s.set('user', sessionExpiringIn(60_000, { userId: 'u1' }));
    await s.set('anon', sessionExpiringIn(60_000, { csrfToken: 't' }));
    store.flush();

    await s.destroy('user');
    assert.deepEqual(Object.keys(readStoreFile(filePath)), ['anon']);

    // Anonymous removals keep using the batched save.
    await s.destroy('anon');
    assert.deepEqual(Object.keys(readStoreFile(filePath)), ['anon']);
    assert.notEqual(store.saveTimer, null);
});

test('a failed write stays pending and is retried', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrozam-sessions-'));
    const filePath = path.join(dir, 'missing-dir', 'sessions.json');
    const store = new FileSessionStore({ filePath, saveDelayMs: 60_000 });
    t.after(() => store.close());
    const s = promisify(store);
    const originalError = console.error;
    console.error = () => {};
    t.after(() => { console.error = originalError; });

    await s.set('user', sessionExpiringIn(60_000, { userId: 'u1' }));
    assert.equal(store.flush(), false);
    assert.equal(store.dirty, true);
    assert.notEqual(store.saveTimer, null);

    // destroy() reports that the logout couldn't be persisted.
    await s.set('other', sessionExpiringIn(60_000, { userId: 'u2' }));
    const err = await new Promise((resolve) => store.destroy('other', resolve));
    assert.match(err.message, /Could not persist/);

    fs.mkdirSync(path.dirname(filePath));
    assert.equal(store.flush(), true);
    assert.deepEqual(Object.keys(readStoreFile(filePath)), ['user']);
    assert.deepEqual(fs.readdirSync(path.dirname(filePath)), ['sessions.json']);
});

test('handleShutdownSignals() flushes on SIGTERM, then exits as usual', async () => {
    const filePath = tempFile();
    const script = `
        const { FileSessionStore } = require(${JSON.stringify(require.resolve('./sessionStore'))});
        const store = new FileSessionStore({ filePath: ${JSON.stringify(filePath)}, saveDelayMs: 60_000 });
        store.handleShutdownSignals();
        store.set('a', { cookie: { expires: new Date(Date.now() + 60_000).toISOString() }, userId: 'u1' }, () => {
            console.log('ready');
        });
        setInterval(() => {}, 1_000);
    `;
    const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve) => child.stdout.once('data', resolve));
    assert.equal(fs.existsSync(filePath), false);

    child.kill('SIGTERM');
    const [code, signal] = await new Promise((resolve) => child.once('exit', (...args) => resolve(args)));
    assert.equal(code, null);
    assert.equal(signal, 'SIGTERM');
    assert.deepEqual(Object.keys(readStoreFile(filePath)), ['a']);
});

test('starts empty when the file is corrupt', async (t) => {
    const filePath = tempFile();
    fs.writeFileSync(filePath, '{not json');
    const store = new FileSessionStore({ filePath });
    t.after(() => store.close());
    assert.equal(await promisify(store).length(), 0);
});

test('a signed-in session survives a restart under express-session', async () => {
    const filePath = tempFile();

    const startApp = async () => {
        const store = new FileSessionStore({ filePath });
        const app = express();
        // Same cookie settings and CSRF middleware as app.js in production.
        // The requests below say they came through an HTTPS proxy.
        app.set('trust proxy', 'loopback');
        app.use(session({
            secret: 'test-secret',
            store,
            resave: false,
            saveUninitialized: false,
            cookie: { httpOnly: true, secure: true, sameSite: 'lax', maxAge: 60_000 },
        }));
        app.use(csrfProtection);
        app.get('/csrf-token', (req, res) => res.json({ csrfToken: req.csrfToken() }));
        app.post('/login', (req, res) => {
            req.session.userId = 'user-1';
            res.json({ ok: true });
        });
        app.get('/me', (req, res) => res.json({ userId: req.session.userId ?? null }));
        app.post('/logout', (req, res) => req.session.destroy(() => res.json({ ok: true })));

        const server = await new Promise((resolve) => {
            const s = app.listen(0, () => resolve(s));
        });
        return {
            base: `http://127.0.0.1:${server.address().port}`,
            stop: () => new Promise((resolve) => server.close(() => { store.close(); resolve(); })),
        };
    };

    const https = { 'x-forwarded-proto': 'https' };

    let app = await startApp();
    const tokenRes = await fetch(`${app.base}/csrf-token`, { headers: https });
    const { csrfToken } = await tokenRes.json();
    const cookie = tokenRes.headers.get('set-cookie').split(';')[0];
    const login = await fetch(`${app.base}/login`, {
        method: 'POST',
        headers: { ...https, cookie, 'x-csrf-token': csrfToken },
    });
    assert.equal(login.status, 200);
    await app.stop();

    app = await startApp();
    try {
        const me = await fetch(`${app.base}/me`, { headers: { ...https, cookie } });
        assert.deepEqual(await me.json(), { userId: 'user-1' });

        const logout = await fetch(`${app.base}/logout`, {
            method: 'POST',
            headers: { ...https, cookie, 'x-csrf-token': csrfToken },
        });
        assert.equal(logout.status, 200);
        const after = await fetch(`${app.base}/me`, { headers: { ...https, cookie } });
        assert.deepEqual(await after.json(), { userId: null });
    } finally {
        await app.stop();
    }
});
