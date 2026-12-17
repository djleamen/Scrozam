/**
 * File-backed express-session store for Scrozam.
 *
 * express-session's default MemoryStore never removes expired sessions (it
 * leaks memory) and loses every session on restart. This store keeps sessions
 * in memory for fast reads, but:
 *   - drops expired sessions on read and on a periodic sweep,
 *   - caps the number of sessions, evicting anonymous sessions before
 *     signed-in ones and, within each group, the ones closest to expiry,
 *   - persists to sessions.json (atomic write, owner-only permissions) so a
 *     restart or redeploy doesn't sign everyone out.
 *
 * Writes are coalesced: a burst of changes (express-session touches the
 * session on every request) is written at most once per `saveDelayMs`.
 * Pending changes are flushed on process exit and, once
 * handleShutdownSignals() is called, on SIGTERM/SIGINT. Removing a signed-in
 * session (logout) is written immediately, so a crash can't bring a revoked
 * session back. A hard kill can lose up to `saveDelayMs` of other changes,
 * which for sessions only means a re-login.
 *
 * Like users.json, this is a single-file store for a single backend process.
 * Running several instances needs a shared store (e.g. connect-redis) instead.
 *
 * Written by DJ Leamen 2024-2026
 */

const fs = require('node:fs');
const path = require('node:path');
const { Store } = require('express-session');

const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000;
const TOUCH_PERSIST_THRESHOLD_MS = 60 * 60 * 1000;
const MAX_RETRY_DELAY_MS = 60 * 1000;

class FileSessionStore extends Store {
    /**
     * @param {object} [options]
     * @param {string} [options.filePath] - Where to persist sessions
     * @param {number} [options.ttlMs] - Lifetime for sessions without a cookie expiry
     * @param {number} [options.maxSessions] - Upper bound on stored sessions
     * @param {number} [options.saveDelayMs] - How long to coalesce writes
     * @param {number} [options.pruneIntervalMs] - How often to sweep expired sessions
     * @param {(sess: object) => boolean} [options.isAuthenticated] - Whether a
     *   session belongs to a signed-in user; such sessions are evicted last
     *   and their removal is persisted immediately
     */
    constructor({
        filePath = path.join(__dirname, 'sessions.json'),
        ttlMs = DEFAULT_TTL_MS,
        maxSessions = 10_000,
        saveDelayMs = 1_000,
        pruneIntervalMs = 15 * 60 * 1000,
        isAuthenticated = (sess) => Boolean(sess?.userId),
    } = {}) {
        super();
        this.filePath = filePath;
        this.ttlMs = ttlMs;
        this.maxSessions = maxSessions;
        this.saveDelayMs = saveDelayMs;
        this.isAuthenticated = isAuthenticated;
        this.tmpPath = `${filePath}.${process.pid}.tmp`;

        // Map<sid, { sess: object, expires: number }>
        this.sessions = new Map();
        // The expiry last written to disk for each entry, so touch() can tell
        // how far the in-memory expiry has moved from what a restart loads.
        this.persistedExpiry = new WeakMap();
        this.saveTimer = null;
        this.dirty = false;
        this.failedSaves = 0;
        this.closed = false;

        this.load();

        this.pruneTimer = setInterval(() => this.prune(), pruneIntervalMs);
        this.pruneTimer.unref();

        this.flushOnExit = () => this.flush();
        process.on('exit', this.flushOnExit);
    }

    load() {
        try {
            if (!fs.existsSync(this.filePath)) return;
            const stored = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
            const now = Date.now();
            for (const [sid, entry] of Object.entries(stored)) {
                if (entry && typeof entry.expires === 'number' && entry.expires > now) {
                    this.sessions.set(sid, entry);
                    this.persistedExpiry.set(entry, entry.expires);
                }
            }
            console.log(`📂 Loaded ${this.sessions.size} session(s) from store.`);
        } catch (err) {
            console.warn('⚠️  Could not load sessions.json, starting fresh.', err.message);
            this.sessions.clear();
        }
    }

    expiryFor(sess) {
        const expires = sess?.cookie?.expires;
        const at = expires ? new Date(expires).getTime() : Number.NaN;
        return Number.isFinite(at) ? at : Date.now() + this.ttlMs;
    }

    scheduleSave(delayMs = this.saveDelayMs) {
        this.dirty = true;
        if (this.saveTimer || this.closed) return;
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            this.flush();
        }, delayMs);
        this.saveTimer.unref();
    }

    /**
     * Writes pending changes to disk now.
     * @returns {boolean} false if the write failed (a retry is scheduled)
     */
    flush() {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        if (!this.dirty) return true;

        // Same approach as userStore: write a temp file, then rename it into
        // place, so a crash mid-write never leaves a truncated store.
        try {
            const data = JSON.stringify(Object.fromEntries(this.sessions));
            fs.writeFileSync(this.tmpPath, data, { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(this.tmpPath, this.filePath);
        } catch (err) {
            console.error('❌ Failed to save sessions.json:', err.message);
            try {
                if (fs.existsSync(this.tmpPath)) fs.unlinkSync(this.tmpPath);
            } catch { /* best-effort cleanup */ }
            // The changes are still pending: retry, backing off while it fails.
            this.failedSaves += 1;
            this.scheduleSave(Math.min(this.saveDelayMs * 2 ** this.failedSaves, MAX_RETRY_DELAY_MS));
            return false;
        }

        this.dirty = false;
        this.failedSaves = 0;
        for (const entry of this.sessions.values()) this.persistedExpiry.set(entry, entry.expires);
        return true;
    }

    /** Removes expired sessions. */
    prune(now = Date.now()) {
        let removed = 0;
        for (const [sid, entry] of this.sessions) {
            if (entry.expires <= now) {
                this.sessions.delete(sid);
                removed += 1;
            }
        }
        if (removed) this.scheduleSave();
        return removed;
    }

    enforceLimit() {
        if (this.sessions.size <= this.maxSessions) return;
        this.prune();
        const excess = this.sessions.size - this.maxSessions;
        if (excess <= 0) return;
        // Evict anonymous sessions (e.g. ones that only hold a CSRF token)
        // first, so a flood of cookie-less requests can't push signed-in users
        // out. Within each group, drop the sessions closest to expiry.
        const anonymous = [];
        const signedIn = [];
        for (const item of this.sessions) {
            (this.isAuthenticated(item[1].sess) ? signedIn : anonymous).push(item);
        }
        const byExpiry = (a, b) => a[1].expires - b[1].expires;
        const evictionOrder = [...anonymous.sort(byExpiry), ...signedIn.sort(byExpiry)];
        for (const [sid] of evictionOrder.slice(0, excess)) this.sessions.delete(sid);
    }

    /** Stops the sweep timer and writes pending changes (for tests and shutdown). */
    close() {
        this.closed = true;
        clearInterval(this.pruneTimer);
        process.removeListener('exit', this.flushOnExit);
        this.flush();
    }

    /**
     * Flushes pending changes when the process is stopped with SIGTERM or
     * SIGINT (a redeploy, Ctrl+C). Node doesn't emit 'exit' for those, so the
     * exit hook alone would lose the last batch. After flushing, the signal is
     * raised again so the process still stops the way it would have.
     */
    handleShutdownSignals(signals = ['SIGTERM', 'SIGINT']) {
        for (const signal of signals) {
            process.once(signal, () => {
                this.close();
                process.kill(process.pid, signal);
            });
        }
    }

    // ── express-session Store API ──────────────────────────────────────────────

    get(sid, callback) {
        const entry = this.sessions.get(sid);
        if (!entry) return callback(null, null);
        if (entry.expires <= Date.now()) {
            this.sessions.delete(sid);
            this.scheduleSave();
            return callback(null, null);
        }
        // Hand out a copy so request-time mutations only land via set().
        return callback(null, structuredClone(entry.sess));
    }

    set(sid, sess, callback) {
        try {
            // Round-trip through JSON so what we keep matches what we persist
            // (e.g. the cookie's Date becomes an ISO string, as on reload).
            this.sessions.set(sid, {
                sess: JSON.parse(JSON.stringify(sess)),
                expires: this.expiryFor(sess),
            });
            this.enforceLimit();
            this.scheduleSave();
            callback?.(null);
        } catch (err) {
            callback?.(err);
        }
    }

    touch(sid, sess, callback) {
        const entry = this.sessions.get(sid);
        if (entry) {
            entry.expires = this.expiryFor(sess);
            if (sess?.cookie) entry.sess.cookie = JSON.parse(JSON.stringify(sess.cookie));
            // express-session touches on every request (the frontend polls),
            // and each touch nudges the expiry forward. Schedule a write once
            // the expiry is an hour ahead of what's on disk; smaller changes
            // are written with the next save or at shutdown.
            const onDisk = this.persistedExpiry.get(entry) ?? -Infinity;
            if (entry.expires - onDisk >= TOUCH_PERSIST_THRESHOLD_MS) this.scheduleSave();
            else this.dirty = true;
        }
        callback?.(null);
    }

    destroy(sid, callback) {
        const entry = this.sessions.get(sid);
        if (!entry) return callback?.(null);
        this.sessions.delete(sid);
        if (!this.isAuthenticated(entry.sess)) {
            this.scheduleSave();
            return callback?.(null);
        }
        // A logout must not be undone by a crash before the next batched
        // save, so write it before reporting success.
        this.dirty = true;
        if (!this.flush()) return callback?.(new Error('Could not persist session removal'));
        return callback?.(null);
    }

    length(callback) {
        this.prune();
        callback(null, this.sessions.size);
    }

    clear(callback) {
        this.sessions.clear();
        this.dirty = true;
        if (!this.flush()) return callback?.(new Error('Could not persist session removal'));
        return callback?.(null);
    }

    all(callback) {
        this.prune();
        const result = {};
        for (const [sid, entry] of this.sessions) result[sid] = structuredClone(entry.sess);
        callback(null, result);
    }
}

module.exports = { FileSessionStore };
