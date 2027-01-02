import test from 'node:test'
import assert from 'node:assert/strict'
import { decode, encode } from 'fast-png'
import { applyReflectivityOpacity } from './worker.js'
import { halveLowReflectivityAlpha, isLowReflectivityColor } from './reflectivity.js'

function rgbaImage(pixels) {
  return {
    width: pixels.length,
    height: 1,
    depth: 8,
    channels: 4,
    data: Uint8Array.from(pixels.flat()),
  }
}

test('reflectivity below 20 dBZ has half alpha while higher readings and transparent pixels do not', () => {
  const image = rgbaImage([
    [65, 91, 158, 255], // approximately 10 dBZ
    [82, 214, 162, 255], // approximately 20 dBZ
    [255, 0, 0, 200], // high reflectivity
    [0, 0, 0, 0], // transparent background
  ])
  assert.equal(halveLowReflectivityAlpha(image), true)
  assert.deepEqual([...image.data], [
    65, 91, 158, 127,
    82, 214, 162, 255,
    255, 0, 0, 200,
    0, 0, 0, 0,
  ])
})

test('resampled colors use the nearest upstream reflectivity color', () => {
  assert.equal(isLowReflectivityColor(66, 92, 159), true)
  const image = rgbaImage([[66, 92, 159, 201]])
  assert.equal(halveLowReflectivityAlpha(image), true)
  assert.equal(image.data[3], 100)
})

test('Worker response processing adjusts reflectivity PNGs without consuming the original response', async () => {
  const png = encode(rgbaImage([[65, 91, 158, 255], [255, 0, 0, 255]]))
  const response = new Response(png, { headers: { 'Content-Type': 'image/png' } })
  const adjusted = await applyReflectivityOpacity(response, 'reflectivity')
  const image = decode(new Uint8Array(await adjusted.arrayBuffer()))
  assert.equal(image.data[3], 127)
  assert.equal(image.data[7], 255)
  // The fallback/response path can still read the original body.
  assert.equal((await response.arrayBuffer()).byteLength, png.byteLength)
})

test('Worker response processing leaves other products unchanged', async () => {
  const png = encode(rgbaImage([[65, 91, 158, 255]]))
  const response = new Response(png, { headers: { 'Content-Type': 'image/png' } })
  assert.equal(await applyReflectivityOpacity(response, 'velocity'), response)
  assert.equal((await response.arrayBuffer()).byteLength, png.byteLength)
})
