import test from 'node:test'
import assert from 'node:assert/strict'
import { boundsForRadar, distanceKm, frameTime, iemFileTime, mercatorBounds } from './worker.js'

const radar = { lat: 37.761, lon: -99.969 }

test('nearest-distance calculation is symmetric and zero at the same point', () => {
  assert.equal(distanceKm(radar.lat, radar.lon, radar.lat, radar.lon), 0)
  const forward = distanceKm(37.761, -99.969, 37.654, -97.443)
  const reverse = distanceKm(37.654, -97.443, 37.761, -99.969)
  assert.ok(Math.abs(forward - reverse) < 1e-9)
  assert.ok(forward > 200 && forward < 300)
})

test('frame and tile timestamps use UTC minute precision', () => {
  const date = new Date('2027-01-02T02:39:59.999Z')
  assert.equal(frameTime(date), '2027-01-02T02:39:59Z')
  assert.equal(iemFileTime(date), '202701020239')
})

test('radar bounds contain the requested range and valid coordinates', () => {
  const bounds = boundsForRadar(radar)
  assert.ok(bounds.west < radar.lon && bounds.east > radar.lon)
  assert.ok(bounds.south < radar.lat && bounds.north > radar.lat)
  assert.ok(bounds.west >= -180 && bounds.east <= 180)
  assert.ok(bounds.south >= -85 && bounds.north <= 85)
})

test('Mercator bounds preserve southwest and northeast corners', () => {
  const bounds = boundsForRadar(radar)
  const [west, south, east, north] = mercatorBounds(bounds)
  assert.ok(west < east)
  assert.ok(south < north)
  const expectedWest = 6378137 * bounds.west * Math.PI / 180
  assert.ok(Math.abs(west - expectedWest) < 1e-6)
})
