/**
 * Route to scrobble songs to Last.fm.
 * 
 * Written by DJ Leamen 2024-2026
 */

const express = require('express');
const router = express.Router();
const axios = require('axios');
const crypto = require('node:crypto');
require('dotenv').config();
const { logSafe } = require('../logSafe');

const API_KEY = process.env.LAST_API_KEY;
const SHARED_SECRET = process.env.LAST_SHARED_SECRET?.trim();

const { getUser } = require('../userStore');

function generateSignature(params) {
    /**
     * Generates the Last.fm API signature.
     * 
     * @param {Object} params - The parameters to include in the signature
     * @returns {string} - The generated MD5 signature
     */
    // Remove 'format' before generating the signature
    const paramsForSignature = { ...params };
    delete paramsForSignature['format']; 

    const keys = Object.keys(paramsForSignature).sort((a, b) => a.localeCompare(b));  // Sort keys by ASCII order

    let stringToSign = '';
    keys.forEach((key) => {
        stringToSign += key + paramsForSignature[key];  // Concatenate key-value pairs
    });

    stringToSign += SHARED_SECRET;

    return crypto.createHash('md5').update(stringToSign, 'utf8').digest('hex');
}

router.post('/', async (req, res) => {
    /**
     * POST /scrobbleSong
     * Request body: { artist: string, title: string, album: string, chosenByUser: string }
     * Response: { message: string, scrobbles: object } or error message
     */
    const { artist, title, chosenByUser = '1' } = req.body;

    if (!artist || !title) {
        return res.status(400).send('Artist and title are required');
    }

    if (typeof artist !== 'string' || typeof title !== 'string' ||
        artist.length > 512 || title.length > 512) {
        return res.status(400).send('Artist and title must be strings of at most 512 characters');
    }

    if (typeof chosenByUser !== 'string' || !['0', '1'].includes(chosenByUser)) {
        return res.status(400).send('chosenByUser must be "0" or "1"');
    }

    if (!API_KEY || !SHARED_SECRET) {
        return res.status(500).send('Last.fm API credentials are not configured');
    }

    // Get session key from authenticated user's account
    const user = getUser(req.session.userId);
    const SESSION_KEY = user?.lastfmSessionKey;
    if (!SESSION_KEY) {
        return res.status(403).send('Last.fm account not connected');
    }

    const timestamp = Math.floor(Date.now() / 1000);

    // Scrobble parameters (WITHOUT format=json in the signature)
    const params = {
        'method': 'track.scrobble',
        'api_key': API_KEY,
        'sk': SESSION_KEY,
        'artist': artist,
        'track': title,
        'timestamp': timestamp.toString(),
        'chosenByUser': chosenByUser,
    };

    // Generate API signature (without format=json)
    params['api_sig'] = generateSignature(params);

    // Add 'format=json' ONLY to the request, NOT in the signature
    params['format'] = 'json';

    try {
        const response = await axios.post('https://ws.audioscrobbler.com/2.0/', 
            new URLSearchParams(params).toString(), {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            timeout: 10000,  // Set 10-second timeout
            family: 4,  // Force IPv4 in case of IPv6 issues
        });

        if (response.data?.scrobbles) {
            console.log(`🎵 Scrobbled successfully -> ${logSafe(artist)} - ${logSafe(title)} @ ${new Date(timestamp * 1000).toLocaleString()}`);
            res.json({ message: 'Song scrobbled successfully!', scrobbles: response.data.scrobbles });
        } else {
            console.error('❌ Failed to scrobble song');
            res.status(500).send('Failed to scrobble song');
        }
    } catch (error) {
        console.error('Error scrobbling song:', error.response?.status || error.message);
        res.status(500).send('Error scrobbling song');
    }
});

module.exports = router;
