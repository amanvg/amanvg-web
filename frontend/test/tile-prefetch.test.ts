import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_PREFETCH_CONCURRENCY,
  TilePrefetcher,
  tileAt,
  tilesForBounds,
  tilesForView,
  type PrefetchableFrame,
} from '../src/tile-prefetch.ts'

const world = { west: -180, south: -85.05, east: 180, north: 85.05 }
const usMidwest = { west: -102, south: 36, east: -94, north: 40 }
const frame: PrefetchableFrame = {
  bounds: usMidwest,
  product: 'reflectivity',
  radar: 'KDDC',
  time: '2026-12-25T00:03:21Z',
}
const urlFor = (f: PrefetchableFrame, t: { z: number; x: number; y: number }) =>
  `${f.bounds.west}/${t.z}/${t.x}/${t.y}.png`

const resolvingFetch = (fetched: string[]) => (url: string) => {
  fetched.push(url)
  return Promise.resolve({ arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)) })
}

const deferred = <T>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('tileAt: z0 is one tile, z1 quadrants follow XYZ (y southward)', () => {
  assert.deepEqual(tileAt(-98, 37, 0), { z: 0, x: 0, y: 0 })
  assert.deepEqual(tileAt(-100, 40, 1), { z: 1, x: 0, y: 0 }) // NW
  assert.deepEqual(tileAt(10, 10, 1), { z: 1, x: 1, y: 0 }) // NE
  assert.deepEqual(tileAt(10, -10, 1), { z: 1, x: 1, y: 1 }) // SE
  assert.deepEqual(tileAt(-100, -40, 1), { z: 1, x: 0, y: 1 }) // SW
})

test('tilesForBounds: world at z0 is a single tile; empty bounds yield none', () => {
  assert.deepEqual(tilesForBounds(world, 0), [{ z: 0, x: 0, y: 0 }])
  assert.deepEqual(tilesForBounds({ west: 0, south: 0, east: 0, north: 1 }, 3), [])
})

test('tilesForBounds: a small region at z6 is a contiguous block', () => {
  const tiles = tilesForBounds(usMidwest, 6)
  assert.ok(tiles.length >= 4 && tiles.length <= 36, `got ${tiles.length}`)
  assert.ok(tiles.every((t) => t.z === 6))
  const xs = new Set(tiles.map((t) => t.x))
  const ys = new Set(tiles.map((t) => t.y))
  assert.equal(tiles.length, xs.size * ys.size, 'must be a full rectangle')
})

test('tilesForView: intersects frame bounds with the viewport, floors zoom', () => {
  const view = { west: -100, south: 37, east: -96, north: 39 }
  const tiles = tilesForView(frame, view, 6.9)
  assert.ok(tiles.length > 0)
  assert.ok(tiles.every((t) => t.z === 6))
  // Disjoint viewport: nothing to prefetch.
  assert.deepEqual(tilesForView(frame, { west: 0, south: 0, east: 10, north: 10 }, 6), [])
})

test('prefetcher: requests each tile once, then reset allows again', async () => {
  const fetched: string[] = []
  const prefetcher = new TilePrefetcher(resolvingFetch(fetched))
  const first = prefetcher.prefetch([frame], world, 6, urlFor)
  const second = prefetcher.prefetch([frame], world, 6, urlFor)
  assert.ok(first.length > 0)
  assert.deepEqual(second, [])
  assert.equal(new Set(fetched).size, fetched.length, 'no duplicate requests')
  prefetcher.reset()
  assert.ok(prefetcher.prefetch([frame], world, 6, urlFor).length > 0)
})

test('prefetcher: fetch failures are swallowed, not thrown', async () => {
  const prefetcher = new TilePrefetcher(() => Promise.reject(new Error('offline')))
  assert.doesNotThrow(() => prefetcher.prefetch([frame], world, 6, urlFor))
  await new Promise((r) => setTimeout(r, 0))
})

test('prefetcher: concurrency is capped', async () => {
  const gates = new Map<string, ReturnType<typeof deferred>>()
  const started: string[] = []
  const prefetcher = new TilePrefetcher((url) => {
    started.push(url)
    const gate = deferred<{ arrayBuffer: () => Promise<unknown> }>()
    gates.set(url, gate)
    return gate.promise
  })
  // A wide bounds at z8 has far more tiles than the cap.
  const wide: PrefetchableFrame = {
    bounds: { west: -112, south: 33, east: -100, north: 43 },
    product: 'reflectivity',
    radar: 'KDDC',
    time: '2026-12-25T00:03:21Z',
  }
  const enqueued = prefetcher.prefetch([wide], world, 8, urlFor)
  assert.ok(enqueued.length > MAX_PREFETCH_CONCURRENCY)
  assert.equal(started.length, MAX_PREFETCH_CONCURRENCY, 'only the cap starts at once')
  for (const gate of gates.values()) gate.resolve({ arrayBuffer: () => Promise.resolve() })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(new Set(started).size, started.length, 'every tile eventually fetched once')
})

test('prefetcher: a new batch drops pending requests from the old batch', async () => {
  const started: string[] = []
  const firstGate = deferred<{ arrayBuffer: () => Promise<unknown> }>()
  let first = true
  const prefetcher = new TilePrefetcher((url) => {
    started.push(url)
    if (first) {
      first = false
      return firstGate.promise
    }
    return Promise.resolve({ arrayBuffer: () => Promise.resolve() })
  })
  // Frame A at z8 has far more tiles than the concurrency cap, so
  // `MAX_PREFETCH_CONCURRENCY` stay active and the rest queue.
  const mk = (west: number): PrefetchableFrame => ({
    bounds: { west, south: 33, east: west + 12, north: 43 },
    product: 'reflectivity',
    radar: 'KDDC',
    time: '2026-12-25T00:03:21Z',
  })
  const frameA = mk(-112)
  const frameB = mk(-88)
  const beforeB = prefetcher.prefetch([frameA], world, 8, urlFor).length
  assert.ok(beforeB > MAX_PREFETCH_CONCURRENCY)
  assert.equal(started.length, MAX_PREFETCH_CONCURRENCY, 'A fills the cap, rest queued')
  const enqueuedB = prefetcher.prefetch([frameB], world, 8, urlFor)
  assert.ok(enqueuedB.length > 0)
  firstGate.resolve({ arrayBuffer: () => Promise.resolve() })
  await new Promise((r) => setTimeout(r, 20))
  const startedA = started.filter((u) => u.startsWith('-112/'))
  assert.equal(startedA.length, MAX_PREFETCH_CONCURRENCY, 'queued A tiles were superseded')
  assert.ok(started.some((u) => u.startsWith('-88/')), 'B tiles fetched after superseding')
})

test('preloadAll: enqueues every frame and survives a near batch', async () => {
  const fetched: string[] = []
  const prefetcher = new TilePrefetcher(resolvingFetch(fetched))
  const mk = (west: number): PrefetchableFrame => ({
    bounds: { west, south: 33, east: west + 12, north: 43 },
    product: 'reflectivity',
    radar: 'KDDC',
    time: '2026-12-25T00:03:21Z',
  })
  const all = prefetcher.preloadAll([mk(-112), mk(-88), mk(-64)], world, 8, urlFor)
  assert.ok(all.length > 200, `three wide frames at z8, got ${all.length}`)
  // A near batch supersedes other near work, never preloads.
  prefetcher.prefetch([mk(-40)], world, 8, urlFor)
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(fetched.some((u) => u.startsWith('-64/')), 'third preload frame still fetched')
  const progress = prefetcher.preloadProgress()
  assert.equal(progress?.total, all.length)
  assert.equal(progress?.done, all.length)
})

test('preloadAll: near tiles jump ahead of pending preload tiles', async () => {
  const gates = new Map<string, ReturnType<typeof deferred>>()
  const started: string[] = []
  const prefetcher = new TilePrefetcher((url) => {
    started.push(url)
    const gate = deferred<{ arrayBuffer: () => Promise<unknown> }>()
    gates.set(url, gate)
    return gate.promise
  })
  const mk = (west: number): PrefetchableFrame => ({
    bounds: { west, south: 33, east: west + 12, north: 43 },
    product: 'reflectivity',
    radar: 'KDDC',
    time: '2026-12-25T00:03:21Z',
  })
  prefetcher.preloadAll([mk(-112)], world, 8, urlFor)
  assert.equal(started.length, MAX_PREFETCH_CONCURRENCY, 'preload fills the cap')
  prefetcher.prefetch([mk(-88)], world, 8, urlFor)
  assert.equal(started.length, MAX_PREFETCH_CONCURRENCY, 'near waits for a free slot')
  // Free one slot: the near tile must start, not the next preload tile.
  gates.get(started[0])!.resolve({ arrayBuffer: () => Promise.resolve() })
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(started.slice(MAX_PREFETCH_CONCURRENCY).some((u) => u.startsWith('-88/')))
})

test('prefetcher: reset aborts in-flight requests', async () => {
  let signalSeen: AbortSignal | undefined
  const prefetcher = new TilePrefetcher((_url, signal) => {
    signalSeen = signal
    return new Promise(() => {})
  })
  prefetcher.prefetch([frame], world, 6, urlFor)
  assert.equal(signalSeen?.aborted, false)
  prefetcher.reset()
  assert.equal(signalSeen?.aborted, true)
})
