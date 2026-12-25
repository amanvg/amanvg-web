import { defineConfig } from 'vite'

// Dev: proxy /api and /tiles to the radard backend so the frontend and
// API share an origin (no CORS). In production, set VITE_API_BASE to the
// backend origin (e.g. https://radar.example.com) — frame URLs returned
// by /api/frames are root-relative, so they are rebased onto that base.
export default defineConfig({
  server: {
    proxy: {
      '/api': {
        target: process.env.RADARD_URL ?? 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
      '/tiles': {
        target: process.env.RADARD_URL ?? 'http://127.0.0.1:8080',
        changeOrigin: true,
      },
    },
  },
})
