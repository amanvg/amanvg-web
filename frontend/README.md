# radar frontend

MapLibre + OSM frontend for the `radard` backend (see `../docs/architecture.md`
and `../docs/api-contract.md`). Vanilla TypeScript + Vite — no framework, so
the PWA / Tauri wrapper later can reuse it as-is.

## Run

```sh
# terminal 1 — backend (from ../backend)
cargo run -- serve --bind 127.0.0.1:8080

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

- OSM basemap with the backend's georeferenced PNG placed by the `bounds`
  from `/api/frames` (nominal 230 km circle; exact per-sweep extent is a
  backend follow-up).
- Time loop over the last 10 volumes: play/pause, step, scrubber, speed,
  auto-refresh every 2 min (keeps the selected UTC time if it still exists).
- Radar picker from `/api/radars`, text search, and ◎ Nearest via geolocation
  (`/api/radars?lat=&lon=`). `?radar=KDDC` deep-links a site.
- Reflectivity colorbar that exactly matches the backend's render scale
  (`nexrad-render` `reflectivity_scale`, 5 dBZ steps) — see `src/colorbar.ts`.
  If the backend swaps in an NWS palette, regenerate that table there.

## Not yet

Velocity / dual-pol, slippy tiles, MRMS composite, PWA manifest + offline
shell, dark basemap. Those are vertical slices on top of this shell.
