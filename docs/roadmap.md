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
   (cache-first immutable tiles/frames, SWR radar list), dark Esri
   basemap only (no light mode; CARTO replaced after
   it started requiring a key for its free tiles), NWS reflectivity
   palette in `render::product_scale()` with `colorbar.ts` regenerated
   verbatim from `NWS_REFLECTIVITY` (frame/tile cache keys versioned
   `render=nws1`), single-flight coalescing in `Fetcher::get`, and
   real liveness: the nearest-site query probes the newest volume's
   age (`online`/`stale`/`offline`); `?probe=true` probes all sites
   with bounded concurrency.

   Next: Track B (MRMS GRIB2 spike) if a national view is wanted,
   or the Tauri wrapper from `docs/architecture.md`.

7. **Reflectivity rendering quality (RadarScope comparison, REA
   2026-12-25).** ✅ Done — bilinear gate-value interpolation via shared `sweep_options()` in both render paths; `BR.pal` alpha ramp baked into `NWS_REFLECTIVITY` (`#RRGGBBAA`, transparent below 5 dBZ), `colorbar.ts` regenerated with alpha, `RENDER_VERSION` `nws1` → `nws2`. (c) continuous palette deferred; GPU value-texture + LUT remains the long-term alternative. RadarScope renders reflectivity much more smoothly
   than ours because it does not pre-color PNGs: `RadarScopeCoreMetal`
   uploads raw gate values as a Metal texture and keeps the palette as
   a separate LUT (`AHRasterNode` ivars: `texture`, `lutBuffer`,
   `numColors`, `linearSampler`, `nearestSampler`), applying it in a
   fragment shader (`rasterShaderFragment` etc. in `default.metallib`)
   at screen resolution. We instead sample gates nearest-neighbor
   (`RenderOptions` never sets interpolation; `nexrad-render` defaults
   to `Interpolation::Nearest`) and let MapLibre bilinear-filter the
   already-colored pixels, giving blocky gates and mixed-hue halos.
   Its default `BR.pal` also fades alpha in at the low end (5 dBZ →
   alpha 51, 10 → 102, 15 → 170, 20+ → 255); ours is fully opaque
   with opaque black below 5 dBZ. Its default palette is still 5 dBZ
   steps — finer steps (`Gradient.pal`, 0.5 dBZ) are cosmetic, not
   the main difference. Fixes applied: (a) `.with_interpolation(
   Interpolation::Bilinear)` in both `render_product()` and
   `render_tile()` in `backend/src/render.rs` (interpolates values
   before color mapping, falls back to nearest at missing gates);
   (b) alpha ramp in `NWS_REFLECTIVITY` mirroring `BR.pal`, transparent
   below ~5 dBZ — note `colorbar.ts` and the `nws1` cache version
   (`RENDER_VERSION`) need revisiting if alpha is baked into the
   scale; (c) optionally a continuous palette via `ContinuousColorScale`
   later. Unknowns: the framework binary (39 MB arm64 slice, 218k
   symbols) exceeded 25 min of Ghidra analysis even with heavy
   analyzers disabled, so sampler choice per layer / exact shader
   data layout were inferred from symbols, strings, and AIR metadata
   rather than decompiled code. Long-term alternative: a GPU
   value-texture + LUT pipeline instead of CPU-rendered PNG tiles.

8. **24-hour history.** ✅ Done — `/api/frames?hours=1..72` collects
   scans across every UTC date the trailing window spans (default
   limit 400, bounds decoded with bounded concurrency), frontend
   defaults to a 24 h window (~290 volumes) with a 1 h / 6 h / 24 h
   selector and 8×/16× playback speeds. Deeper history (`.gz`
   archive, pre-2017) remains blocked on gzip parsing/decompression
   in `sources.rs`.

9. **Low reflectivity hard to see at low opacity (2026-12-25,
   user screenshot, KDIX).** The baked-in `BR.pal` alpha ramp (5 dBZ
   → 51, 10 → 102) multiplied by the layer's `raster-opacity` (0.85
   default) leaves light rain almost invisible over the dark basemap.
   Investigate raising the low-end alpha floor, or decoupling the
   alpha ramp from the opacity slider, rather than simply removing
   the ramp. Note this interacts with #7(b).

10. **Reflectivity palette reads as "snowing" (2026-12-25, user
    screenshot, side-by-side with a RadarScope-style view).** The
    NWS low end — bright cyan at 5 dBZ, blue at 10–15 dBZ — washed
    over the grey basemap looks like snow/ice instead of rain; the
    reference view's low end is dark teal/grey-green and the rain
    signal lives in greens/yellows. Rework the low end (and possibly
    drop the pure-blue steps) while keeping the 5 dBZ steps and the
    #7 alpha ramp; regenerate `colorbar.ts` and bump `RENDER_VERSION`.

11. **Radar station selector: "Show/Hide Radar Buttons" next to
    "Use My Location" (RadarScope).** Investigate how RadarScope's
    station selector works — the toggle next to its "Use My
    Location" button that shows/hides radar-station buttons on the
    map — rather than our current dropdown + text search + ◎
    Nearest button in the toolbar. Questions to answer: are the
    buttons map-anchored markers (tap a station on the map to
    select it) or a toolbar row? Do they show coverage circles,
    liveness/status, or distance? What happens at different zoom
    levels (all ~170 sites vs. only those in view)? Which site is
    highlighted as active, and does selecting one fly to it?
    Compare against `frontend/src/main.ts` (`radarSelect`,
    `radarSearch`, `locateBtn`, `setRadarMarker`) and
    `/api/radars` (registry + `?lat=&lon=` nearest probe); decide
    whether to replace the dropdown with on-map station buttons
    or add them alongside it. REA against the RadarScope binary /
    `docs/radarscope-findings.md` if the UI behaviour isn't
    observable from screenshots alone.
