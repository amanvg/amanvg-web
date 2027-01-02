# USA Radar Stations frontend

MapLibre + Esri frontend for the `radard` backend (see `../docs/architecture.md`
and `../docs/api-contract.md`). Vanilla TypeScript + Vite — no framework, so
the PWA / Tauri wrapper later can reuse it as-is.

## Run

```sh
# terminal 1 — backend (from ../backend)
cargo run --release -- serve --bind 127.0.0.1:8080

# terminal 2 — frontend
cd frontend
npm install
npm run dev          # http://localhost:5173, /api proxied to 127.0.0.1:8080
```

`RADARD_URL=http://127.0.0.1:8080 npm run dev` points the proxy elsewhere.
For a built app served from another origin, set `VITE_API_BASE` at build
time (`VITE_API_BASE=https://radar.example.com npm run build`) — frame URLs
returned by `/api/frames` are rebased onto it.

## What it does (MVP, `docs/mvp-scope.md`)

- Esri World Dark Gray Canvas basemap (dark, muted, key-less, with roads
  and place labels via its base/reference layers; CARTO now watermarks
  key-less tiles); a red site dot with a dashed 240 km range ring marks
  the selected station.
- Play, pause, step or scrub up to 40 scans from the last 24 hours. The list
  refreshes every 2 minutes and preserves the selected UTC time when possible.
- The browser buffers one decoded 512px Web Mercator preview per scan (about
  40 MiB for a full loop). During loading the counter is the requested frame;
  the timestamp and “Showing” label identify the nearest available scan.
  Once you stop, native `/tiles/{product}/{radar}/{z}/{x}/{y}.png` detail
  replaces the preview without reloading tiles on every input event.
- Radar picker from `/api/radars`, text search, and ◎ Nearest via geolocation
  (`/api/radars?lat=&lon=`). `?radar=KDDC` deep-links a site.
- Reflectivity colorbar matching the backend's reflectivity palette
  (`render::REFLECTIVITY_PALETTE` in `backend/src/render.rs`, hex values
  copied verbatim) and velocity matching `nexrad-render`'s
  `velocity_scale()` — see `src/colorbar.ts`. Regenerate from the
  backend scale if it changes; never edit one side alone.

## PWA

`public/manifest.webmanifest` + `public/sw.js` (registered in production
builds only): the app shell is cached network-first with offline
fallback, `/api/radars` is stale-while-revalidate, and immutable
`/tiles/*` + `/api/frame.png` renders are cache-first. Icons in
`public/icons/` are generated (stdlib-only Python, no external assets).
