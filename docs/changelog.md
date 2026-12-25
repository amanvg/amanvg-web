# Changelog

## 2026-12-25

- The selected window is now preloaded in full: the backend pre-renders every frame's whole-frame PNG (`GET /api/warm`, background, deduped) and the frontend preloads every frame's viewport tiles starting at the current frame, with a `Preloading slideshow…` indicator; playback/scrubbing then hits only caches.
- Playback now prefetches viewport tiles in the direction of travel (4 frames nearest-first, 1 opposite) through a concurrency-capped queue that drops superseded batches, and shows a low-res whole-frame placeholder behind the tiles while they load, so fast playback (4×) and scrubbing backwards no longer wait on cold tile renders; a 25-tile cold frame measured 1.18 s vs. 0.01 s warm in release. Whole-frame renders now share the tile path's decoded-volume cache instead of decoding each volume twice.
- Parsed bucket listings are cached in memory for the listing TTL, so tile requests stop re-parsing listing XML on every request.
- The background bounds warmer now decodes only the newest 12 uncached scans instead of every scan in the window, so opening a long history no longer competes with foreground tile loading.
- Shared one decode across all tiles of a volume, so a burst of tile requests for the same frame decodes once instead of once per tile.
- Frame listings no longer wait on decoding every volume for exact bounds; uncached scans return a nominal extent immediately and exact bounds are warmed in the background.
- Station changes now clear the previous station's frames immediately instead of showing them under the new label, supersede in-flight loads, and time out (30 s) with up to 3 backoff retries and a Retry button instead of stalling or claiming a retry that never happened.
- Fixed a hang where one client timeout orphaned the backend's single-flight fetch for a listing URL: the leader now runs detached, so a cancelled caller can no longer leave every later request for that URL waiting forever (the KDIX `loading … timed out after 30000 ms` report). Same fix for the tile decode cache.
