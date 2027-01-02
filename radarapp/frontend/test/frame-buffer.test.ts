import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Frame } from '../src/api.ts'
import { FrameBuffer, type Preview } from '../src/frame-buffer.ts'

const frames: Frame[] = Array.from({ length: 40 }, (_, i) => ({
  radar: 'KABR', product: 'reflectivity', time: `2026-12-26T02:${String(i).padStart(2, '0')}:00Z`,
  bounds: { west: -101, south: 43, east: -95, north: 48 }, url: `/frame/${i}`,
}))
const ready = () => new Promise<void>((resolve) => setImmediate(resolve))

function harness() {
  const loads: { frame: Frame; signal: AbortSignal; finish: () => void; fail: () => void }[] = []
  const closed: string[] = []
  let updates = 0
  const buffer = new FrameBuffer((frame, signal) => new Promise<Preview>((resolve, reject) => {
    const image = { close() { closed.push(frame.url) } } as ImageBitmap
    loads.push({
      frame, signal,
      finish: () => resolve({ image, bounds: frame.bounds }),
      fail: () => reject(new Error('missing scan')),
    })
  }), () => { updates++ })
  return { buffer, loads, closed, updates: () => updates }
}

test('cold loop starts at both ends and across the middle, then prioritizes the latest seek', async () => {
  const { buffer, loads } = harness()
  buffer.setWindow(frames, 39)
  assert.equal(loads[0].frame, frames[39])
  assert.equal(loads[1].frame, frames[0])
  assert.deepEqual(loads.map(l => frames.indexOf(l.frame)), [39, 0, 19, 9, 29])
  assert.equal(buffer.nearest(5), null)
  for (const i of [36, 24, 7]) buffer.select(i)
  assert.equal(loads.length, 6, 'one spare connection, not one request per mouse event')
  loads[0].finish()
  await ready()
  assert.equal(loads.at(-1)?.frame, frames[7])
  assert.equal(buffer.nearest(7)?.index, 39)
  loads.at(-1)!.finish()
  await ready()
  assert.equal(buffer.nearest(7)?.index, 7)
  loads[1].finish()
  await ready()
  assert.equal(buffer.nearest(7)?.index, 7, 'late replies cannot replace an exact match')
  assert.equal(buffer.nearest(1)?.index, 0, 'use the closest ready scan while dragging')
})

test('a buffered 40→1→40 drag reuses every decoded image without a single fetch', async () => {
  const { buffer, loads } = harness()
  buffer.setWindow(frames, 39)
  for (let i = 0; i < frames.length; i++) {
    loads[i].finish()
    await ready()
  }
  assert.equal(buffer.ready, 40)
  const images = new Set<ImageBitmap>()
  for (const i of [...frames.keys()].reverse().concat([...frames.keys()])) {
    buffer.select(i)
    const match = buffer.nearest(i)!
    assert.equal(match.index, i)
    images.add(match.preview.image)
  }
  assert.equal(images.size, 40)
  assert.equal(loads.length, 40)
  assert.equal(new Set(loads.map(l => l.frame.url)).size, 40)
})

test('a late decode after switching away and back cannot displace the new window', async () => {
  const { buffer, loads, closed, updates } = harness()
  buffer.setWindow([frames[0]], 0)
  buffer.setWindow([frames[1]], 0)
  buffer.setWindow([frames[0]], 0)
  assert.ok(loads[0].signal.aborted && loads[1].signal.aborted)
  loads[0].finish()
  loads[1].finish()
  await ready()
  assert.equal(buffer.ready, 0)
  assert.equal(updates(), 0)
  assert.deepEqual(closed, [frames[0].url, frames[1].url])
  loads[2].finish()
  await ready()
  assert.equal(buffer.ready, 1)
  assert.equal(updates(), 1)
})

test('refresh reuses overlapping bitmaps and releases expired scans', async () => {
  const { buffer, loads, closed } = harness()
  buffer.setWindow(frames.slice(0, 2), 1)
  loads.forEach(l => l.finish())
  await ready()
  const retained = buffer.nearest(1)?.preview
  buffer.setWindow(frames.slice(1, 3), 0)
  assert.deepEqual(closed, [frames[0].url])
  assert.equal(buffer.nearest(0)?.preview, retained)
  assert.equal(loads.length, 3)
  assert.equal(loads[2].frame, frames[2])
})

test('a disjoint refresh clears the displayed preview before closing its bitmap', async () => {
  let displayed: Preview | null = null
  const image = { close() { assert.equal(displayed, null) } } as ImageBitmap
  const buffer = new FrameBuffer(async frame => ({ image, bounds: frame.bounds }), () => {
    displayed = buffer.nearest(0)?.preview ?? null
  })
  buffer.setWindow([frames[0]], 0)
  await ready()
  assert.ok(displayed)
  buffer.setWindow([frames[1]], 0)
  assert.equal(displayed, null)
})

test('playback skips failed scans on every lap, including at wraparound', async () => {
  const { buffer, loads } = harness()
  buffer.setWindow(frames.slice(0, 4), 1)
  for (const load of loads) {
    if (load.frame === frames[0] || load.frame === frames[2]) load.fail()
    else load.finish()
  }
  await ready()
  let index = 1
  for (const expected of [3, 1, 3, 1]) {
    index = buffer.nextForPlayback(index)!
    assert.equal(index, expected)
    buffer.select(index)
  }
  assert.equal(loads.length, 4)
})

test('playback stops when every scan failed', async () => {
  const { buffer, loads } = harness()
  buffer.setWindow(frames.slice(0, 2), 0)
  loads.forEach(l => l.fail())
  await ready()
  assert.equal(buffer.nextForPlayback(0), null)
  assert.equal(loads.length, 2)
})

test('failed scans do not count as ready or loop; reselecting retries only the missing image', async () => {
  const { buffer, loads } = harness()
  buffer.setWindow(frames.slice(0, 2), 1)
  loads[0].fail()
  loads[1].finish()
  await ready()
  assert.equal(buffer.ready, 1)
  assert.equal(buffer.hasFailed(1), true)
  assert.equal(loads.length, 2)
  buffer.select(1)
  assert.equal(loads.length, 3)
  assert.equal(loads[2].frame, frames[1])
  assert.equal(buffer.hasFailed(1), false)
  loads[2].finish()
  await ready()
  assert.equal(buffer.ready, 2)
})
