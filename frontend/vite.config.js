import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');
  // The backend's FRONTEND_URL and the Google OAuth origins expect 3001, so
  // fail loudly instead of drifting to another port if it is taken.
  const port = Number(env.PORT) || 3001;

  return {
    plugins: [react()],
    // Keep the REACT_APP_ names from the Create React App setup, so existing
    // .env files and deployments work unchanged.
    envPrefix: ['VITE_', 'REACT_APP_'],
    server: { port, strictPort: true },
    preview: { port, strictPort: true },
    build: { outDir: 'build' },
    test: {
      environment: 'jsdom',
      globals: true,
      setupFiles: './src/setupTests.js',
    },
  };
});
