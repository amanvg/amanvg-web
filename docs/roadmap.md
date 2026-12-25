# Roadmap

Saved 2026-12-25 (supersedes the "Next" notes in `backend/README.md` /
`frontend/README.md`, which are kept as history). Order is by
risk/dependency, not by feature size: fix correctness and cheap
vertical slices before new data sources.

1. **Commit the frontend.** ✅ `6c784a8` — MapLibre viewer over the
   radard API, `npm run build` clean.
2. **Exact frame bounds.** ✅ (this change) `/api/frames` previously
   returned a nominal 230 km circle while `render.rs` rendered each
   sweep at its true `max_range_km()`, so the overlay was mis-scaled
   whenever a volume's range was < 230 km. Now `frame_bounds()` decodes
   the lowest reflectivity tilt only (no PNG) and `/api/frames`
   resolves exact bounds in parallel, cached in the frame cache;
   nominal bounds are only a fallback when a volume fails to decode.
3. **Velocity.** ✅ Done — `render_product()` + `product=velocity` API +
   product switcher and diverging velocity colorbar in the frontend.
   Same Level II volumes already
   fetched/cached; the API already has a `product=` parameter (currently
   rejecting anything but `reflectivity`). Generalize `render.rs` /
   `api.rs` to `Product::Velocity`, add a product switcher + diverging
   velocity colorbar in the frontend. No new data source.
4. **Slippy tiles.** ✅ Done — `GET /tiles/{product}/{radar}/{z}/{x}/{y}.png?time=…`
   rendered natively per tile (no cropping), cached per tile; frontend
   now uses a raster-tile source instead of one whole-sweep image.
5. **MRMS composite (Track B).** Dedicated GRIB2.gz decoding spike
   (Lambert projection + packing; NOAA ImageServer export returns 400).
   See `docs/data-tracks.md`. Higher risk than #3/#4 — do not start
   until the Level II path is exercised end-to-end.
6. **Polish.** ✅ Done — PWA manifest + offline-shell service worker
   (cache-first immutable tiles/frames, SWR radar list), dark CARTO
   basemap (default, with a light-OSM switcher), NWS reflectivity
   palette in `render::product_scale()` with `colorbar.ts` regenerated
   verbatim from `NWS_REFLECTIVITY` (frame/tile cache keys versioned
   `render=nws1`), single-flight coalescing in `Fetcher::get`, and
   real liveness: the nearest-site query probes the newest volume's
   age (`online`/`stale`/`offline`); `?probe=true` probes all sites
   with bounded concurrency.

   Next: Track B (MRMS GRIB2 spike) if a national view is wanted,
   or the Tauri wrapper from `docs/architecture.md`.
