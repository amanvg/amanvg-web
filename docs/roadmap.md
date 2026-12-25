# Roadmap

Order is by risk/dependency, not by feature size: fix correctness and
cheap vertical slices before new data sources.

1. **MRMS composite (Track B).** Dedicated GRIB2.gz decoding spike
   (Lambert projection + packing; NOAA ImageServer export returns 400).
   See `docs/data-tracks.md`. Higher risk than the Level II work — do
   not start until the Level II path is exercised end-to-end.

## Performance: 24 h load & playback

Context (measured 2026-12-25, KDDC, 24 h window = 166 frames):
a frame is ~10–100 slippy tiles depending on zoom, and the first
pass over unviewed frames was minutes while the second pass was
instant (rendered PNGs are disk-cached). The listing itself is
not the bottleneck (~0.04 s warm); per-tile volume decoding was.
Serve with `cargo run --release` — the debug build is ~6× slower
on cold tiles.

1. **Tame the background bounds-warmer.** Open: on a cold
   listing, `list_frames` spawns one task per uncached scan
   (~166, semaphore 4) that fetches + fully decodes each volume
   to compute exact bounds — competing with foreground tile
   requests. Ideas: warm only the most recent N scans, lower
   concurrency, or pause while tile requests are in flight.
   (Bounds themselves are already non-blocking — nominal extent
   is returned immediately.)
2. **Parallelize + cache the scan listing.** Open:
   `list_frames` collects UTC dates sequentially, and every
   `tile_png`/`frame_png` re-runs `list_scans` to find one
   `ScanRef`. Ideas: fetch dates concurrently, and cache the
   date→scans mapping briefly so tile requests don't re-list.
   Cheap once the listing cache is warm (5 min TTL), so lower
   priority than #1.
3. **Prefetch neighboring frames / placeholder frame.** Open:
   the frontend fetches tiles only for the frame currently
   shown, so at 8×–16× (150/75 ms per frame) playback lags
   behind the ~0.3 s first-tile decode. Ideas: prefetch
   prev/next frame tiles after the current frame paints, and/or
   show a low-res whole-frame PNG (`/api/frame.png`) instantly
   behind the tiles while they render.
4. **Downsample the 24 h window.** Open, product call not a
   perf fix: at 1× (1.2 s/frame) a full 24 h replay is ~3.3
   min. Consider thinning to every 2nd/3rd scan for the 24 h
   view while keeping full resolution for 1 h / 6 h.
