# Radar API Cloudflare Worker

`worker.js` adapts the public Iowa State NEXRAD/RIDGE services to the API
shape used by `frontend/`. It serves station metadata, archived frame lists,
WMS preview images for playback, and Web Mercator tiles for map detail.

## Develop and deploy

```sh
cd radarapp/worker
npm test
npx wrangler@4.177.0 dev --local --port 8788
npx wrangler@4.177.0 deploy
```

The deployed origin is `https://radar-api.amanvg.workers.dev`. Build the
website frontend with that origin as `VITE_API_BASE`; the Worker allows CORS
for the public read-only API and exposes `X-Radar-Bounds` for image overlays.

The upstream services are Iowa State University's public NEXRAD/RIDGE archive
and WMS/tile services, derived from NOAA/NWS Level III data. Upstream GETs are
cached by the Worker; failed tile requests become transparent tiles. Reflectivity
PNGs are decoded at the Worker boundary, and colors below 20 dBZ have their alpha
halved to match the frontend colorbar.
