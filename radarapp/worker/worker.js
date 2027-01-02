// Cloudflare Worker adapter for the public Iowa State NEXRAD services.
// The frontend uses the same API shape as radard; this Worker supplies
// station metadata, archived frame listings, WMS previews, and map tiles.

import { decode, encode } from 'fast-png'
import { halveLowReflectivityAlpha } from './reflectivity.js'

const IEM_ORIGIN = 'https://mesonet.agron.iastate.edu'
const USER_AGENT = 'amanvg-radar/1.0'
const UPSTREAM_TIMEOUT_MS = 20_000
const REGISTRY_TTL_SECONDS = 300
const FRAME_LIST_TTL_SECONDS = 60
const IMAGE_TTL_SECONDS = 86_400
const IMAGE_RENDER_VERSION = 'half-v1'

const PRODUCTS = {
  reflectivity: ['N0B', 'N0R', 'N0Q'],
  velocity: ['N0S', 'N0U'],
}

// A valid transparent 1×1 RGBA PNG, used when a tile is outside the sweep.
const TRANSPARENT_PNG = Uint8Array.from(
  atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII='),
  (character) => character.charCodeAt(0),
)

class HttpError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

function corsHeaders(extra = {}) {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Expose-Headers': 'X-Radar-Bounds',
    'X-Content-Type-Options': 'nosniff',
    ...extra,
  }
}

function responseWithCors(body, init = {}) {
  const headers = new Headers(init.headers)
  for (const [name, value] of Object.entries(corsHeaders())) {
    if (!headers.has(name)) headers.set(name, value)
  }
  return new Response(body, { ...init, headers })
}

function json(body, status = 200, extraHeaders = {}) {
  return responseWithCors(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  })
}

function apiError(status, message) {
  return json({ error: message }, status)
}

function isPng(response) {
  return response.ok && (response.headers.get('content-type') || '').includes('image/png')
}

function isJson(response) {
  return response.ok && (response.headers.get('content-type') || '').includes('application/json')
}

// IEM supplies PNG colors rather than dBZ values. Adjust the upstream image
// here as well as in the Rust renderer so production maps match the legend.
export async function applyReflectivityOpacity(response, product) {
  if (product !== 'reflectivity' || !isPng(response)) return response
  try {
    const image = decode(new Uint8Array(await response.clone().arrayBuffer()))
    if (!halveLowReflectivityAlpha(image)) return response
    const headers = new Headers(response.headers)
    for (const name of ['content-length', 'content-encoding']) headers.delete(name)
    return new Response(encode(image), {
      status: response.status,
      statusText: response.statusText,
      headers,
    })
  } catch {
    // An unexpected upstream PNG should still be displayed unchanged.
    return response
  }
}

/**
 * Fetch through Cloudflare's cache when available. Upstream errors and
 * unexpected content types are returned to the caller but not cached.
 */
async function cachedFetch(url, ttlSeconds, accept = () => true) {
  const request = new Request(url, { headers: { 'User-Agent': USER_AGENT } })
  const cache = globalThis.caches?.default
  if (cache) {
    try {
      const hit = await cache.match(request)
      if (hit && accept(hit)) return hit
    } catch {
      // Cache API availability varies in local development; fetch still works.
    }
  }

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
  let upstream
  try {
    upstream = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timeout)
  }
  if (!upstream.ok || !accept(upstream)) return upstream

  if (cache) {
    const headers = new Headers(upstream.headers)
    headers.set('Cache-Control', `public, max-age=${ttlSeconds}`)
    const copy = new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers,
    })
    try {
      await cache.put(request, copy.clone())
    } catch {
      // A cache write must not make an otherwise successful request fail.
    }
    return copy
  }
  return upstream
}

async function fetchJson(url, ttlSeconds = FRAME_LIST_TTL_SECONDS) {
  const response = await cachedFetch(url, ttlSeconds, isJson)
  if (!response.ok) throw new HttpError(502, `Upstream returned ${response.status}`)
  if (!isJson(response)) throw new HttpError(502, 'Upstream returned an invalid response')
  return response.json()
}

function proxyResponse(upstream, extraHeaders = {}) {
  const headers = new Headers(upstream.headers)
  for (const name of ['content-length', 'content-encoding', 'transfer-encoding', 'connection']) {
    headers.delete(name)
  }
  for (const [name, value] of Object.entries(corsHeaders(extraHeaders))) headers.set(name, value)
  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  })
}

function transparentImage(extraHeaders = {}) {
  return responseWithCors(TRANSPARENT_PNG, {
    headers: {
      'Content-Type': 'image/png',
      'Cache-Control': 'public, max-age=300',
      ...extraHeaders,
    },
  })
}

function transparentTile() {
  return transparentImage()
}

function publicRadar(radar) {
  return {
    id: radar.id,
    name: radar.name,
    lat: radar.lat,
    lon: radar.lon,
    status: radar.status,
  }
}

async function radarRegistry() {
  const params = new URLSearchParams({ operation: 'available' })
  const data = await fetchJson(`${IEM_ORIGIN}/json/radar.py?${params}`, REGISTRY_TTL_SECONDS)
  if (!Array.isArray(data.radars)) throw new HttpError(502, 'Invalid radar registry')
  return data.radars
    .filter((radar) => radar.type === 'NEXRAD' && /^[A-Z0-9]{3}$/.test(radar.id))
    .map((radar) => ({
      id: `K${radar.id}`,
      sourceId: radar.id,
      name: radar.name,
      lat: Number(radar.lat),
      lon: Number(radar.lon),
      status: 'unknown',
    }))
    .filter((radar) => Number.isFinite(radar.lat) && Number.isFinite(radar.lon))
    .sort((a, b) => a.id.localeCompare(b.id))
}

async function findRadar(id) {
  const normalized = id.toUpperCase()
  const radars = await radarRegistry()
  const radar = radars.find((candidate) => candidate.id === normalized)
  if (!radar) throw new HttpError(404, `Unknown radar site: ${id}`)
  return radar
}

function distanceKm(aLat, aLon, bLat, bLon) {
  const radians = Math.PI / 180
  const dLat = (bLat - aLat) * radians
  const dLon = (bLon - aLon) * radians
  const lat1 = aLat * radians
  const lat2 = bLat * radians
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2
  return 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h))
}

async function listRadars(url) {
  const lat = url.searchParams.get('lat')
  const lon = url.searchParams.get('lon')
  if ((lat === null) !== (lon === null)) {
    throw new HttpError(400, 'lat and lon must be given together')
  }
  const radars = await radarRegistry()
  if (lat === null) return json(radars.map(publicRadar))

  const latitude = Number(lat)
  const longitude = Number(lon)
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)
      || latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
    throw new HttpError(400, 'lat/lon out of range')
  }
  const nearest = [...radars].sort((a, b) =>
    distanceKm(latitude, longitude, a.lat, a.lon)
    - distanceKm(latitude, longitude, b.lat, b.lon))
  if (!nearest.length) throw new HttpError(404, 'No radar sites available')
  return json([publicRadar(nearest[0])])
}

function parseProduct(value) {
  const product = value || 'reflectivity'
  if (!Object.hasOwn(PRODUCTS, product)) {
    throw new HttpError(400, 'only product=reflectivity or velocity is supported')
  }
  return product
}

function parseSourceProduct(product, value) {
  const sourceProduct = value || PRODUCTS[product][0]
  if (!PRODUCTS[product].includes(sourceProduct)) {
    throw new HttpError(400, `Invalid source product for ${product}`)
  }
  return sourceProduct
}

function parseTime(value) {
  if (!value) throw new HttpError(400, 'time query parameter is required')
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) {
    throw new HttpError(400, 'time must be an ISO-8601 timestamp')
  }
  date.setUTCSeconds(0, 0)
  return date
}

function isoMinute(date) {
  return `${date.toISOString().slice(0, 16)}Z`
}

function frameTime(date) {
  return `${date.toISOString().slice(0, 19)}Z`
}

function iemFileTime(date) {
  const iso = date.toISOString()
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}${iso.slice(14, 16)}`
}

function boundsForRadar(radar, rangeKm = 230) {
  const latDelta = rangeKm / 111.32
  const lonDelta = latDelta / Math.max(Math.cos(radar.lat * Math.PI / 180), 0.01)
  return {
    west: Math.max(-180, radar.lon - lonDelta),
    south: Math.max(-85, radar.lat - latDelta),
    east: Math.min(180, radar.lon + lonDelta),
    north: Math.min(85, radar.lat + latDelta),
  }
}

function mercator(lon, lat) {
  const radius = 6378137
  const clampedLat = Math.max(-85.05112878, Math.min(85.05112878, lat))
  return {
    x: radius * lon * Math.PI / 180,
    y: radius * Math.log(Math.tan(Math.PI / 4 + clampedLat * Math.PI / 360)),
  }
}

function mercatorBounds(bounds) {
  const southwest = mercator(bounds.west, bounds.south)
  const northeast = mercator(bounds.east, bounds.north)
  return [southwest.x, southwest.y, northeast.x, northeast.y]
}

async function listUpstreamScans(radar, product, start, end, limit) {
  for (const sourceProduct of PRODUCTS[product]) {
    const params = new URLSearchParams({
      operation: 'list',
      radar: radar.sourceId,
      product: sourceProduct,
      start: isoMinute(start),
      end: isoMinute(end),
    })
    const data = await fetchJson(`${IEM_ORIGIN}/json/radar.py?${params}`)
    const seen = new Set()
    const scans = (Array.isArray(data.scans) ? data.scans : [])
      .map((scan) => new Date(scan.ts))
      .filter((date) => Number.isFinite(date.getTime()))
      .map((date) => {
        date.setUTCSeconds(0, 0)
        return date
      })
      .filter((date) => date >= start && date <= end)
      .sort((a, b) => b.getTime() - a.getTime())
      .filter((date) => {
        const key = date.toISOString()
        if (seen.has(key)) return false
        seen.add(key)
        return true
      })
      .slice(0, limit)
    if (scans.length) return { scans, sourceProduct }
  }
  return { scans: [], sourceProduct: PRODUCTS[product][0] }
}

async function getFrames(url) {
  const product = parseProduct(url.searchParams.get('product'))
  const radarId = url.searchParams.get('radar')
  if (!radarId) throw new HttpError(400, 'radar query parameter is required')
  const radar = await findRadar(radarId)
  const hours = Math.max(1, Math.min(72, Number(url.searchParams.get('hours') || 24)))
  const defaultLimit = url.searchParams.has('hours') ? 400 : 6
  const limit = Math.max(1, Math.min(400, Number(url.searchParams.get('limit') || defaultLimit)))
  if (!Number.isFinite(hours) || !Number.isFinite(limit)) {
    throw new HttpError(400, 'hours and limit must be numbers')
  }
  const end = new Date()
  const start = new Date(end.getTime() - hours * 60 * 60 * 1000)
  const { scans, sourceProduct } = await listUpstreamScans(radar, product, start, end, limit)
  const bounds = boundsForRadar(radar)
  return scans.map((date) => {
    const time = frameTime(date)
    const params = new URLSearchParams({ product, radar: radar.id, time, sourceProduct, render: IMAGE_RENDER_VERSION })
    return {
      time,
      url: `/api/frame.png?${params}`,
      bounds,
      product,
      radar: radar.id,
      sourceProduct,
    }
  })
}

async function listFrames(url) {
  return json(await getFrames(url))
}

async function framePng(url) {
  const product = parseProduct(url.searchParams.get('product'))
  const radar = await findRadar(url.searchParams.get('radar') || '')
  const date = parseTime(url.searchParams.get('time'))
  const sourceProduct = parseSourceProduct(product, url.searchParams.get('sourceProduct'))
  const size = Math.max(256, Math.min(2048, Number(url.searchParams.get('size') || 1024)))
  if (!Number.isFinite(size)) throw new HttpError(400, 'size must be a number')
  const projection = url.searchParams.get('projection') || 'geographic'
  if (!['geographic', 'mercator'].includes(projection)) {
    throw new HttpError(400, 'projection must be geographic or mercator')
  }
  const bounds = boundsForRadar(radar)
  const iso = date.toISOString()
  const bbox = projection === 'mercator' ? mercatorBounds(bounds) : [
    bounds.west, bounds.south, bounds.east, bounds.north,
  ]
  const params = new URLSearchParams({
    service: 'WMS',
    version: '1.1.1',
    request: 'GetMap',
    layers: 'single-archive',
    styles: '',
    format: 'image/png',
    transparent: 'true',
    width: String(size),
    height: String(size),
    srs: projection === 'mercator' ? 'EPSG:3857' : 'EPSG:4326',
    bbox: bbox.join(','),
    sector: radar.sourceId,
    prod: sourceProduct,
    year: iso.slice(0, 4),
    month: iso.slice(5, 7),
    day: iso.slice(8, 10),
    time: `${iso.slice(11, 13)}${iso.slice(14, 16)}`,
  })
  const upstreamUrl = `${IEM_ORIGIN}/cgi-bin/wms/nexrad/ridge.cgi?${params}`
  let upstream = await cachedFetch(upstreamUrl, IMAGE_TTL_SECONDS, isPng)
  // The public WMS occasionally returns an XML error with HTTP 200 while an
  // archive object is being published. Retry once before showing a blank
  // preview; the tile layer can still provide the detailed image.
  if (!isPng(upstream)) upstream = await cachedFetch(upstreamUrl, IMAGE_TTL_SECONDS, isPng)
  if (!isPng(upstream)) {
    return transparentImage({ 'X-Radar-Bounds': JSON.stringify(bounds) })
  }
  upstream = await applyReflectivityOpacity(upstream, product)
  return proxyResponse(upstream, {
    'X-Radar-Bounds': JSON.stringify(bounds),
    'Cache-Control': 'public, max-age=31536000, immutable',
  })
}

async function tilePng(url, match) {
  const [, productValue, radarValue, zValue, xValue, yValue] = match
  const product = parseProduct(productValue)
  const radar = await findRadar(radarValue)
  const z = Number(zValue)
  const x = Number(xValue)
  const y = Number(yValue)
  if (z > 19 || x >= 2 ** z || y >= 2 ** z) {
    throw new HttpError(400, 'Tile coordinate out of range')
  }
  const date = parseTime(url.searchParams.get('time'))
  const sourceProduct = parseSourceProduct(product, url.searchParams.get('sourceProduct'))
  const params = new URLSearchParams()
  const upstreamUrl = `${IEM_ORIGIN}/cache/tile.py/1.0.0/ridge::${radar.sourceId}-${sourceProduct}-${iemFileTime(date)}/${z}/${x}/${y}.png?${params}`
  const upstream = await cachedFetch(upstreamUrl, IMAGE_TTL_SECONDS, isPng)
  // IEM returns 422 for tiles outside a sweep; MapLibre should receive a
  // transparent tile rather than a console error on every pan.
  if (!isPng(upstream)) return transparentTile()
  const adjusted = await applyReflectivityOpacity(upstream, product)
  return proxyResponse(adjusted, { 'Cache-Control': 'public, max-age=31536000, immutable' })
}

async function warmFrames(url, context) {
  const frames = await getFrames(url)
  const targets = frames.slice(0, 40).map((frame) => new URL(frame.url, url.origin))
  if (context?.waitUntil) {
    context.waitUntil(Promise.allSettled(targets.map((target) => fetch(target))))
  }
  return json({ status: 'warming', total: targets.length })
}

export default {
  async fetch(request, context) {
    const url = new URL(request.url)
    if (request.method === 'OPTIONS') {
      return responseWithCors(null, { status: 204, headers: { 'Access-Control-Max-Age': '86400' } })
    }
    try {
      if (url.pathname === '/healthz') return json({ status: 'ok' })
      if (url.pathname === '/api/radars') return await listRadars(url)
      if (url.pathname === '/api/frames') return await listFrames(url)
      if (url.pathname === '/api/frame.png') return await framePng(url)
      if (url.pathname === '/api/warm') return await warmFrames(url, context)
      if (url.pathname === '/api/warm/cancel') {
        return json({ status: 'cancelled_others', radar: url.searchParams.get('radar') || '' })
      }
      const tile = url.pathname.match(/^\/tiles\/([^/]+)\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\.png$/)
      if (tile) return await tilePng(url, tile)
      return apiError(404, 'Not found')
    } catch (error) {
      if (!(error instanceof HttpError)) console.error(error)
      return apiError(error instanceof HttpError ? error.status : 502,
        error instanceof Error ? error.message : 'Upstream error')
    }
  },
}

// Exported for the small dependency-free test suite.
export { boundsForRadar, distanceKm, frameTime, iemFileTime, mercatorBounds }
