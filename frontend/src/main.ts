import * as maplibregl from 'maplibre-gl'
import type { FeatureCollection } from 'geojson'
import 'maplibre-gl/dist/maplibre-gl.css'
import './style.css'
import { frameImageUrl, listFrames, listRadars, nearestRadar, type Frame, type Radar } from './api'
import { PRODUCT_SCALES, scaleGradient, scalePosition, type ProductId } from './colorbar'

const FRAME_SOURCE = 'radar-frame'
const FRAME_LAYER = 'radar-frame-layer'
const MARKER_SOURCE = 'radar-site'
const MARKER_LAYER = 'radar-site-marker'
const REFRESH_MS = 120_000
const SPEEDS: Record<string, number> = { '0.5': 2400, '1': 1200, '2': 600, '4': 300 } // ms per frame

const $ = <T extends HTMLElement>(sel: string) => {
  const el = document.querySelector<T>(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}

const mapEl = $('#map')
const productSelect = $<HTMLSelectElement>('#product-select')
const radarSelect = $<HTMLSelectElement>('#radar-select')
const radarSearch = $<HTMLInputElement>('#radar-search')
const locateBtn = $<HTMLButtonElement>('#locate')
const playBtn = $<HTMLButtonElement>('#play')
const prevBtn = $<HTMLButtonElement>('#prev')
const nextBtn = $<HTMLButtonElement>('#next')
const scrub = $<HTMLInputElement>('#scrub')
const speedSel = $<HTMLSelectElement>('#speed')
const opacity = $<HTMLInputElement>('#opacity')
const timeLabel = $('#time-label')
const frameCount = $('#frame-count')
const statusEl = $('#status')
const colorbar = $('#colorbar')
const colorbarTicks = $('#colorbar-ticks')
const legendLabel = $('#legend-label')
const productLabel = $('#product-label')

function renderLegend(product: ProductId) {
  const scale = PRODUCT_SCALES[product]
  colorbar.style.background = scaleGradient(scale)
  colorbarTicks.replaceChildren()
  for (const level of scale.levels) {
    const tick = document.createElement('span')
    tick.textContent = String(level.value)
    tick.style.left = `${scalePosition(scale, level.value)}%`
    colorbarTicks.append(tick)
  }
  legendLabel.textContent = scale.label
  productLabel.textContent = `${product} · lowest tilt`
}

let product: ProductId =
  new URLSearchParams(location.search).get('product') === 'velocity' ? 'velocity' : 'reflectivity'
let radars: Radar[] = []
let frames: Frame[] = []
let index = 0
let playing = false
let timer: ReturnType<typeof setInterval> | null = null
let map: maplibregl.Map | null = null
let currentUrl: string | null = null
const preloaded = new Set<string>()

function setStatus(msg: string | null) {
  statusEl.hidden = !msg
  if (msg) statusEl.textContent = msg
}

function boundsCoordinates(f: Frame): [[number, number], [number, number], [number, number], [number, number]] {
  const { west, south, east, north } = f.bounds
  return [
    [west, south],
    [east, south],
    [east, north],
    [west, north],
  ]
}

function setRadarMarker(radar: Radar) {
  if (!map) return
  const data: FeatureCollection = {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        properties: {},
        geometry: { type: 'Point', coordinates: [radar.lon, radar.lat] },
      },
    ],
  }
  if (map.getSource(MARKER_SOURCE)) {
    ;(map.getSource(MARKER_SOURCE) as maplibregl.GeoJSONSource).setData(data)
  } else {
    map.addSource(MARKER_SOURCE, { type: 'geojson', data })
    map.addLayer({
      id: MARKER_LAYER,
      type: 'circle',
      source: MARKER_SOURCE,
      paint: {
        'circle-radius': 7,
        'circle-color': '#e11d48',
        'circle-stroke-color': '#fff',
        'circle-stroke-width': 2,
      },
    })
  }
}

function showFrame(i: number, announce = true) {
  if (frames.length === 0) return
  index = Math.max(0, Math.min(i, frames.length - 1))
  const frame = frames[index]
  const url = frameImageUrl(frame)
  scrub.value = String(index)
  scrub.max = String(frames.length - 1)
  frameCount.textContent = `${index + 1} / ${frames.length}`
  const when = new Date(frame.time)
  timeLabel.textContent =
    `${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} local` +
    ` · ${when.toISOString().replace('T', ' ').replace(/:\d\dZ$/, ' UTC')}` +
    (index === frames.length - 1 ? ' · LATEST' : '')
  if (announce && map && currentUrl !== url) {
    currentUrl = url
    const source = map.getSource(FRAME_SOURCE) as maplibregl.ImageSource | undefined
    if (source) {
      source.updateImage({ url, coordinates: boundsCoordinates(frame) })
    } else {
      map.addSource(FRAME_SOURCE, {
        type: 'image',
        url,
        coordinates: boundsCoordinates(frame),
      })
      map.addLayer({
        id: FRAME_LAYER,
        type: 'raster',
        source: FRAME_SOURCE,
        paint: { 'raster-opacity': Number(opacity.value), 'raster-resampling': 'linear' },
      })
    }
    // Warm the neighbours so stepping/playing doesn't flash a stale frame.
    for (const j of [index - 1, index + 1]) {
      if (frames[j]) {
        const u = frameImageUrl(frames[j])
        if (!preloaded.has(u)) {
          preloaded.add(u)
          const img = new Image()
          img.src = u
        }
      }
    }
  }
}

function setPlaying(value: boolean) {
  playing = value
  playBtn.textContent = playing ? '⏸ Pause' : '▶ Play'
  playBtn.setAttribute('aria-label', playing ? 'Pause loop' : 'Play loop')
  if (timer) clearInterval(timer)
  timer = null
  if (playing && frames.length > 1) {
    timer = setInterval(() => showFrame((index + 1) % frames.length), SPEEDS[speedSel.value] ?? 1200)
  }
}

async function loadFrames(radarId: string, keepLatest = true) {
  setStatus(`Loading ${product} frames for ${radarId}…`)
  try {
    const next = await listFrames(radarId, product)
    if (next.length === 0) throw new Error('no volumes returned')
    const wasPlaying = playing
    frames = next
    // After a refresh, stay on the newest frame if we were already there;
    // otherwise keep the same UTC timestamp selected if it still exists.
    const prevTime = frames.length ? frames[index]?.time : undefined
    const keepIndex = prevTime ? next.findIndex((f) => f.time === prevTime) : -1
    showFrame(keepLatest && keepIndex === -1 ? next.length - 1 : Math.max(0, keepIndex), false)
    // Re-show with the image update (showFrame above skipped it).
    currentUrl = null
    showFrame(index)
    if (wasPlaying) setPlaying(true)
    setStatus(null)
  } catch (err) {
    setStatus(`Couldn't load frames for ${radarId}: ${err instanceof Error ? err.message : err} — retrying shortly.`)
    setPlaying(false)
  }
}

function selectRadar(id: string, fly = true) {
  const radar = radars.find((r) => r.id === id)
  if (!radar) return
  radarSelect.value = id
  const params = new URLSearchParams(location.search)
  params.set('radar', id)
  history.replaceState(null, '', `${location.pathname}?${params}`)
  if (fly && map) map.flyTo({ center: [radar.lon, radar.lat], zoom: 6, essential: true })
  setRadarMarker(radar)
  loadFrames(id)
}

async function init() {
  productSelect.value = product
  renderLegend(product)
  const initial = new URLSearchParams(location.search).get('radar') ?? 'KDDC'
  try {
    radars = await listRadars()
  } catch (err) {
    setStatus(`Couldn't load radar list: ${err instanceof Error ? err.message : err}. Is radard running? (cargo run -- serve)`)
    return
  }
  if (!radars.some((r) => r.id === initial) && radars.length) radarSelect.value = initial

  for (const r of radars) {
    const opt = document.createElement('option')
    opt.value = r.id
    opt.textContent = `${r.id} — ${r.name}`
    radarSelect.append(opt)
  }
  radarSelect.value = radars.some((r) => r.id === initial) ? initial : (radars[0]?.id ?? '')

  map = new maplibregl.Map({
    container: mapEl,
    style: {
      version: 8,
      sources: {
        osm: {
          type: 'raster',
          tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
          tileSize: 256,
          attribution: '© OpenStreetMap contributors',
          maxzoom: 19,
        },
      },
      layers: [{ id: 'osm', type: 'raster', source: 'osm' }],
    },
    center: [-98.4, 37.4], // Dodge City, KS (KDDC)
    zoom: 6,
  })
  map.addControl(new maplibregl.NavigationControl(), 'top-right')
  map.addControl(new maplibregl.ScaleControl(), 'bottom-right')
  map.on('load', () => {
    const radar = radars.find((r) => r.id === radarSelect.value) ?? radars[0]
    if (radar && map) {
      setRadarMarker(radar)
      if (initial !== 'KDDC') map.flyTo({ center: [radar.lon, radar.lat], zoom: 6, essential: true })
    }
    loadFrames(radarSelect.value)
  })

  radarSelect.addEventListener('change', () => selectRadar(radarSelect.value))
  productSelect.addEventListener('change', () => {
    product = productSelect.value as ProductId
    const params = new URLSearchParams(location.search)
    params.set('product', product)
    history.replaceState(null, '', `${location.pathname}?${params}`)
    renderLegend(product)
    setPlaying(false)
    currentUrl = null // force a fresh image update for the new product
    if (radarSelect.value) loadFrames(radarSelect.value)
  })
  radarSearch.addEventListener('input', () => {
    const q = radarSearch.value.trim().toUpperCase()
    for (const opt of radarSelect.options) {
      const r = radars.find((x) => x.id === opt.value)
      opt.hidden = !!q && !opt.value.includes(q) && !(r?.name.toUpperCase().includes(q) ?? false)
    }
  })
  locateBtn.addEventListener('click', () => {
    if (!navigator.geolocation) {
      setStatus('Geolocation is not available in this browser.')
      return
    }
    locateBtn.disabled = true
    navigator.geolocation.getCurrentPosition(
      async (pos) => {
        try {
          const [nearest] = await nearestRadar(pos.coords.latitude, pos.coords.longitude)
          if (nearest) selectRadar(nearest.id)
        } catch (err) {
          setStatus(`Nearest-radar lookup failed: ${err instanceof Error ? err.message : err}`)
        } finally {
          locateBtn.disabled = false
        }
      },
      () => {
        setStatus('Location permission denied — pick a radar manually.')
        locateBtn.disabled = false
      },
    )
  })
  playBtn.addEventListener('click', () => setPlaying(!playing))
  prevBtn.addEventListener('click', () => {
    setPlaying(false)
    showFrame(index - 1)
  })
  nextBtn.addEventListener('click', () => {
    setPlaying(false)
    showFrame(index + 1)
  })
  scrub.addEventListener('input', () => {
    setPlaying(false)
    showFrame(Number(scrub.value))
  })
  speedSel.addEventListener('change', () => playing && setPlaying(true))
  opacity.addEventListener('input', () => {
    if (map?.getLayer(FRAME_LAYER)) map.setPaintProperty(FRAME_LAYER, 'raster-opacity', Number(opacity.value))
  })
  document.addEventListener('keydown', (e) => {
    if ((e.target as HTMLElement).tagName === 'INPUT' && (e.target as HTMLInputElement).type === 'text') return
    if (e.code === 'Space') {
      e.preventDefault()
      setPlaying(!playing)
    } else if (e.key === 'ArrowLeft') {
      setPlaying(false)
      showFrame(index - 1)
    } else if (e.key === 'ArrowRight') {
      setPlaying(false)
      showFrame(index + 1)
    }
  })

  setInterval(() => {
    if (document.hidden) return
    const id = radarSelect.value
    if (id) void loadFrames(id, index === frames.length - 1)
  }, REFRESH_MS)
}

void init()
