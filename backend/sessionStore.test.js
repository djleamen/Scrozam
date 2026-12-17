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
const express = require('express');
const session = require('express-session');
const { FileSessionStore } = require('./sessionStore');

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

test('small touches stay in memory; large ones are persisted', async (t) => {
    const store = new FileSessionStore({ filePath: tempFile() });
    t.after(() => store.close());
    const s = promisify(store);

    await s.set('a', sessionExpiringIn(60_000));
    store.flush();

    await s.touch('a', sessionExpiringIn(120_000));
    assert.equal(store.dirty, false);
    assert.ok(store.sessions.get('a').expires > Date.now() + 100_000);

    await s.touch('a', sessionExpiringIn(2 * 60 * 60 * 1000));
    assert.equal(store.dirty, true);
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
        app.use(session({
            secret: 'test-secret',
            store,
            resave: false,
            saveUninitialized: false,
            cookie: { maxAge: 60_000 },
        }));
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

    let app = await startApp();
    const login = await fetch(`${app.base}/login`, { method: 'POST' });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    await app.stop();

    app = await startApp();
    try {
        const me = await fetch(`${app.base}/me`, { headers: { cookie } });
        assert.deepEqual(await me.json(), { userId: 'user-1' });

        await fetch(`${app.base}/logout`, { method: 'POST', headers: { cookie } });
        const after = await fetch(`${app.base}/me`, { headers: { cookie } });
        assert.deepEqual(await after.json(), { userId: null });
    } finally {
        await app.stop();
    }
});
