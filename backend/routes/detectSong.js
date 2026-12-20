/**
 * Route to detect songs using ACRCloud API.
 * 
 * Written by DJ Leamen 2024-2026
 */

const axios = require('axios');
const express = require('express');
const router = express.Router();
const multer = require('multer');
const FormData = require('form-data');
const crypto = require('node:crypto');  // For HMAC signature generation
require('dotenv').config();
const { setDetectedSong } = require('../songStore');
const { logSafe } = require('../logSafe');

const ACRCloud_API_URL = process.env.ACR_URL;
const ACCESS_KEY = process.env.ACR_ACCESS_KEY;
const ACCESS_SECRET = process.env.ACR_SHARED;

const upload = multer({
  limits: {
    fileSize: 2 * 1024 * 1024,
  },
});

const ALLOWED_AUDIO_TYPES = new Set([
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
]);

router.post('/', upload.single('sample'), async (req, res) => {
  /**
   * POST /detectSong
   * Request: multipart/form-data with audio sample file under 'sample' field
   * Response: { title: string, artist: string } or error message
   */
  if (!req.file?.buffer) {
    return res.status(400).send('No audio data provided');
  }

  if (!ALLOWED_AUDIO_TYPES.has(req.file.mimetype)) {
    return res.status(400).send('Unsupported audio format');
  }

  if (!ACRCloud_API_URL || !ACCESS_KEY || !ACCESS_SECRET) {
    return res.status(500).send('Song detection service is not configured');
  }

  // 1. Calculate audio sample size
  const sampleBytes = req.file.buffer.length;

  // 2. Generate the HMAC-SHA1 signature
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const stringToSign = `POST\n/v1/identify\n${ACCESS_KEY}\naudio\n1\n${timestamp}`;
  const signature = crypto.createHmac('sha1', ACCESS_SECRET).update(stringToSign).digest('base64');

  // 3. Prepare form data
  const formData = new FormData();
  formData.append('access_key', ACCESS_KEY);
  formData.append('sample_bytes', sampleBytes.toString());  // Include sample size
  formData.append('timestamp', timestamp);
  formData.append('signature', signature);
  formData.append('data_type', 'audio');
  formData.append('signature_version', '1');
  formData.append('sample', req.file.buffer, {
    filename: 'audio.wav',
    contentType: 'audio/wav',
  });

  // 4. Send the audio sample to ACRCloud API
  try {
    const headers = formData.getHeaders();
    const response = await axios.post(ACRCloud_API_URL, formData, {
      headers,
      timeout: 10000,
    });

    // A malformed 200 without a status object would throw here; treat a missing
    // status code as an unexpected upstream response rather than a generic 500.
    const statusCode = response.data?.status?.code;
    if (statusCode === undefined) {
      console.error('Unexpected response from detection service:', logSafe(JSON.stringify(response.data)));
      return res.status(502).send('Unexpected response from detection service');
    }

    if (statusCode === 0) {
      // Guard the whole chain: a success status can still come back without
      // a metadata.music array, which previously threw and surfaced as a 500.
      const musicData = response.data.metadata?.music?.[0];
      if (!musicData?.title || !musicData?.artists?.[0]?.name) {
        return res.status(502).send('Song metadata incomplete from detection service');
      }
    
      // Extract title and artist correctly
      const title = musicData.title;
      const artist = musicData.artists[0].name;
    
      // Log what’s being sent back to the frontend
      console.log(`Detected Song -> Title: ${logSafe(title)}, Artist: ${logSafe(artist)}`);
    
      // Store in songStore, keyed by user so concurrent users don't collide
      setDetectedSong(req.session.userId, { title, artist });
      console.log(`Stored detected song: ${logSafe(title)} by ${logSafe(artist)}`);
      res.json({ title, artist });
    } else if (statusCode === 1001) {
      // 204 No Content must not carry a body; the frontend keys off the status.
      console.warn('No result detected.');
      res.status(204).end();
    } else {
      console.error('Song detection failed:', logSafe(statusCode));
      res.status(500).send('Song detection failed');
    }
  } catch (error) {
    console.error('Error detecting song:', error.response?.status || error.message);
    res.status(500).send('Error detecting song');
  }
});

module.exports = router;
