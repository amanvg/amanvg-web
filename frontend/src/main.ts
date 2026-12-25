import * as maplibregl from 'maplibre-gl'
import type { FeatureCollection } from 'geojson'
import 'maplibre-gl/dist/maplibre-gl.css'
import './style.css'
import { listFrames, listRadars, nearestRadar, type Frame, type Radar } from './api'
import { PRODUCT_SCALES, scaleGradient, scalePosition, type ProductId } from './colorbar'

const FRAME_SOURCE = 'radar-frame'
const FRAME_LAYER = 'radar-frame-layer'
const MARKER_SOURCE = 'radar-site'
const MARKER_LAYER = 'radar-site-marker'
const REFRESH_MS = 120_000
const SPEEDS: Record<string, number> = { '0.5': 2400, '1': 1200, '2': 600, '4': 300, '8': 150, '16': 75 } // ms per frame

const $ = <T extends HTMLElement>(sel: string) => {
  const el = document.querySelector<T>(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}

const mapEl = $('#map')
const productSelect = $<HTMLSelectElement>('#product-select')
const radarSelect = $<HTMLSelectElement>('#radar-select')
const radarSearch = $<HTMLInputElement>('#radar-search')
const stationsBtn = $<HTMLButtonElement>('#toggle-stations')
const locateBtn = $<HTMLButtonElement>('#locate')
const playBtn = $<HTMLButtonElement>('#play')
const prevBtn = $<HTMLButtonElement>('#prev')
const nextBtn = $<HTMLButtonElement>('#next')
const scrub = $<HTMLInputElement>('#scrub')
const speedSel = $<HTMLSelectElement>('#speed')
const windowSelect = $<HTMLSelectElement>('#window-select')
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
let windowHours: number = [1, 6, 24].includes(Number(new URLSearchParams(location.search).get('hours')))
  ? Number(new URLSearchParams(location.search).get('hours'))
  : 24
let radars: Radar[] = []
let frames: Frame[] = []
let index = 0
let playing = false
let timer: ReturnType<typeof setInterval> | null = null
let map: maplibregl.Map | null = null
let currentTiles: string | null = null
let stationsVisible = false
const stationMarkers = new Map<string, maplibregl.Marker>()

/// Slippy-tile template for `frame` (product + radar + time are baked
/// in; MapLibre substitutes {z}/{x}/{y}).
function tileTemplate(frame: Frame): string {
  return `${import.meta.env.VITE_API_BASE ?? ''}/tiles/${frame.product}/${frame.radar}/{z}/{x}/{y}.png?time=${encodeURIComponent(frame.time)}`
}

/// The one and only basemap: Esri World Dark Gray (free, key-less).
/// Radar colors read far better on near-black land, and there is no
/// light mode. CARTO's basemaps.cartocdn.com used to be key-less but
/// now serves dimmed "API KEY REQUIRED" watermark tiles without a
/// key, so don't use it. Note Esri's tile order is {z}/{y}/{x},
/// not XYZ's {z}/{x}/{y}.
function basemapStyle(): maplibregl.StyleSpecification {
  return {
    version: 8,
    sources: {
      basemap: {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        attribution: 'Tiles © Esri — Source: Esri, HERE, Garmin, FAO, NOAA, USGS, NGA, CartoDB',
        maxzoom: 19,
      },
    },
    layers: [{ id: 'basemap', type: 'raster', source: 'basemap' }],
  }
}

/// Re-add radar/marker overlays after a `setStyle()` wiped them, if we
/// have the data to draw. Called from the map's `style.load` handler.
function restoreOverlays() {
  if (!map) return
  const radar = radars.find((r) => r.id === radarSelect.value) ?? radars[0]
  if (radar) setRadarMarker(radar)
  if (frames.length) {
    currentTiles = null
    showFrame(index)
  }
  refreshStationButtons()
}

/// On-map radar-station buttons (RadarScope's "Show/Hide Radar
/// Buttons" next to "Use My Location"): one map-anchored button per
/// site in the current viewport. Additive to the dropdown/search —
/// those still own deep-linking and keyboard use. Clicking a button
/// selects that radar and flies to it. The active site is highlighted.
/// Status dots use /api/radars `status` ("unknown" unless probed),
/// so no expensive liveness probe is run just to show the buttons.
function refreshStationButtons() {
  for (const marker of stationMarkers.values()) marker.remove()
  stationMarkers.clear()
  if (!map || !stationsVisible) return
  const bounds = map.getBounds()
  for (const radar of radars) {
    if (radar.lon < bounds.getWest() || radar.lon > bounds.getEast() ||
        radar.lat < bounds.getSouth() || radar.lat > bounds.getNorth()) continue
    const el = document.createElement('button')
    el.type = 'button'
    el.className = 'radar-btn'
    el.dataset.radarId = radar.id
    el.title = `${radar.id} — ${radar.name}`
    el.setAttribute('aria-label', `Select radar ${radar.id}, ${radar.name}`)
    const dot = document.createElement('span')
    dot.className = `station-status ${radar.status}`
    el.append(dot, radar.id)
    el.addEventListener('click', () => selectRadar(radar.id))
    stationMarkers.set(radar.id, new maplibregl.Marker({ element: el, anchor: 'center' })
      .setLngLat([radar.lon, radar.lat]).addTo(map))
  }
  updateStationButtonsActive()
}

function updateStationButtonsActive() {
  for (const [id, marker] of stationMarkers) {
    marker.getElement().classList.toggle('active', id === radarSelect.value)
  }
}

function setStatus(msg: string | null) {
  statusEl.hidden = !msg
  if (msg) statusEl.textContent = msg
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
  const template = tileTemplate(frame)
  scrub.value = String(index)
  scrub.max = String(frames.length - 1)
  frameCount.textContent = `${index + 1} / ${frames.length}`
  const when = new Date(frame.time)
  timeLabel.textContent =
    `${when.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} local` +
    ` · ${when.toISOString().replace('T', ' ').replace(/:\d\dZ$/, ' UTC')}` +
    (index === frames.length - 1 ? ' · LATEST' : '')
  if (announce && map && currentTiles !== template) {
    currentTiles = template
    const source = map.getSource(FRAME_SOURCE) as maplibregl.RasterTileSource | undefined
    if (source) {
      source.setTiles([template])
      map.triggerRepaint()
    } else {
      map.addSource(FRAME_SOURCE, {
        type: 'raster',
        tiles: [template],
        tileSize: 256,
        minzoom: 0,
        maxzoom: 19,
      })
      map.addLayer({
        id: FRAME_LAYER,
        type: 'raster',
        source: FRAME_SOURCE,
        paint: { 'raster-opacity': Number(opacity.value), 'raster-resampling': 'linear' },
      })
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

let framesRequest: string | null = null
async function loadFrames(radarId: string, keepLatest = true) {
  // Coalesce: a cold first load can take a while, and the 2-minute
  // refresh tick (or a re-select) must not fire a duplicate request
  // for the same site/product/window while one is in flight.
  const requestKey = `${radarId}|${product}|${windowHours}`
  if (framesRequest === requestKey) return
  framesRequest = requestKey
  try {
    await loadFramesInner(radarId, keepLatest)
  } finally {
    if (framesRequest === requestKey) framesRequest = null
  }
}

async function loadFramesInner(radarId: string, keepLatest = true) {
  setStatus(`Loading ${product} frames for ${radarId}…`)
  try {
    const next = await listFrames(radarId, product, { hours: windowHours })
    if (next.length === 0) throw new Error('no volumes returned')
    const wasPlaying = playing
    // Capture the current timestamp before replacing `frames`, so a
    // refresh can keep the same volume selected (see below).
    const prevTime = frames[index]?.time
    frames = next
    const keepIndex = prevTime ? next.findIndex((f) => f.time === prevTime) : -1
    showFrame(keepLatest && keepIndex === -1 ? next.length - 1 : Math.max(0, keepIndex), false)
    // Re-show with the image update (showFrame above skipped it).
    currentTiles = null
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
  updateStationButtonsActive()
  loadFrames(id)
}

async function init() {
  productSelect.value = product
  windowSelect.value = String(windowHours)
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
    style: basemapStyle(),
    center: [-98.4, 37.4], // Dodge City, KS (KDDC)
    zoom: 6,
  })
  map.addControl(new maplibregl.NavigationControl(), 'top-right')
  map.addControl(new maplibregl.ScaleControl(), 'bottom-right')
  // Station buttons are viewport-culled; re-derive them as the view pans/zooms.
  map.on('moveend', () => { if (stationsVisible) refreshStationButtons() })
  let initialLoad = true
  map.on('style.load', () => {
    // First load: position on the requested radar and fetch frames.
    if (initialLoad) {
      initialLoad = false
      const radar = radars.find((r) => r.id === radarSelect.value) ?? radars[0]
      if (radar && initial !== 'KDDC') map?.flyTo({ center: [radar.lon, radar.lat], zoom: 6, essential: true })
      loadFrames(radarSelect.value)
    }
    restoreOverlays()
  })

  windowSelect.addEventListener('change', () => {
    windowHours = Number(windowSelect.value)
    const params = new URLSearchParams(location.search)
    params.set('hours', String(windowHours))
    history.replaceState(null, '', `${location.pathname}?${params}`)
    setPlaying(false)
    currentTiles = null
    if (radarSelect.value) loadFrames(radarSelect.value)
  })
  radarSelect.addEventListener('change', () => selectRadar(radarSelect.value))
  productSelect.addEventListener('change', () => {
    product = productSelect.value as ProductId
    const params = new URLSearchParams(location.search)
    params.set('product', product)
    history.replaceState(null, '', `${location.pathname}?${params}`)
    renderLegend(product)
    setPlaying(false)
    currentTiles = null // force a fresh tile template for the new product
    if (radarSelect.value) loadFrames(radarSelect.value)
  })
  radarSearch.addEventListener('input', () => {
    const q = radarSearch.value.trim().toUpperCase()
    for (const opt of radarSelect.options) {
      const r = radars.find((x) => x.id === opt.value)
      opt.hidden = !!q && !opt.value.includes(q) && !(r?.name.toUpperCase().includes(q) ?? false)
    }
  })
  stationsBtn.addEventListener('click', () => {
    stationsVisible = !stationsVisible
    stationsBtn.setAttribute('aria-pressed', String(stationsVisible))
    stationsBtn.textContent = stationsVisible ? 'Hide radar buttons' : 'Show radar buttons'
    refreshStationButtons()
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

// Offline shell (manifest + service worker) in production builds only;
// dev relies on Vite's proxy and a live backend.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js')
}

void init()
