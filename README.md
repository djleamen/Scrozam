# Scrozam!

![Status](https://img.shields.io/badge/status-active-brightgreen)
![Frontend](https://img.shields.io/badge/frontend-React-61DAFB?logo=react)
![Backend](https://img.shields.io/badge/backend-Node.js-339933?logo=node.js)
![ACRCloud API](https://img.shields.io/badge/API-ACRCloud-orange)
![Last.fm](https://img.shields.io/badge/Integration-Last.fm-red)
![Last Commit](https://img.shields.io/github/last-commit/djleamen/Scrozam)
![Issues](https://img.shields.io/github/issues/djleamen/scrozam)

*Scrozam!* is a web application that detects songs using the ACRCloud API and scrobbles the identified tracks to a user's Last.fm account.

![Scrozam! listening for a song](docs/listening.png)

![A detected song and the recently caught list](docs/detected.png)

![The detected tracks scrobbled to Last.fm](docs/lastfm.png)

## Features

- **Google SSO** — sign in with your Google account; no password required.
- **Last.fm OAuth** — connect your Last.fm account in-app; no manual session key steps.
- Detects songs from audio input using ACRCloud.
- Scrobbles detected tracks to Last.fm automatically.
- Displays detected track information and album art.
- Continuous listening mode for uninterrupted scrobbling.
- "Recently caught" list of the tracks detected this session.
- Theme and font preferences, saved to your account.

## Setup Instructions

### Prerequisites

- Node.js 22.22.2+ or 24.15+ (24 LTS recommended), and npm. The frontend test tools (Vitest 5, jsdom 31) need these versions.
- ACRCloud and Last.fm API accounts.
- A Google Cloud project with an OAuth 2.0 Web Client ID ([create one here](https://console.cloud.google.com/)).

### Steps

1. **Configure Google OAuth**
   - Go to [Google Cloud Console](https://console.cloud.google.com/) → APIs & Services → Credentials.
   - Create an **OAuth 2.0 Client ID** (Web application).
   - Add both `http://localhost` and `http://localhost:3001` to **Authorised JavaScript origins** (Google requires both for local development; changes can take a few minutes to apply).
   - Copy the client ID for use in the frontend `.env`.

2. **Add environment variables**

   Create a `.env` file in the `backend` directory (see `backend/.env.example`):

   ```env
   ACR_URL="your_acrcloud_url"
   ACR_ACCESS_KEY="your_acr_access_key"
   ACR_SHARED="your_acr_shared_secret"

   LAST_API_KEY="your_lastfm_api_key"
   LAST_SHARED_SECRET="your_lastfm_shared_secret"

   # Same client ID as the frontend; the backend rejects Google ID tokens
   # issued for any other app. Leave unset only for local experiments.
   GOOGLE_CLIENT_ID="your_google_oauth_client_id.apps.googleusercontent.com"

   SESSION_SECRET="any_random_string"
   FRONTEND_URL="http://localhost:3001"
   BACKEND_URL="http://localhost:3000"
   ```

   Create a `.env` file in the `frontend` directory (see `frontend/.env.example`):

   ```env
   REACT_APP_GOOGLE_CLIENT_ID="your_google_oauth_client_id.apps.googleusercontent.com"
   # Optional, defaults to http://localhost:3000
   REACT_APP_BACKEND_URL="http://localhost:3000"
   # Start the dev server on 3001 so it doesn't clash with the backend on 3000
   PORT=3001
   ```

3. **Configure your Last.fm app callback**
   - In your [Last.fm API account settings](https://www.last.fm/api/accounts), set the callback URL to:

     ```plaintext
     http://localhost:3000/auth/lastfm/callback
     ```

4. **Start the backend server**

   ```bash
   cd backend
   npm install
   node app.js
   ```

5. **Start the frontend**

   ```bash
   cd frontend
   npm install
   npm start
   ```

   The frontend uses [Vite](https://vite.dev/). The dev server starts on `PORT` from `frontend/.env` (3001 by default). The frontend must run on the port that matches `FRONTEND_URL` and your Google origins, so if that port is taken the dev server exits instead of picking another one. Free the port, or update `PORT`, `FRONTEND_URL` and your Google origins together.

   `npm run build` writes the production bundle to `frontend/build/`. `npm test` runs the tests once with Vitest, and `npm run lint` runs ESLint.

6. **Sign in**
   - Open <http://localhost:3001>.
   - Click **Sign in with Google**.
   - After Google authentication, click **Connect Last.fm** and authorise Scrozam.
   - You're now fully signed in and ready to scrobble.

7. **Detect songs**
   - Tap the record and play some music. Each listen records a 10-second sample.
   - The application will detect the song, display the track info and album art, and scrobble it to Last.fm.
   - Turn on **Keep listening between songs** to keep sampling and catch song changes without tapping again. Tap the record again to stop.

Sample backend output:

```plaintext
Detected Song -> Title: Killah, Artist: Lady Gaga
📀 Stored detected song in songStore: { title: 'Killah', artist: 'Lady Gaga' }
Stored detected song: Killah by Lady Gaga
🎨 Album art found for Lady Gaga - Killah
🎧 Sending detected song to frontend: Killah - Lady Gaga
🎵 Scrobbled successfully -> Lady Gaga - Killah @ ...
```

The frontend polls `/detected-song` every 3 seconds. When nothing new has been detected since the last poll, the backend logs:

```plaintext
📭 No new song detected, returning null.
```

The frontend scrobbles each track once, however many times it is detected in a row.

<details>
<summary>It is normal to see the following when a song first switches:</summary>
<br>

```plaintext
No result detected.
📭 No new song detected, returning null.
```

The song **will** update eventually, usually well before the midpoint of the current song. If it gets stuck in a `No result` loop, please open an issue.

</details>

---

## Future Improvements

- Add more detailed song information display (release year, genre, etc.).
- Implement more robust error handling.
- Keep the "Recently caught" history across sessions (today it lives in the browser tab only).
- Production deployment with HTTPS, and a shared session store (e.g. Redis) if the backend ever runs as more than one instance.

---

## Additional Information

### Project Structure

```plaintext
backend/
  app.js              — Express server, session, auth & rate-limit middleware
  csrf.js             — Session-bound CSRF token middleware (synchronizer token)
  userStore.js        — User profiles, preferences & Last.fm session keys (persisted to users.json)
  sessionStore.js     — express-session store (persisted to sessions.json)
  songStore.js        — In-memory detected song per user (5-minute TTL)
  routes/
    auth.js           — Google SSO + Last.fm OAuth endpoints
    detectSong.js     — ACRCloud song identification
    detectedSong.js   — Detected song polling endpoint
    scrobbleSong.js   — Last.fm scrobbling
    albumArt.js       — Album art lookup + image proxy
frontend/
  src/
    App.jsx           — App shell (auth routing) + MainApp component
    AuthContext.jsx   — React context for auth state + CSRF-aware fetch
    themes.js         — Theme and font definitions
    components/
      LoginPage.jsx   — Google sign-in + Last.fm connect flow
      SettingsDropdown.jsx — Theme and font picker
      OrbitDot.jsx    — Animated status indicator
testing/
  send_post.py        — Manual testing scripts
```

### Authentication Flow

1. User signs in with Google (ID token verified server-side via Google's tokeninfo endpoint).
2. A server-side session is created (cookie-based, 7-day expiry). Sessions are kept in `backend/sessions.json` (git-ignored, owner-only permissions; override the path with `SESSION_STORE_PATH`), and expired ones are swept out. With `SESSION_SECRET` set, sessions survive a backend restart; without it the secret is random per process, so a restart signs everyone out.
3. User connects their Last.fm account via OAuth. The session key is stored per user in `backend/users.json`, so it survives a restart. The file is git-ignored; keep it private, because anyone with a session key can scrobble as that user.
4. All song detection, polling, and scrobbling routes require an active session. Scrobbling additionally requires a connected Last.fm account.

### Development and Contribution

Feel free to contribute by opening issues and submitting pull requests. Ensure you follow the project's coding guidelines and standards.

Replace all placeholder values in your `.env` files with your actual API keys and secrets before running the application.
