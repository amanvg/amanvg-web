# USA Radar Stations website integration

This directory is the `/radarapp/` section of `amanvg-web`. The compiled
frontend is published at this directory's root for GitHub Pages; the Vite and
Rust sources remain in `frontend/` and `backend/`.

## Rebuild the website frontend

From `radarapp/frontend/`, run:

```sh
npm ci
VITE_API_BASE=https://radar-api.example.com npm run build -- --base=/radarapp/
cp -R dist/. ..
```

Replace `https://radar-api.example.com` with the deployed `radard` origin.
Omit `VITE_API_BASE` when `/api` and `/tiles` are reverse-proxied to the same
origin as the website. A cross-origin API must allow CORS. The generated
`index.html`, `assets/`, `icons/`, manifest, icons, and service worker are
committed because GitHub Pages serves `main` directly.
