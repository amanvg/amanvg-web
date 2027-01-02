# Architecture

```
[NOAA / Unidata public data]
        |  (S3 objects, REST services)
        v
[Rust backend: "radard"]           axum HTTP service
  - fetch + disk-cache raw source data (good-citizen caching)
  - decode   (nexrad crate for Level II; GeoTIFF for MRMS)
  - process  (composite reflectivity, colorize w/ reflectivity palette)
  - render   (georeferenced PNG frames now; slippy tiles in v1)
  - serve    (JSON API + images)
        |
        v
[Web frontend]                     MapLibre GL + raster/image overlay
  - map, product switcher, time loop, colorbar legend, radar picker
  - PWA (installable on phones)
        |  (later)
        v
[Tauri 2 wrapper]  ->  desktop + iOS + Android from the same web UI
```

## Production website adapter

GitHub Pages serves the compiled frontend. The `radar-api` Cloudflare Worker
adapts the public Iowa State NEXRAD/RIDGE services to the frontend's existing
API contract: station and frame JSON, WMS preview images for playback, and
Web Mercator tiles for map detail. The standalone Rust `radard` service remains
available for local development and alternative deployments.
