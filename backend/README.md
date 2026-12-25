# radard — backend

Rust backend for the radar app (see `../docs/architecture.md`). It serves
lowest-tilt NEXRAD Level II reflectivity and radial velocity as
georeferenced PNGs, fetched
through a good-citizen disk cache.

## How it works

Raw source data (bucket listings, Level II volumes) is fetched through a
content-addressed disk cache that behaves well toward public NOAA/Unidata
infrastructure:

1. **Fresh cache → no request.** Entries younger than the caller's TTL are
   served from disk; upstream is never touched.
2. **Stale cache → conditional GET.** Stored `ETag` / `Last-Modified` are
   replayed as `If-None-Match` / `If-Modified-Since`.
3. **304 → keep body, refresh timestamp.** Zero bytes transferred.
4. **Upstream failure → serve stale.** Outages don't take the app down and
   don't trigger retry hammering. Error responses are never cached.
5. **Identify ourselves.** Descriptive `User-Agent` on every request.

Per-source TTLs live with the adapters: listings 300 s, volume objects
30 days (immutable once published — the timestamp is in the filename).

Decoding/rendering uses the [`nexrad`](https://docs.rs/nexrad) crate, but
*fetching* is ours: `nexrad::load()` is fed cached bytes from the
`Fetcher`, never `nexrad`'s own downloader. Rendered PNGs are cached in a
separate `frames/` cache and served immutable, with ETag / Last-Modified
conditional-request support.

### Layout

```
backend/
  src/
    lib.rs        module root
    cache.rs      DiskCache: sha256-keyed objects + JSON metadata sidecars,
                  atomic writes (tmp + rename), freshness lookup, prune()
    fetch.rs      Fetcher: the good-citizen flow above (Source provenance)
    sources.rs    Level II adapter: S3 ListBucket parsing, ScanRef,
                  latest-scan lookup, per-source TTLs
    render.rs     nexrad decode → lowest-tilt product → PNG / slippy tiles
    api.rs        axum service: /api/radars, /api/frames, /api/frame.png
    main.rs       CLI: fetch|info|clear|scans|render|serve
  tests/
    fetch_cache.rs   good-citizen cache integration tests (hand-rolled server)
    api.rs           offline API tests (registry, validation, conditional 304s)
    live_nexrad.rs   ignored live end-to-end tests (bucket → render → HTTP)
    support/mod.rs   tiny HTTP/1.1 test server + TempDir helper
```

Cache root: `$RADARD_CACHE_DIR`, else platform default
(macOS `~/Library/Caches/radard/cache`, Linux `$XDG_CACHE_HOME/radard/cache`,
Windows `%LOCALAPPDATA%\radard\cache`).

### Usage

```sh
cargo test                                   # unit + offline integration tests
cargo test --test live_nexrad -- --ignored   # live bucket → render → HTTP tests

cargo run -- serve --bind 127.0.0.1:8080     # HTTP service
cargo run -- scans KDDC                      # list today's volumes
cargo run -- render KDDC --out kddc.png      # latest volume → PNG
cargo run -- render KDDC --time 2026-12-25T00:03:21Z --out kddc.png
cargo run -- fetch <URL>                     # fetch through the cache (TTL 300s)
cargo run -- info <URL>                      # show cached metadata JSON
cargo run -- clear --yes                     # wipe the cache
```

API (see `../docs/api-contract.md`):

```
GET /api/radars                            # all sites; ?lat=&lon= → nearest
GET /api/frames?radar=KDDC&limit=6         # recent volumes, newest first
GET /api/frame.png?radar=KDDC&time=…Z      # georeferenced PNG (1024px)
```

### Verified live (2026-12-25)

* `unidata-nexrad-level2` (anonymous): ListBucket + object GET both work
  (~4 MB volumes). The `noaa-nexrad-level2` bucket denies listing, and
  `unidata-nexrad-level3` only carries 2020 sample files — neither is used.
* `cargo run -- render KDDC` produced a real lowest-tilt (0.53°) reflectivity
  PNG for Dodge City with correct bounds; second fetch of the same volume
  came from cache (`CacheFresh`).
* HTTP smoke: `/api/frames` → `/api/frame.png` returned a 1024×1024 PNG
  with ETag/Last-Modified; a conditional re-request returned **304**.

### Known limits (deliberate)

- **Lowest tilt only; reflectivity uses the NWS palette**
  (`render::NWS_REFLECTIVITY`), velocity the crate's diverging scale.
  Frame/tile cache keys carry `render=nws1` so palette changes don't
  serve stale immutable PNGs.
- **`/api/frames` bounds are exact** (lowest-tilt extent from the
  sweep, cached in the frame cache); a nominal 230 km circle is only
  a fallback when a volume fails to decode.
- **MRMS (Track B) deferred:** live MRMS data is GRIB2.gz, not GeoTIFF, and
  the NOAA ImageServer rejects export requests — decoding GRIB2 is a spike,
  not a one-shot. See `../docs/data-tracks.md`.
- Single-flight coalescing in `Fetcher::get` (concurrent same-URL
  fetches share one upstream request). No size caps or eviction beyond
  manual `prune()` / `clear`.

## Frontend (shipped 2026-12-25)

`../frontend` — MapLibre + OSM overlay for `/api/frame.png` (bounds from
`/api/frames`), reflectivity colorbar matching this crate's render scale,
time loop over `/api/frames`, radar picker via `/api/radars?lat=&lon=`.
Next, in vertical slices: composite, MRMS spike. (See `../docs/roadmap.md`.)
