/**
 * Authentication routes for Scrozam.
 * Handles Google SSO verification and Last.fm OAuth connection.
 * 
 * Written by DJ Leamen 2024-2026
 */

const express = require('express');
const axios = require('axios');
const crypto = require('node:crypto');
const router = express.Router();
const { upsertUser, getUser, setLastFmSessionKey, setPreferences, safeUser } = require('../userStore');
const { tokensMatch } = require('../csrf');
require('dotenv').config();

const LAST_API_KEY = process.env.LAST_API_KEY;
const LAST_SHARED_SECRET = process.env.LAST_SHARED_SECRET?.trim();
const FRONTEND_URL = process.env.FRONTEND_URL || 'http://localhost:3001';
const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:3000';
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

// Warn once at startup (not per request) when audience verification is disabled.
if (!GOOGLE_CLIENT_ID) {
    console.warn('⚠️  GOOGLE_CLIENT_ID is not set — Google ID token audience verification is disabled. Set it to harden Google SSO.');
}

// ─── Google SSO ───────────────────────────────────────────────────────────────

/**
 * POST /auth/google
 * Verifies a Google ID token credential from @react-oauth/google.
 * Creates a server session for the user.
 */
router.post('/google', async (req, res) => {
    const { credential } = req.body;

    if (!credential) {
        return res.status(400).json({ error: 'Missing Google credential' });
    }

    // Guard against non-string or oversized payloads before hitting Google.
    // Valid Google ID tokens are compact JWTs (three dot-separated segments,
    // well under 4KB); anything else is rejected without a network round-trip.
    if (typeof credential !== 'string' || Buffer.byteLength(credential, 'utf8') > 4096) {
        return res.status(400).json({ error: 'Invalid Google credential' });
    }

    try {
        // Verify the Google ID token via Google's tokeninfo endpoint
        const googleRes = await axios.get('https://oauth2.googleapis.com/tokeninfo', {
            params: { id_token: credential },
            timeout: 10000,
        });

        const { aud, sub, email, name, picture } = googleRes.data;

        if (!sub) {
            return res.status(401).json({ error: 'Invalid Google token' });
        }

        // Google's tokeninfo endpoint validates the token's signature and expiry,
        // but not that it was issued for *this* app. Reject any token whose `aud`
        // does not match our own client ID (audience confusion / token substitution).
        // When GOOGLE_CLIENT_ID is unset, verification is skipped — see the startup
        // warning above.
        if (GOOGLE_CLIENT_ID && aud !== GOOGLE_CLIENT_ID) {
            console.warn('⚠️  Rejected Google sign-in: token audience did not match GOOGLE_CLIENT_ID.');
            return res.status(401).json({ error: 'Invalid Google token' });
        }

        const user = upsertUser(sub, { email, name, picture });

        // Issue a fresh session ID on sign-in so a session ID planted before
        // login (session fixation) can't be used to ride the authenticated
        // session. This also drops the pre-login CSRF token; the frontend
        // fetches a new one on its next mutating request.
        req.session.regenerate((err) => {
            if (err) {
                console.error('Session regenerate failed:', err.message);
                return res.status(500).json({ error: 'Could not start session' });
            }
            req.session.userId = sub;
            console.log(`✅ Google sign-in successful for user ${sub}`);
            res.json({ user: safeUser(user) });
        });

    } catch (error) {
        console.error('Google auth error:', error.response?.status || error.message);
        res.status(401).json({ error: 'Google authentication failed' });
    }
});

// ─── Session helpers ──────────────────────────────────────────────────────────

/**
 * GET /auth/me
 * Returns the currently authenticated user, or 401 if not signed in.
 */
router.get('/me', (req, res) => {
    if (!req.session.userId) {
        return res.status(401).json({ error: 'Not authenticated' });
    }

    const user = getUser(req.session.userId);
    if (!user) {
        req.session.destroy(() => {});
        return res.status(401).json({ error: 'User not found' });
    }

    res.json({ user: safeUser(user) });
});

/**
 * POST /auth/logout
 * Destroys the current session.
 */
router.post('/logout', (req, res) => {
    req.session.destroy((err) => {
        // The session is already gone from memory, and the store retries the
        // write, so the user is still signed out; just record the failure.
        if (err) console.error('Logout could not be persisted:', err.message);
        res.clearCookie('connect.sid', {
            httpOnly: true,
            secure: IS_PRODUCTION,
            sameSite: 'lax',
            path: '/',
        });
        res.json({ message: 'Logged out' });
    });
});

// ─── Last.fm OAuth ────────────────────────────────────────────────────────────

/**
 * GET /auth/lastfm
 * Redirects the authenticated user to Last.fm to grant permissions.
 * Must be signed in with Google first.
 */
router.get('/lastfm', (req, res) => {
    if (!req.session.userId) {
        return res.redirect(`${FRONTEND_URL}/?error=not_authenticated`);
    }

    // Last.fm has no OAuth `state`, so carry our own one-time nonce through
    // the callback URL. Without it, anyone could send a signed-in user to
    // /auth/lastfm/callback?token=<attacker's token> and silently link the
    // attacker's Last.fm account (login CSRF).
    const state = crypto.randomBytes(16).toString('hex');
    req.session.lastfmState = state;
    const callbackUrl = `${BACKEND_URL}/auth/lastfm/callback?state=${state}`;
    const authUrl = `https://www.last.fm/api/auth/?api_key=${LAST_API_KEY}&cb=${encodeURIComponent(callbackUrl)}`;
    res.redirect(authUrl);
});

/**
 * GET /auth/lastfm/callback
 * Receives the Last.fm token, exchanges it for a session key,
 * and stores it on the user's account.
 */
router.get('/lastfm/callback', async (req, res) => {
    const { token, state } = req.query;

    if (!token || typeof token !== 'string') {
        return res.redirect(`${FRONTEND_URL}/?error=lastfm_missing_token`);
    }

    if (!req.session.userId) {
        return res.redirect(`${FRONTEND_URL}/?error=not_authenticated`);
    }

    const expectedState = req.session.lastfmState;
    if (!expectedState || !tokensMatch(expectedState, state)) {
        console.warn('⚠️  Rejected Last.fm callback: state mismatch.');
        return res.redirect(`${FRONTEND_URL}/?error=lastfm_auth_failed`);
    }
    delete req.session.lastfmState; // one-time use, consumed only on a valid match


    const params = {
        api_key: LAST_API_KEY,
        method: 'auth.getSession',
        token,
    };

    const stringToSign =
        Object.keys(params)
            .sort((a, b) => a.localeCompare(b))
            .map((key) => `${key}${params[key]}`)
            .join('') + LAST_SHARED_SECRET;

    const api_sig = crypto.createHash('md5').update(stringToSign).digest('hex');

    try {
        const response = await axios.get('https://ws.audioscrobbler.com/2.0/', {
            params: { ...params, api_sig, format: 'json' },
            family: 4,
            timeout: 10000,
        });

        const sessionKey = response.data?.session?.key;
        if (!sessionKey) {
            console.error('Last.fm session exchange failed');
            return res.redirect(`${FRONTEND_URL}/?error=lastfm_auth_failed`);
        }

        setLastFmSessionKey(req.session.userId, sessionKey);
        console.log(`🎶 Last.fm connected for user ${req.session.userId}`);

        res.redirect(`${FRONTEND_URL}/?lastfm=connected`);

    } catch (error) {
        console.error('Last.fm callback error:', error.response?.status || error.message);
        res.redirect(`${FRONTEND_URL}/?error=lastfm_auth_failed`);
    }
});

// ─── Personalization ──────────────────────────────────────────────────────────
const VALID_THEMES = ['midnight', 'crimson', 'ocean', 'forest', 'sunset', 'aurora'];
const VALID_FONTS  = ['segoe', 'inter', 'mono', 'georgia', 'playfair'];

/**
 * PATCH /auth/preferences
 * Saves theme and/or font preference for the current user.
 */
router.patch('/preferences', (req, res) => {
    if (!req.session.userId) {
        return res.status(401).json({ error: 'Not authenticated' });
    }

    const { theme, font } = req.body;
    const updates = {};

    if (theme !== undefined) {
        if (!VALID_THEMES.includes(theme)) {
            return res.status(400).json({ error: `Invalid theme. Must be one of: ${VALID_THEMES.join(', ')}` });
        }
        updates.theme = theme;
    }

    if (font !== undefined) {
        if (!VALID_FONTS.includes(font)) {
            return res.status(400).json({ error: `Invalid font. Must be one of: ${VALID_FONTS.join(', ')}` });
        }
        updates.font = font;
    }

    setPreferences(req.session.userId, updates);
    const user = getUser(req.session.userId);
    console.log(`🎨 Preferences updated for user ${req.session.userId}`);
    res.json({ user: safeUser(user) });
});

module.exports = router;
