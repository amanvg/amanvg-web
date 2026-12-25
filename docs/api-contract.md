# API contract (draft — evolves)

```
GET /api/radars
  -> [{ id: "KDDC", name, lat, lon, status }]

GET /api/frames?product=reflectivity&radar=KDDC&limit=6
  -> [{ time: "2026-12-25T04:53:00Z", url: "/api/frame.png?...", bounds: {...}, product, radar }]

GET /api/frame.png?product=reflectivity&radar=KDDC&time=...
  -> image/png (georeferenced by construction; extent in metadata)

# later: GET /tiles/{product}/{z}/{x}/{y}.png  (slippy tiles for infinite zoom)
```

Caching: frames are immutable, keyed by (product, radar, time); ETag/Last-Modified; raw source data disk-cached; conditional GETs to upstream (be a good citizen — ETag/If-Modified-Since, no hammering).
