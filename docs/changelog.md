# Changelog

## 2026-12-25

- Shared one decode across all tiles of a volume, so a burst of tile requests for the same frame decodes once instead of once per tile.
- Frame listings no longer wait on decoding every volume for exact bounds; uncached scans return a nominal extent immediately and exact bounds are warmed in the background.
