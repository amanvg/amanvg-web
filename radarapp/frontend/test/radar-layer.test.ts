import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Map as RadarMap } from 'maplibre-gl'
import { RadarLayer } from '../src/radar-layer.ts'

const bounds = { west: -102, south: 42, east: -94, north: 48 }
const frames = Array.from({ length: 40 }, () => ({ image: {} as ImageBitmap, bounds }))

function harness() {
  const images: ImageBitmap[] = []
  const sources = new Map()
  const layers = new Map()
  const listeners = new Map()
  const added: string[] = []
  const map = {
    on: (type, fn) => listeners.set(type, fn),
    addSource(id, options) {
      added.push(options.type)
      sources.set(id, { ...options, updateImage: ({ image }) => images.push(image) })
    },
    getSource: id => sources.get(id),
    removeSource: id => sources.delete(id),
    addLayer: layer => layers.set(layer.id, layer.paint),
    getLayer: id => layers.get(id),
    removeLayer: id => layers.delete(id),
    setPaintProperty: (id, key, value) => { layers.get(id)[key] = value },
  } as unknown as RadarMap
  const layer = new RadarLayer(map, 0.85)
  const paint = () => [...layers.values()].map(p => p['raster-opacity'])
  const complete = () => listeners.get('sourcedata')({ sourceId: 'radar-detail', tile: {}, isSourceLoaded: true })
  return { layer, images, added, paint, listeners, sources, complete }
}

test('40→1 changes the actual image on every step without requesting tiles or rebuilding the source', () => {
  const { layer, images, added, sources } = harness()
  for (const frame of [...frames].reverse()) {
    layer.show(frame)
    assert.equal(images.at(-1), frame.image)
    layer.show(frame) // background completions must not repeat an upload
  }
  assert.equal(images.length, 40)
  assert.deepEqual(added, ['image'])
  assert.deepEqual(sources.get('radar-preview').coordinates, [[-102, 48], [-94, 48], [-94, 42], [-102, 42]])
})

test('only complete detail replaces the preview, and moving again immediately restores the bitmap', () => {
  const { layer, paint, listeners, complete, sources } = harness()
  layer.show(frames[39])
  layer.sharpen('latest')
  listeners.get('sourcedata')({ sourceId: 'radar-detail', isSourceLoaded: true })
  assert.deepEqual(paint(), [0.85, 0], 'metadata is not a loaded tile')
  complete()
  assert.deepEqual(paint(), [0, 0.85])
  layer.setOpacity(0.5)
  layer.show(frames[0])
  complete()
  assert.deepEqual(paint(), [0.5], 'a late event cannot hide the new frame')
  layer.sharpen('oldest')
  listeners.get('error')({ sourceId: 'radar-detail' })
  complete()
  assert.deepEqual(paint(), [0.5, 0], 'keep the preview when detail fails')
  layer.clear()
  assert.equal(sources.size, 0)
  assert.deepEqual(paint(), [])
})
