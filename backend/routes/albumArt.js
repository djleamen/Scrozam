/**
 * Route to fetch album art from Last.fm API based on artist and track title.
 * If album art is not found, it falls back to artist image.
 * 
 * Written by DJ Leamen 2024-2026
 */

const express = require('express');
const axios = require('axios');
const { logSafe } = require('../logSafe');
const router = express.Router();

const API_KEY = process.env.LAST_API_KEY;

const PROXY_ERROR_MESSAGE = 'Failed to fetch image';

// Last.fm serves this generic grey-star image when it has no real artwork
// (including for every artist image since it stopped serving them in 2019).
const LASTFM_PLACEHOLDER_IMAGE_ID = '2a96cbd8b46e442fc41c2b86b821562f';

// The image proxy only fetches from Last.fm's image CDNs, always over HTTPS.
// The full site host (www.last.fm) is intentionally excluded: album/artist
// image URLs always come from these CDNs, and allowing the whole site would
// turn the unauthenticated proxy into an open relay for any path on www.last.fm.
const LASTFM_IMAGE_ORIGINS = new Map([
  ['lastfm.freetls.fastly.net', 'https://lastfm.freetls.fastly.net'],
  ['lastfm-img.freetls.fastly.net', 'https://lastfm-img.freetls.fastly.net'],
  ['lastfm-img2.akamaized.net', 'https://lastfm-img2.akamaized.net'],
  ['userserve-ak.last.fm', 'https://userserve-ak.last.fm'],
]);

const IMAGE_SIZES_LARGEST_FIRST = ['mega', 'extralarge', 'large', 'medium', 'small'];

const extractLargestImage = (images) => {
  /**
   * Helper function to extract the largest image URL from Last.fm image array.
   * Last.fm image sizes (from smallest to largest):
   * small, medium, large, extralarge, mega
   * Empty URLs and Last.fm's placeholder image are ignored.
   * 
   * @param {Array} images - Array of image objects from Last.fm
   * @returns {string|null} - URL of the largest image or null if none found
   */
  if (!Array.isArray(images)) return null;

  const usable = images.filter(
    (img) => img?.['#text'] && !img['#text'].includes(LASTFM_PLACEHOLDER_IMAGE_ID)
  );
  if (usable.length === 0) return null;

  for (const size of IMAGE_SIZES_LARGEST_FIRST) {
    const match = usable.find((img) => img.size === size);
    if (match) return match['#text'];
  }
  return usable[usable.length - 1]['#text'];
};

const fetchAlbumInfo = async (artist, albumName) => {
  /**
   * Fetches album information from Last.fm API.
   * 
   * @param {string} artist - Artist name
   * @param {string} albumName - Album name
   * @returns {string|null}
   */
  try {
    const response = await axios.get('https://ws.audioscrobbler.com/2.0/', {
      params: {
        method: 'album.getInfo',
        api_key: API_KEY,
        artist: artist,
        album: albumName,
        format: 'json'
      },
      timeout: 10000
    });

    if (response.data.album?.image) {
      return extractLargestImage(response.data.album.image);
    }
  } catch (error) {
    console.error('Error fetching album info:', error.message);
  }
  return null;
};

const fetchArtistInfo = async (artist) => {
  /**
 * Fetches artist information from Last.fm API.
 * 
 * @param {string} artist - Artist name
 * @returns {string|null}
 */
  try {
    const response = await axios.get('https://ws.audioscrobbler.com/2.0/', {
      params: {
        method: 'artist.getInfo',
        api_key: API_KEY,
        artist: artist,
        format: 'json'
      },
      timeout: 10000
    });

    if (response.data.artist?.image) {
      return extractLargestImage(response.data.artist.image);
    }
  } catch (error) {
    console.error('Error fetching artist info:', error.message);
  }
  return null;
};

/**
 * Strips common remaster/edition suffixes from a track title for fallback lookups.
 * e.g. "Song Title (2006 Remaster)" → "Song Title"
 *
 * Each pattern starts at a literal "(" or "-" and stops at the first ")", so
 * matching stays linear in the title's length. Surrounding whitespace is
 * tidied afterwards instead of being matched with a leading \s*, which made
 * the old patterns backtrack on long runs of spaces.
 * @param {string} title
 * @returns {string}
 */
const stripTitle = (title) =>
  title
    .replace(/\((?:\d{4}\s+remaster|remaster|deluxe|bonus)[^)]*\)/gi, '')
    .replace(/-\s*\d{4}\s+remaster.*/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();

router.post('/', async (req, res) => {
  /**
   * POST /albumArt
   * Request body: { artist: string, title: string }
   * Response: { albumArt: string } or { error: string }
   */
  const { artist, title } = req.body;

  if (!artist || !title) {
    return res.status(400).json({ error: 'Artist and title are required' });
  }

  if (typeof artist !== 'string' || typeof title !== 'string' ||
      artist.length > 512 || title.length > 512) {
    return res.status(400).json({ error: 'Artist and title must be strings of at most 512 characters' });
  }

  if (!API_KEY) {
    return res.status(500).json({ error: 'Last.fm API key not configured' });
  }

  try {
    let imageUrl = null;

    // ── Attempt 1: track.getInfo with original title ──────────────────────────
    const tryTrackInfo = async (trackTitle) => {
      try {
        const trackResponse = await axios.get('https://ws.audioscrobbler.com/2.0/', {
          params: { method: 'track.getInfo', api_key: API_KEY, artist, track: trackTitle, format: 'json' },
          timeout: 10000
        });
        const track = trackResponse.data.track;
        if (!track) return null;

        // Check if Last.fm returned album images directly on the track response
        if (track.album?.image) {
          const direct = extractLargestImage(track.album.image);
          if (direct) return direct;
        }

        // If we have an album name, do a dedicated album.getInfo call
        const albumName = track.album?.title;
        if (albumName) {
          const url = await fetchAlbumInfo(artist, albumName);
          if (url) return url;
        }
      } catch { /* ignore */ }
      return null;
    };

    imageUrl = await tryTrackInfo(title);

    // ── Attempt 2: strip remaster/edition suffix and retry ───────────────────
    if (!imageUrl) {
      const stripped = stripTitle(title);
      if (stripped && stripped !== title) {
        console.log(`🎨 Retrying album art with stripped title: "${logSafe(stripped)}"`);
        imageUrl = await tryTrackInfo(stripped);
      }
    }

    // ── Fallback: artist image ────────────────────────────────────────────────
    if (!imageUrl) {
      console.log(`🎨 Falling back to artist image for: ${logSafe(artist)}`);
      imageUrl = await fetchArtistInfo(artist);
    }

    if (imageUrl) {
      console.log(`🎨 Album art found for ${logSafe(artist)} - ${logSafe(title)}`);
      // Return a proxied URL so the browser never hits Last.fm CDN directly
      const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:3000';
      const proxied = `${BACKEND_URL}/album-art/proxy?url=${encodeURIComponent(imageUrl)}`;
      res.json({ albumArt: proxied });
    } else {
      console.warn(`🎨 No album art found for ${logSafe(artist)} - ${logSafe(title)}`);
      res.status(404).json({ error: 'No album art found' });
    }

  } catch (error) {
    console.error('Error fetching album art:', error.message);
    res.status(500).json({ error: 'Failed to fetch album art' });
  }
});

/**
 * GET /album-art/proxy?url=<encoded Last.fm image URL>
 * Fetches the image server-side and streams it to the browser,
 * bypassing Last.fm CDN hotlink protection.
 */
router.get('/proxy', async (req, res) => {
  const { url } = req.query;
  if (!url) return res.status(400).send('Missing url parameter');

  let parsedUrl;
  try {
    parsedUrl = new URL(url);
  } catch (e) {
    return res.status(400).send('Invalid url parameter');
  }

  const protocol = parsedUrl.protocol;
  const imageOrigin = LASTFM_IMAGE_ORIGINS.get(parsedUrl.hostname.toLowerCase());

  if ((protocol !== 'http:' && protocol !== 'https:') || !imageOrigin) {
    return res.status(400).send('URL not allowed');
  }

  // Reject URLs with embedded credentials or a port to avoid ambiguous/abusive URL forms.
  if (parsedUrl.username || parsedUrl.password || parsedUrl.port) {
    return res.status(400).send('URL not allowed');
  }

  // Rebuild the URL on the fixed origin, so only the path and query come from
  // the request and the host can never be anything but a Last.fm CDN. This is
  // plain concatenation on purpose: resolving the path against the origin with
  // new URL() would read a path like "//evil.com/x" as a different host.
  const safeUrl = imageOrigin + parsedUrl.pathname + parsedUrl.search;

  try {
    const imageRes = await axios.get(safeUrl, {
      responseType: 'stream',
      headers: {
        'Referer': 'https://www.last.fm/',
        'User-Agent': 'Mozilla/5.0',
      },
      timeout: 10000,
      // The host allowlist above only vets the initial URL. axios follows
      // redirects by default, so an allowed host answering with a 3xx could
      // send us to an internal/arbitrary address and defeat the allowlist
      // (SSRF). Refuse to follow redirects; a 3xx then rejects into the
      // catch below and is served as a 502.
      maxRedirects: 0,
    });

    const imageHeaders = {
      'Content-Type': imageRes.headers['content-type'] || 'image/jpeg',
      'Cache-Control': 'public, max-age=86400', // cache 24h in browser
    };
    res.set(imageHeaders);

    // Guard against the upstream stream erroring out mid-pipe (e.g. CDN
    // connection drop). Without this listener the 'error' event is unhandled
    // and crashes the process while the client hangs.
    imageRes.data.once('error', (streamError) => {
      console.error('Image proxy stream error:', streamError.message);
      if (res.headersSent) {
        res.destroy(streamError);
      } else {
        // Drop the image headers so the 502 isn't served (and cached) as an image.
        Object.keys(imageHeaders).forEach((header) => res.removeHeader(header));
        res.status(502).send(PROXY_ERROR_MESSAGE);
      }
    });

    imageRes.data.pipe(res);
  } catch (error) {
    console.error('Image proxy error:', error.message);
    res.status(502).send(PROXY_ERROR_MESSAGE);
  }
});

module.exports = router;
