# radard — backend

Rust backend for the radar app (see `../docs/architecture.md`).

## This chunk: fetch + disk-cache ("good-citizen caching")

Raw source data (NEXRAD Level II volumes, MRMS GeoTIFFs, bucket listings) is
fetched through a content-addressed disk cache that behaves well toward
public NOAA/Unidata infrastructure:

1. **Fresh cache → no request.** Entries younger than the caller's TTL are
   served from disk; upstream is never touched.
2. **Stale cache → conditional GET.** Stored `ETag` / `Last-Modified` are
   replayed as `If-None-Match` / `If-Modified-Since`.
3. **304 → keep body, refresh timestamp.** Zero bytes transferred.
4. **Upstream failure → serve stale.** Outages don't take the app down and
   don't trigger retry hammering. Error responses are never cached.
5. **Identify ourselves.** Descriptive `User-Agent` on every request.

### Layout

```
backend/
  src/
    lib.rs        module root
    cache.rs      DiskCache: sha256-keyed objects + JSON metadata sidecars,
                  atomic writes (tmp + rename), freshness lookup, prune()
    fetch.rs      Fetcher: the good-citizen flow above (Source provenance)
    main.rs       CLI: radard fetch|info|clear (manual testing / pre-warming)
  tests/
    fetch_cache.rs   integration tests (hand-rolled HTTP server, no deps)
    support/mod.rs   tiny HTTP/1.1 test server + TempDir helper
```

Cache root: `$RADARD_CACHE_DIR`, else platform default
(macOS `~/Library/Caches/radard/cache`, Linux `$XDG_CACHE_HOME/radard/cache`,
Windows `%LOCALAPPDATA%\radard\cache`).

### Usage

```sh
cargo test                                   # unit + integration tests
cargo run -- fetch <URL>                     # fetch through the cache (TTL 300s)
cargo run -- fetch <URL> --force             # revalidate (conditional GET)
cargo run -- fetch <URL> --save-as out.bin   # also write the body to a file
cargo run -- info <URL>                      # show cached metadata JSON
cargo run -- clear --yes                     # wipe the cache
```

### Verified live (2026-12-25)

Against real Unidata S3 (`unidata-nexrad-level3.s3.amazonaws.com`):
first fetch → `network`, ETag/Last-Modified stored; forced re-fetch →
**304 with zero bytes transferred**; consecutive fetches within TTL →
zero requests. (ListBucket responses carry no validators, so those always
re-fetch — object GETs do 304 correctly.)

### Known limits (deliberate, for this chunk)

- No single-flight / request coalescing: concurrent fetches of the same URL
  may each hit the network. Fine at our scale; add a per-key lock if it matters.
- No size caps or eviction policy beyond manual `prune()` / `clear`.
- Per-source TTL policy (NEXRAD ~5–10 min, MRMS ~5 min) not yet encoded —
  arrives with the source-specific chunks.

## Next chunks (in order of the walking-skeleton plan)

1. Source adapters: MRMS GeoTIFF fetch (Track B) and/or Unidata Level II
   (Track A) with per-source TTLs, writing into this cache.
2. axum service skeleton: `GET /api/radars`, `GET /api/frames`,
   `GET /api/frame.png` per `../docs/api-contract.md`, serving cached data.
3. Decode + colorize + render → first real reflectivity PNG on a map.