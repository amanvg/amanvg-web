# Changelog

## 2026-12-25

- Shared one decode across all tiles of a volume, so a burst of tile requests for the same frame decodes once instead of once per tile.
- Frame listings no longer wait on decoding every volume for exact bounds; uncached scans return a nominal extent immediately and exact bounds are warmed in the background.
- Station changes now clear the previous station's frames immediately instead of showing them under the new label, supersede in-flight loads, and time out (30 s) with up to 3 backoff retries and a Retry button instead of stalling or claiming a retry that never happened.
- Fixed a hang where one client timeout orphaned the backend's single-flight fetch for a listing URL: the leader now runs detached, so a cancelled caller can no longer leave every later request for that URL waiting forever (the KDIX `loading … timed out after 30000 ms` report). Same fix for the tile decode cache.
