// Slippy-tile prefetching for playback.
//
// At 4x a frame is shown every 300 ms, but a cold tile needs a volume
// decode + render on the backend, so fetching tiles only for the frame
// on screen always lags. This module computes, for a frame, exactly
// the tiles MapLibre would request for the current viewport (the
// intersection of the frame's bounds with the viewport, at the
// current zoom) and fetches them ahead of time. The responses fill
// the browser's HTTP cache and the backend's disk cache (tiles are
// immutable), so when playback reaches that frame the tiles are
// already warm. Pure geometry here; main.ts owns the map and the
// URL template.
//
// The queue matters as much as the geometry: a scrub drag fires one
// showFrame per input event, so prefetches are batched by generation
// (nearest frame first), capped at MAX_CONCURRENT in flight, and any
// not-yet-started request from a superseded batch is dropped —
// otherwise tiles for frames the user already skipped past pile up
// ahead of the frame actually on screen.

export interface LatLonBounds {
  west: number
  south: number
  east: number
  north: number
}

export interface TileCoord {
  z: number
  x: number
  y: number
}

/** Minimal frame shape prefetching needs (see `Frame` in api.ts). */
export interface PrefetchableFrame {
  bounds: LatLonBounds
  product: string
  radar: string
  time: string
}

/// Slippy-tile indices for `lon`/`lat` at zoom `z` (XYZ scheme: `y`
/// grows southward). Coordinates are clamped onto the `2^z` grid.
export function tileAt(lon: number, lat: number, z: number): TileCoord {
  const n = 2 ** z
  const x = Math.floor(((lon + 180) / 360) * n)
  const y = Math.floor(
    ((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * n,
  )
  return { z, x: Math.min(Math.max(x, 0), n - 1), y: Math.min(Math.max(y, 0), n - 1) }
}

/// Every tile at zoom `z` overlapping `bounds`, row by row (north
/// first). An empty/inverted bounds yields no tiles.
export function tilesForBounds(bounds: LatLonBounds, z: number): TileCoord[] {
  if (bounds.east <= bounds.west || bounds.north <= bounds.south) return []
  const nw = tileAt(bounds.west, bounds.north, z)
  const se = tileAt(bounds.east, bounds.south, z)
  const tiles: TileCoord[] = []
  for (let y = nw.y; y <= se.y; y++) {
    for (let x = nw.x; x <= se.x; x++) {
      tiles.push({ z, x, y })
    }
  }
  return tiles
}

/// Tiles MapLibre would actually request for `frame` right now:
/// `bounds` ∩ `view`, at the floor of the current zoom (the zoom
/// MapLibre fetches raster tiles at). Capped so a low-zoom,
/// wide-open view can't queue an unbounded burst; the viewport
/// intersection keeps this small in practice.
export const MAX_PREFETCH_TILES_PER_FRAME = 256

export function tilesForView(
  frame: PrefetchableFrame,
  view: LatLonBounds,
  zoom: number,
  maxTiles = MAX_PREFETCH_TILES_PER_FRAME,
): TileCoord[] {
  const z = Math.min(19, Math.max(0, Math.floor(zoom)))
  const bounds: LatLonBounds = {
    west: Math.max(frame.bounds.west, view.west),
    south: Math.max(frame.bounds.south, view.south),
    east: Math.min(frame.bounds.east, view.east),
    north: Math.min(frame.bounds.north, view.north),
  }
  if (bounds.east <= bounds.west || bounds.north <= bounds.south) return []
  const tiles = tilesForBounds(bounds, z)
  return tiles.length > maxTiles ? [] : tiles
}

/// Max tile requests in flight at once. Enough to saturate the
/// backend's tile renders without starving the foreground frame
/// MapLibre is actually loading.
export const MAX_PREFETCH_CONCURRENCY = 8

export type TileResponse = { arrayBuffer(): Promise<unknown> }
export type TileFetch = (url: string, signal: AbortSignal) => Promise<TileResponse>

const defaultFetch: TileFetch = (url, signal) =>
  fetch(url, { cache: 'force-cache', signal }) as Promise<TileResponse>

interface Pending {
  url: string
  controller: AbortController
  /** 'near' batches supersede each other; 'preload' entries are the
   * whole-window warm and are never dropped by a near batch. */
  kind: 'near' | 'preload'
  /** Which `preloadAll` batch this belongs to (preload entries only). */
  job?: number
}

/**
 * Fetches viewport tiles ahead of playback, nearest frame first.
 * Each URL is requested at most once per instance (tiles are
 * immutable), so re-prefetching the same frame after a pan or a
 * refresh is a no-op; call `reset()` when the displayed set changes
 * (new station). A new `prefetch` call supersedes the pending queue
 * of the previous call. Failures are swallowed: a failed prefetch
 * only means MapLibre will fetch that tile itself when the frame is
 * shown.
 */
export class TilePrefetcher {
  private readonly seen = new Set<string>()
  private readonly fetchFn: TileFetch
  private readonly pendingNear: Pending[] = []
  private readonly pendingPreload: Pending[] = []
  private readonly active = new Map<string, AbortController>()
  /** Progress of the most recent `preloadAll` batch, if any. */
  private preloadJob: { id: number; done: number; total: number } | null = null
  private nextJobId = 0

  constructor(fetchFn: TileFetch = defaultFetch) {
    this.fetchFn = fetchFn
  }

  reset() {
    this.seen.clear()
    for (const queue of [this.pendingNear, this.pendingPreload]) {
      for (const p of queue) {
        p.controller.abort()
        this.seen.delete(p.url)
      }
      queue.length = 0
    }
    for (const controller of this.active.values()) controller.abort()
    // Clear the tracking too, so a prefetch right after reset() can
    // re-enqueue URLs whose aborted fetches haven't settled yet.
    this.active.clear()
    this.preloadJob = null
  }

  /**
   * Start fetching the viewport tiles for `frames`, in array order
   * (callers pass nearest first). Returns the URLs enqueued. A new
   * call supersedes the not-yet-started requests of the previous
   * near batch; in-flight ones finish harmlessly, and whole-window
   * preloads are untouched.
   */
  prefetch(
    frames: PrefetchableFrame[],
    view: LatLonBounds,
    zoom: number,
    urlFor: (frame: PrefetchableFrame, tile: TileCoord) => string,
  ): string[] {
    for (const dropped of this.pendingNear.splice(0)) {
      dropped.controller.abort()
      this.seen.delete(dropped.url)
    }
    const enqueued: string[] = []
    for (const frame of frames) {
      for (const tile of tilesForView(frame, view, zoom)) {
        const url = urlFor(frame, tile)
        if (this.seen.has(url) || this.active.has(url)) continue
        this.seen.add(url)
        this.pendingNear.push({ url, controller: new AbortController(), kind: 'near' })
        enqueued.push(url)
      }
    }
    this.pump()
    return enqueued
  }

  /**
   * Enqueue the viewport tiles for the whole window, in array order
   * (callers pass playback order starting at the current frame).
   * Unlike `prefetch`, this never drops earlier work, and near
   * batches jump ahead of it in the pump. Returns the URLs enqueued.
   */
  preloadAll(
    frames: PrefetchableFrame[],
    view: LatLonBounds,
    zoom: number,
    urlFor: (frame: PrefetchableFrame, tile: TileCoord) => string,
  ): string[] {
    const jobId = this.nextJobId + 1
    const enqueued: string[] = []
    for (const frame of frames) {
      for (const tile of tilesForView(frame, view, zoom)) {
        const url = urlFor(frame, tile)
        if (this.seen.has(url) || this.active.has(url)) continue
        this.seen.add(url)
        this.pendingPreload.push({ url, controller: new AbortController(), kind: 'preload', job: jobId })
        enqueued.push(url)
      }
    }
    if (enqueued.length > 0) this.preloadJob = { id: jobId, done: 0, total: enqueued.length }
    this.pump()
    return enqueued
  }

  /** Progress of the latest `preloadAll` batch, or null if none. */
  preloadProgress(): { done: number; total: number } | null {
    return this.preloadJob ? { done: this.preloadJob.done, total: this.preloadJob.total } : null
  }

  private pump() {
    while (this.active.size < MAX_PREFETCH_CONCURRENCY) {
      const next = this.pendingNear.shift() ?? this.pendingPreload.shift()
      if (!next) return
      this.active.set(next.url, next.controller)
      // Consume the body so the download actually completes (and the
      // backend renders + disk-caches the tile); never await it here.
      void this.fetchFn(next.url, next.controller.signal)
        .then((res) => res.arrayBuffer())
        .catch(() => {
          /* MapLibre will retry this tile itself when the frame shows. */
        })
        .finally(() => {
          this.active.delete(next.url)
          if (next.kind === 'preload' && this.preloadJob && next.job === this.preloadJob.id) {
            this.preloadJob.done++
          }
          this.pump()
        })
    }
  }
}
