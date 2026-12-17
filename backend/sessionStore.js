/**
 * File-backed express-session store for Scrozam.
 *
 * express-session's default MemoryStore never removes expired sessions (it
 * leaks memory) and loses every session on restart. This store keeps sessions
 * in memory for fast reads, but:
 *   - drops expired sessions on read and on a periodic sweep,
 *   - caps the number of sessions, evicting the ones closest to expiry,
 *   - persists to sessions.json (atomic write, owner-only permissions) so a
 *     restart or redeploy doesn't sign everyone out.
 *
 * Writes are coalesced: a burst of changes (express-session touches the
 * session on every request) is written at most once per `saveDelayMs`, and
 * pending changes are flushed on process exit. A hard kill can lose up to
 * that window of changes, which for sessions only means a re-login.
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

class FileSessionStore extends Store {
    /**
     * @param {object} [options]
     * @param {string} [options.filePath] - Where to persist sessions
     * @param {number} [options.ttlMs] - Lifetime for sessions without a cookie expiry
     * @param {number} [options.maxSessions] - Upper bound on stored sessions
     * @param {number} [options.saveDelayMs] - How long to coalesce writes
     * @param {number} [options.pruneIntervalMs] - How often to sweep expired sessions
     */
    constructor({
        filePath = path.join(__dirname, 'sessions.json'),
        ttlMs = DEFAULT_TTL_MS,
        maxSessions = 10_000,
        saveDelayMs = 1_000,
        pruneIntervalMs = 15 * 60 * 1000,
    } = {}) {
        super();
        this.filePath = filePath;
        this.ttlMs = ttlMs;
        this.maxSessions = maxSessions;
        this.saveDelayMs = saveDelayMs;

        // Map<sid, { sess: object, expires: number }>
        this.sessions = new Map();
        this.saveTimer = null;
        this.dirty = false;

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

    scheduleSave() {
        this.dirty = true;
        if (this.saveTimer) return;
        this.saveTimer = setTimeout(() => {
            this.saveTimer = null;
            this.flush();
        }, this.saveDelayMs);
        this.saveTimer.unref();
    }

    /** Writes pending changes to disk now. */
    flush() {
        if (this.saveTimer) {
            clearTimeout(this.saveTimer);
            this.saveTimer = null;
        }
        if (!this.dirty) return;
        this.dirty = false;

        // Same approach as userStore: write a temp file, then rename it into
        // place, so a crash mid-write never leaves a truncated store.
        const tmpPath = `${this.filePath}.${process.pid}.tmp`;
        try {
            const data = JSON.stringify(Object.fromEntries(this.sessions));
            fs.writeFileSync(tmpPath, data, { encoding: 'utf8', mode: 0o600 });
            fs.renameSync(tmpPath, this.filePath);
        } catch (err) {
            console.error('❌ Failed to save sessions.json:', err.message);
            try {
                if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
            } catch { /* best-effort cleanup */ }
        }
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
        const soonest = [...this.sessions].sort((a, b) => a[1].expires - b[1].expires);
        for (const [sid] of soonest.slice(0, excess)) this.sessions.delete(sid);
    }

    /** Stops the sweep timer and writes pending changes (for tests and shutdown). */
    close() {
        clearInterval(this.pruneTimer);
        process.removeListener('exit', this.flushOnExit);
        this.flush();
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
            const expires = this.expiryFor(sess);
            // express-session touches on every request (the frontend polls),
            // and each touch nudges the expiry forward. Keep that in memory,
            // but only write to disk once it has moved by a meaningful amount;
            // the next real save persists it anyway.
            const persist = expires - entry.expires >= TOUCH_PERSIST_THRESHOLD_MS;
            entry.expires = expires;
            if (sess?.cookie) entry.sess.cookie = JSON.parse(JSON.stringify(sess.cookie));
            if (persist) this.scheduleSave();
        }
        callback?.(null);
    }

    destroy(sid, callback) {
        if (this.sessions.delete(sid)) this.scheduleSave();
        callback?.(null);
    }

    length(callback) {
        this.prune();
        callback(null, this.sessions.size);
    }

    clear(callback) {
        this.sessions.clear();
        this.scheduleSave();
        callback?.(null);
    }

    all(callback) {
        this.prune();
        const result = {};
        for (const [sid, entry] of this.sessions) result[sid] = structuredClone(entry.sess);
        callback(null, result);
    }
}

module.exports = { FileSessionStore };
