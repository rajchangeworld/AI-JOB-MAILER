import fs from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// The dev proxy forwards /api to the backend in ./backend. Its port is read from backend/.env, so it
// lives in one place (macOS uses 5000 for AirPlay, so backend/.env may say 5001).
// BACKEND_URL overrides it, e.g. BACKEND_URL=https://api.example.com npm run dev
function backendTarget() {
  if (process.env.BACKEND_URL) return process.env.BACKEND_URL;
  let port = '5000';
  try {
    const match = fs.readFileSync(new URL('./backend/.env', import.meta.url), 'utf8').match(/^\s*PORT\s*=\s*(\d+)/m);
    if (match) port = match[1];
  } catch {
    /* no backend/.env yet → default port */
  }
  return `http://localhost:${port}`;
}

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    // VITE_API_URL=/api → the browser only talks to this origin; no CORS, and the refresh
    // cookie is first-party.
    proxy: {
      '/api': { target: backendTarget(), changeOrigin: true },
    },
    // backend/ is a separate Node project — don't watch its files or uploads
    watch: { ignored: ['**/backend/**'] },
  },
});
