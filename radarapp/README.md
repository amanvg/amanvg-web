# USA Radar Stations website integration

This directory is the `/radarapp/` section of `amanvg-web`. The compiled
frontend is published at this directory's root for GitHub Pages; the Vite,
Cloudflare Worker, and standalone Rust sources remain in `frontend/`,
`worker/`, and `backend/`.

## Production API

The production API is the `radar-api` Cloudflare Worker at
`https://radar-api.amanvg.workers.dev`. Its source and deployment instructions
are in `worker/README.md`. The Worker adapts the public Iowa State NEXRAD/RIDGE
archive to the frontend's existing API contract; the Rust `radard` backend is
still available for standalone development.

## Rebuild the website frontend

From `radarapp/frontend/`, run:

```sh
npm ci
VITE_API_BASE=https://radar-api.amanvg.workers.dev npm run build -- --base=/radarapp/
rm -rf ../assets ../icons
cp -R dist/. ..
```

The generated `index.html`, `assets/`, `icons/`, manifest, icons, and service
worker are committed because GitHub Pages serves `main` directly. For a
same-origin reverse proxy instead, omit `VITE_API_BASE`.
