# API contract (implemented 2026-12-25: reflectivity + velocity, frames and tiles; evolves)

```
GET /api/radars
  -> [{ id: "KDDC", name: "Dodge City, KS", lat, lon, status }]
  ?lat=&lon= -> only the nearest site; its `status` is probed from the
     newest volume's age (online <=15 min, stale <=60 min, else offline).
     Without coordinates `status` is "unknown" unless ?probe=true, which
     probes every site (bounded concurrency; listings are cached).
  Reflectivity renders use `render::REFLECTIVITY_PALETTE`;
  rendered PNGs are cached under a render version (`render=rain1`).

GET /api/frames?product=reflectivity&radar=KDDC&hours=24
  -> [{ time: "2026-12-25T04:53:00Z", url: "/api/frame.png?...", bounds: {...}, product, radar }]
  (newest first; bounds are the exact extent of each volume's lowest tilt
   for the requested product — velocity's max range is often shorter —
   when already cached, else a nominal 230 km extent, with exact bounds
   warmed in the background for the next listing.)
   `?hours=1..72` selects a trailing window ending now, collected across
   every UTC date it spans; `?limit=` (default 400 with `hours`, 6
   without) caps the count. Without `hours`, today only, yesterday if
   today is empty.)

GET /api/warm?product=reflectivity&radar=KDDC&hours=24&size=512
  -> { status: "warming" | "already_warming", total }
  Background-pre-renders the whole-frame PNG (size clamped to
  256..=1024, default 512 = the frontend placeholder size) for the
  newest `?limit=` (default 400, clamped 1..=400) scans in the
  trailing window into the frame cache; returns immediately. A
  repeated call for a window already warming is a no-op. Tiles are
  not warmed here (the frontend preloads the viewport tiles itself).
  The frontend warms with `limit=40`, matching its loop cap.

GET /api/frame.png?product=reflectivity&radar=KDDC&time=2026-12-25T04:53:00Z
  -> image/png, georeferenced by construction; 1024x1024 by default
     (?size=256..2048). Immutable: ETag / Last-Modified, 304 on
     conditional requests; rendered PNGs are disk-cached.

GET /tiles/{product}/{radar}/{z}/{x}/{y}.png?time=2026-12-25T04:53:00Z
  -> image/png, 256x256 slippy tile rendered natively from the volume's
     lowest tilt for `product` (not cropped from a whole-sweep PNG),
     z 0..19. Tiles outside the sweep's extent are fully transparent.
     Immutable by (product, radar, time, z, x, y); disk-cached,
     ETag/Last-Modified conditional requests.
```

Caching: frames are immutable, keyed by (product, radar, time); ETag/Last-Modified; raw source data disk-cached; conditional GETs to upstream (be a good citizen — ETag/If-Modified-Since, no hammering).
