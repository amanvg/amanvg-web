import * as maplibregl from 'maplibre-gl'
import mapWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url'
import 'maplibre-gl/dist/maplibre-gl.css'
import './style.css'
import { listFrames, listRadars, loadPreview, nearestRadar, type Frame, type Radar } from './api'
import { searchPlaces, type Place } from './geocode'
import { PRODUCT_SCALES, scaleGradient, scalePosition, type ProductId } from './colorbar'
import { FrameLoader } from './frame-loading'
import { FrameBuffer } from './frame-buffer'
import { RadarLayer } from './radar-layer'

const REFRESH_MS = 120_000
const SPEEDS: Record<string, number> = { '0.5': 2400, '1': 1200, '2': 600, '4': 300, '8': 150, '16': 75 } // ms per frame
// Bound the decoded loop to the 40 most recent volumes from the last day.
const MAX_LOOP_FRAMES = 40

const $ = <T extends HTMLElement>(sel: string) => {
  const el = document.querySelector<T>(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}

const mapEl = $('#map')
const productButtons = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-product]'))
const radarSelect = $<HTMLSelectElement>('#radar-select')
const radarSearch = $<HTMLInputElement>('#radar-search')
const radarSuggestions = $<HTMLUListElement>('#radar-suggestions')
const searchBox = $('.search-box')
const stationsBtn = $<HTMLButtonElement>('#toggle-stations')
const stationsLabel = $('#stations-label')
const locateBtn = $<HTMLButtonElement>('#locate')
const playBtn = $<HTMLButtonElement>('#play')
const playLabel = $('#play-label')
const prevBtn = $<HTMLButtonElement>('#prev')
const nextBtn = $<HTMLButtonElement>('#next')
const scrub = $<HTMLInputElement>('#scrub')
const speedSel = $<HTMLSelectElement>('#speed')
const opacity = $<HTMLInputElement>('#opacity')
const timeLabel = $('#time-label')
const frameMeta = $('#frame-meta')
const frameState = $('#frame-state')
const frameCount = $('#frame-count')
const bufferCount = $('#buffer-count')
const preloadStatus = $('#preload-status')
const statusEl = $('#status')
const statusText = $('#status-text')
const retryBtn = $<HTMLButtonElement>('#retry-load')
const colorbar = $('#colorbar')
const colorbarTicks = $('#colorbar-ticks')
const legendLabel = $('#legend-label')
const bannerStation = $('#banner-station')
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

function syncProductControls() {
  for (const button of productButtons) {
    button.setAttribute('aria-pressed', String(button.dataset.product === product))
  }
}

function updateStationBanner(radar: Radar) {
  bannerStation.textContent = `${radar.id} — ${radar.name}`
}

function updateDocumentTitle() {
  const productName = product === 'velocity' ? 'Velocity' : 'Reflectivity'
  const radarId = radarSelect.value
  document.title = `${productName}${radarId ? ` · ${radarId}` : ''} — USA Radar Stations`
}

const WINDOW_HOURS = 24
const RADAR_RANGE_KM = 240
const KM_PER_DEGREE_LATITUDE = 111.32
let radars: Radar[] = []
let frames: Frame[] = []
let index = 0
let playing = false
let timer: ReturnType<typeof setInterval> | null = null
let map: maplibregl.Map | null = null
let radarLayer: RadarLayer | null = null
let stationsVisible = false
let scrubbing = false
let detailTimer: number | undefined
const buffer = new FrameBuffer(loadPreview, presentFrame)
const localTime = new Intl.DateTimeFormat([], { hour: '2-digit', minute: '2-digit' })

function formatLocalTime(when: Date) {
  const parts = localTime.formatToParts(when)
  const time = parts
    .filter((part) => part.type !== 'dayPeriod')
    .map((part) => part.value)
    .join('')
    .trim()
  const period = parts.find((part) => part.type === 'dayPeriod')?.value ?? ''
  return { time, period }
}
const stationMarkers = new Map<string, maplibregl.Marker>()

/// Slippy-tile template for `frame` (product + radar + time are baked
/// in; MapLibre substitutes {z}/{x}/{y}).
function tileTemplate(frame: Frame): string {
  return `${import.meta.env.VITE_API_BASE ?? ''}/tiles/${frame.product}/${frame.radar}/{z}/{x}/{y}.png?time=${encodeURIComponent(frame.time)}`
}

/// The one and only basemap: Esri World Dark Gray Canvas (free, key-less).
/// Its muted base keeps the radar colors and the site's dark theme in
/// balance. The separate reference layer keeps town names and state/country
/// labels visible without making the land bright again. CARTO's
/// basemaps.cartocdn.com used to be key-less but now serves dimmed
/// "API KEY REQUIRED" watermark tiles without a key, so don't use it.
/// Note Esri's tile order is {z}/{y}/{x}, not XYZ's {z}/{x}/{y}.
const BASEMAP_ATTRIBUTION = 'Tiles © Esri — Sources: Esri, HERE, Garmin, OpenStreetMap contributors, and the GIS user community'

function basemapStyle(): maplibregl.StyleSpecification {
  return {
    version: 8,
    sources: {
      basemap: {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        attribution: BASEMAP_ATTRIBUTION,
        maxzoom: 19,
      },
      'basemap-reference': {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}'],
        tileSize: 256,
        attribution: BASEMAP_ATTRIBUTION,
        maxzoom: 19,
      },
    },
    layers: [
      { id: 'basemap', type: 'raster', source: 'basemap' },
      { id: 'basemap-reference', type: 'raster', source: 'basemap-reference' },
    ],
  }
}

/// Re-add radar/marker overlays after a `setStyle()` wiped them, if we
/// have the data to draw. Called from the map's `style.load` handler.
function restoreOverlays() {
  if (!map) return
  const radar = radars.find((r) => r.id === radarSelect.value) ?? radars[0]
  if (radar) setSiteOverlay(radar)
  presentFrame()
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

let retryLoad: (() => void) | null = null
function setStatus(msg: string | null, retry = false) {
  if (!msg) retryLoad = null
  statusEl.classList.toggle('empty', !msg)
  if (msg) statusText.textContent = msg
  retryBtn.hidden = !msg || !retry || !retryLoad
}

let siteDotMarker: maplibregl.Marker | null = null
let rangeRingMarker: maplibregl.Marker | null = null
let rangeRingSvg: SVGSVGElement | null = null
let rangeRingCircle: SVGCircleElement | null = null
let ringRadar: Radar | null = null
let userLocationMarker: maplibregl.Marker | null = null
let searchLocationMarker: maplibregl.Marker | null = null

function createLocationPin(label: string, className: string) {
  const pin = document.createElement('div')
  pin.className = className
  pin.setAttribute('role', 'img')
  pin.setAttribute('aria-label', label)
  pin.title = label
  pin.innerHTML = `
    <svg viewBox="0 0 32 40" aria-hidden="true">
      <path d="M16 2C8.3 2 2 8.3 2 16c0 10.5 14 22 14 22s14-11.5 14-22C30 8.3 23.7 2 16 2Z" fill="#2563eb" stroke="#fff" stroke-width="2" />
      <circle cx="16" cy="16" r="5" fill="#fff" />
    </svg>`
  return pin
}

function setLocationMarker(
  marker: maplibregl.Marker | null,
  latitude: number,
  longitude: number,
  label: string,
  className: string,
): maplibregl.Marker | null {
  if (!map) return marker
  if (marker) {
    marker.setLngLat([longitude, latitude])
    marker.getElement().setAttribute('aria-label', label)
    marker.getElement().title = label
    return marker
  }
  return new maplibregl.Marker({ element: createLocationPin(label, className), anchor: 'bottom' })
    .setLngLat([longitude, latitude])
    .addTo(map)
}

function showUserLocation(latitude: number, longitude: number) {
  userLocationMarker = setLocationMarker(
    userLocationMarker, latitude, longitude, 'Your location', 'user-location-pin',
  )
}

function showSearchLocation(place: Place) {
  searchLocationMarker = setLocationMarker(
    searchLocationMarker, place.lat, place.lon, `Searched location: ${place.label}`, 'search-location-pin',
  )
}

/// Red dot + dashed 240 km range ring for the selected site, as DOM
/// markers so they always paint above the radar raster (GeoJSON
/// layers kept ending up underneath the echo at the site).
function setSiteOverlay(radar: Radar) {
  if (!map) return
  ringRadar = radar
  if (!siteDotMarker) {
    const dot = document.createElement('div')
    dot.className = 'site-dot'
    siteDotMarker = new maplibregl.Marker({ element: dot, anchor: 'center' })
      .setLngLat([radar.lon, radar.lat]).addTo(map)
  } else {
    siteDotMarker.setLngLat([radar.lon, radar.lat])
  }
  if (!rangeRingMarker) {
    const el = document.createElement('div')
    el.className = 'range-ring'
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    const circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
    circle.setAttribute('fill', 'none')
    circle.setAttribute('stroke', '#475569')
    circle.setAttribute('stroke-width', '2')
    circle.setAttribute('stroke-dasharray', '6 6')
    circle.setAttribute('opacity', '0.9')
    svg.append(circle)
    el.append(svg)
    rangeRingSvg = svg
    rangeRingCircle = circle
    rangeRingMarker = new maplibregl.Marker({ element: el, anchor: 'center' })
      .setLngLat([radar.lon, radar.lat]).addTo(map)
  } else {
    rangeRingMarker.setLngLat([radar.lon, radar.lat])
  }
  updateRangeRingSize()
}

/// Resize the SVG ring to 240 km in screen pixels for the current
/// zoom (called on station change and every map move/zoom).
function updateRangeRingSize() {
  if (!map || !ringRadar || !rangeRingSvg || !rangeRingCircle) return
  const p0 = map.project([ringRadar.lon, ringRadar.lat])
  const p1 = map.project([ringRadar.lon, ringRadar.lat + RADAR_RANGE_KM / KM_PER_DEGREE_LATITUDE])
  const r = Math.max(1, Math.round(Math.abs(p1.y - p0.y)))
  rangeRingSvg.setAttribute('width', String(r * 2))
  rangeRingSvg.setAttribute('height', String(r * 2))
  rangeRingSvg.setAttribute('viewBox', `${-r} ${-r} ${r * 2} ${r * 2}`)
  rangeRingCircle.setAttribute('r', String(r))
}

function cancelDetail() {
  window.clearTimeout(detailTimer)
  detailTimer = undefined
}

// Leave the selected image on screen while its native tiles load. Nothing
// in this path runs per pointer move, playback tick or background completion.
function scheduleDetail() {
  if (!radarLayer || scrubbing || playing || map?.isMoving() || detailTimer !== undefined) return
  if (buffer.nearest(index)?.index !== index) return
  detailTimer = window.setTimeout(() => {
    detailTimer = undefined
    radarLayer?.sharpen(tileTemplate(frames[index]))
  }, 150)
}

function presentFrame() {
  if (!frames.length) return
  const match = buffer.nearest(index)
  const failed = buffer.hasFailed(index)
  const exact = match?.index === index
  // The counter and thumb are the request; the timestamp always describes
  // the image on screen, even on a partially buffered station.
  if (match && radarLayer) {
    radarLayer.show(match.preview)
    const frame = frames[match.index]
    const when = new Date(frame.time)
    timeLabel.dataset.time = frame.time
    const { time, period } = formatLocalTime(when)
    const latest = match.index === frames.length - 1
    timeLabel.textContent = time
    frameState.textContent = latest ? 'Latest' : `Frame ${match.index + 1}`
    frameMeta.textContent = `${period ? `${period} local • ` : 'Local • '}${when.toISOString().slice(0, 19).replace('T', ' ')} UTC`
  } else {
    radarLayer?.clear()
    delete timeLabel.dataset.time
    timeLabel.textContent = '—'
    frameState.textContent = '—'
    frameMeta.textContent = ''
  }
  preloadStatus.dataset.ready = String(buffer.ready === frames.length)
  if (!exact) {
    const shown = match ? `Showing ${match.index + 1} · ` : ''
    preloadStatus.textContent = shown + (failed ? `${index + 1} unavailable` : `Loading ${index + 1}…`)
  } else if (buffer.ready + buffer.failures < frames.length) {
    preloadStatus.textContent = `Buffered ${buffer.ready} / ${frames.length}`
  } else {
    preloadStatus.textContent = buffer.failures ? `${buffer.failures} unavailable` : ''
  }
  bufferCount.textContent = `${buffer.ready + buffer.failures} of ${frames.length}`
  if (exact) scheduleDetail()
}

function showFrame(i: number) {
  if (!frames.length) return
  cancelDetail()
  index = Math.max(0, Math.min(i, frames.length - 1))
  if (scrub.valueAsNumber !== index) scrub.valueAsNumber = index
  frameCount.textContent = `${index + 1} / ${frames.length}`
  scrub.setAttribute('aria-valuetext', `Frame ${index + 1} of ${frames.length}, ${frames[index].time}`)
  buffer.select(index)
  presentFrame()
}

function setPlaying(value: boolean) {
  playing = value && frames.length > 1
  playBtn.dataset.playing = String(playing)
  playLabel.textContent = playing ? 'Pause' : 'Play'
  playBtn.setAttribute('aria-label', playing ? 'Pause loop' : 'Play loop')
  playBtn.setAttribute('aria-pressed', String(playing))
  if (timer) clearInterval(timer)
  timer = null
  if (playing) {
    cancelDetail()
    timer = setInterval(() => {
      if (!buffer.hasFailed(index) && buffer.nearest(index)?.index !== index) return
      const next = buffer.nextForPlayback(index)
      if (next === null) setPlaying(false)
      else if (next !== index) showFrame(next)
    }, SPEEDS[speedSel.value] ?? 1200)
  } else {
    scheduleDetail()
  }
}

// Key of the frames currently on the map (`radar|product|hours`).
// `null` while nothing is displayed. A load for a different key must
// never leave the previous station's echoes on screen under the new
// label (the KOKX -> KDIX bug), so `onStart` clears immediately;
// a refresh of the same key keeps its frames until fresh ones arrive.
let displayedKey: string | null = null
// Whether playback was running when the current load started, so a
// station switch can resume it instead of always pausing. Read in
// onSuccess, after clearDisplayedFrames() has stopped the timer.
let resumePlaying = false

function clearDisplayedFrames() {
  scrubbing = false
  cancelDetail()
  radarLayer?.clear()
  frames = []
  index = 0
  buffer.setWindow(frames, index)
  displayedKey = null
  timeLabel.textContent = '—'
  frameState.textContent = '—'
  frameMeta.textContent = ''
  bufferCount.textContent = '– of –'
  delete timeLabel.dataset.time
  preloadStatus.textContent = ''
  preloadStatus.dataset.ready = 'false'
  frameCount.textContent = '– / –'
  scrub.disabled = true
  scrub.max = '0'
  scrub.value = '0'
  scrub.removeAttribute('aria-valuetext')
  setPlaying(false)
}

const frameLoader = new FrameLoader<Frame[]>(
  (key, signal) => {
    const [radarId, frameProduct, hours] = key.split('|')
    return listFrames(radarId, frameProduct, { hours: Number(hours), limit: MAX_LOOP_FRAMES, preview: true }, signal)
  },
  {
    onStart: (key) => {
      const radarId = key.split('|')[0]
      if (key !== displayedKey) {
        resumePlaying = playing || resumePlaying
        clearDisplayedFrames()
        setStatus(`Loading frames for ${radarId}…`)
      }
    },
    onSuccess: (key, next) => {
      if (next.length === 0) {
        handleFrameLoadError(key, new Error('no volumes returned'))
        return
      }
      const wasPlaying = resumePlaying
      resumePlaying = false
      // Capture the current timestamp before replacing `frames`, so a
      // refresh of the same key keeps the same volume selected. After
      // a station change `frames` was cleared, so this picks latest.
      const prevTime = frames[index]?.time
      frames = next
      const keepIndex = prevTime ? next.findIndex((f) => f.time === prevTime) : -1
      index = keepIndex === -1 ? next.length - 1 : keepIndex
      scrub.max = String(next.length - 1)
      scrub.disabled = next.length < 2
      buffer.setWindow(frames, index)
      displayedKey = key
      setStatus(null)
      showFrame(index)
      if (wasPlaying) setPlaying(true)
    },
    onError: (key, err) => handleFrameLoadError(key, err),
  },
)

function handleFrameLoadError(key: string, err: Error) {
  const radarId = key.split('|')[0]
  resumePlaying = false
  retryLoad = () => { void frameLoader.load(key) }
  setStatus(`Couldn't load frames for ${radarId}: ${err.message}`, true)
  setPlaying(false)
}

function loadFrames(radarId: string) {
  void frameLoader.load(`${radarId}|${product}|${WINDOW_HOURS}`)
}

/// Fit the range ring to the available viewport instead of relying on a
/// fixed zoom, which leaves the ring too small on large screens.
function fitRadarRange(radar: Radar) {
  if (!map) return
  const latDelta = RADAR_RANGE_KM / KM_PER_DEGREE_LATITUDE
  const lonDelta = latDelta / Math.max(Math.cos(radar.lat * Math.PI / 180), 0.01)
  const container = map.getContainer()
  const padding = Math.min(container.clientWidth, container.clientHeight) * 0.08
  map.fitBounds(
    [
      [radar.lon - lonDelta, radar.lat - latDelta],
      [radar.lon + lonDelta, radar.lat + latDelta],
    ],
    { padding, duration: 500 },
  )
}

function selectRadar(id: string, fly = true) {
  const radar = radars.find((r) => r.id === id)
  if (!radar) return
  radarSelect.value = id
  updateStationBanner(radar)
  updateDocumentTitle()
  const params = new URLSearchParams(location.search)
  params.set('radar', id)
  history.replaceState(null, '', `${location.pathname}?${params}`)
  loadFrames(id)
  if (fly) fitRadarRange(radar)
  setSiteOverlay(radar)
  updateStationButtonsActive()
}

/// Location search: geocode place suggestions, then choose the nearest
/// radar to the selected place. Enter/click selects a suggestion; if Enter
/// is pressed before suggestions arrive, the first geocoding result is used.
let suggestionMatches: Place[] = []
let suggestionActive = -1
let searchDebounce: ReturnType<typeof setTimeout> | null = null
let searchController: AbortController | null = null
let searchVersion = 0

function closeRadarSuggestions() {
  radarSuggestions.hidden = true
  radarSuggestions.replaceChildren()
  radarSearch.setAttribute('aria-expanded', 'false')
  radarSearch.setAttribute('aria-activedescendant', '')
  suggestionMatches = []
  suggestionActive = -1
}

function cancelLocationSearch() {
  if (searchDebounce !== null) {
    clearTimeout(searchDebounce)
    searchDebounce = null
  }
  searchController?.abort()
  searchController = null
  searchVersion += 1
}

function showSearchMessage(message: string) {
  suggestionMatches = []
  suggestionActive = -1
  radarSuggestions.replaceChildren()
  const li = document.createElement('li')
  li.className = 'no-results'
  li.textContent = message
  radarSuggestions.append(li)
  radarSuggestions.hidden = false
  radarSearch.setAttribute('aria-expanded', 'true')
  radarSearch.setAttribute('aria-activedescendant', '')
}

function highlightSuggestion(next: number) {
  if (!suggestionMatches.length) return
  suggestionActive = Math.max(0, Math.min(next, suggestionMatches.length - 1))
  const items = radarSuggestions.children
  for (let i = 0; i < items.length; i++) {
    const li = items[i] as HTMLLIElement
    const active = i === suggestionActive
    li.classList.toggle('active', active)
    li.setAttribute('aria-selected', String(active))
  }
  const activeEl = items[suggestionActive] as HTMLElement | undefined
  if (activeEl) {
    radarSearch.setAttribute('aria-activedescendant', activeEl.id)
    activeEl.scrollIntoView({ block: 'nearest' })
  }
}

function showLocationSuggestions(places: Place[]) {
  if (!places.length) {
    showSearchMessage('No locations found')
    return
  }
  suggestionMatches = places
  radarSuggestions.replaceChildren()
  places.forEach((place, index) => {
    const li = document.createElement('li')
    li.id = `suggestion-${index}`
    li.role = 'option'
    li.setAttribute('aria-selected', 'false')
    li.textContent = place.label
    li.addEventListener('click', () => { void chooseSuggestion(place) })
    li.addEventListener('mouseenter', () => highlightSuggestion(index))
    radarSuggestions.append(li)
  })
  radarSuggestions.hidden = false
  radarSearch.setAttribute('aria-expanded', 'true')
  highlightSuggestion(0)
}

async function runLocationSearch(query: string, selectFirst = false) {
  const version = ++searchVersion
  searchController?.abort()
  const controller = new AbortController()
  searchController = controller
  try {
    const places = await searchPlaces(query, controller.signal)
    if (version !== searchVersion || controller.signal.aborted) return
    if (selectFirst) {
      if (places.length) await chooseSuggestion(places[0])
      else showSearchMessage('No locations found')
    } else {
      showLocationSuggestions(places)
    }
  } catch (err) {
    if (version !== searchVersion || controller.signal.aborted) return
    showSearchMessage(`Location search failed: ${err instanceof Error ? err.message : err}`)
  } finally {
    if (searchController === controller) searchController = null
  }
}

function openRadarSuggestions() {
  cancelLocationSearch()
  const query = radarSearch.value.trim()
  if (query.length < 2) {
    closeRadarSuggestions()
    return
  }
  showSearchMessage('Searching…')
  searchDebounce = setTimeout(() => {
    searchDebounce = null
    void runLocationSearch(query)
  }, 400)
}

async function chooseSuggestion(place: Place) {
  cancelLocationSearch()
  closeRadarSuggestions()
  radarSearch.value = ''
  radarSearch.blur()
  showSearchLocation(place)
  setStatus(`Finding nearest radar to ${place.label}…`)
  try {
    const [nearest] = await nearestRadar(place.lat, place.lon)
    if (!nearest) {
      setStatus('No radar stations available for that location.')
      return
    }
    selectRadar(nearest.id)
  } catch (err) {
    setStatus(`Nearest-radar lookup failed: ${err instanceof Error ? err.message : err}`)
  }
}

async function init() {
  syncProductControls()
  renderLegend(product)
  const initial = new URLSearchParams(location.search).get('radar') ?? 'KDDC'
  try {
    radars = await listRadars()
  } catch (err) {
    setStatus(`Couldn't load radar list: ${err instanceof Error ? err.message : err}. Is radard running? (cargo run -- serve)`)
    return
  }
  const initialRadar = radars.find((r) => r.id === initial) ?? radars[0]
  if (!initialRadar) {
    setStatus('No radar stations available.')
    return
  }

  for (const r of radars) {
    const opt = document.createElement('option')
    opt.value = r.id
    opt.textContent = `${r.id} — ${r.name}`
    radarSelect.append(opt)
  }
  radarSelect.value = initialRadar.id
  updateStationBanner(initialRadar)
  updateDocumentTitle()

  // Let Vite serve the worker from its own bundle, not the optimized dependency directory.
  maplibregl.setWorkerUrl(mapWorkerUrl)
  map = new maplibregl.Map({
    container: mapEl,
    style: basemapStyle(),
    center: [initialRadar.lon, initialRadar.lat],
    zoom: 6,
  })
  map.addControl(new maplibregl.NavigationControl(), 'top-right')
  map.addControl(new maplibregl.ScaleControl(), 'bottom-right')
  // The range-ring SVG is sized in screen pixels; keep it tracking zoom.
  map.on('move', updateRangeRingSize)
  map.on('movestart', () => {
    cancelDetail()
    radarLayer?.dropDetail()
  })
  map.on('moveend', () => {
    if (stationsVisible) refreshStationButtons()
    scheduleDetail()
  })
  map.once('style.load', () => {
    if (!map) return
    radarLayer = new RadarLayer(map, Number(opacity.value))
    restoreOverlays()
  })
  // Start fetching in parallel, but never touch a source before style.load.
  loadFrames(radarSelect.value)

  radarSelect.addEventListener('change', () => selectRadar(radarSelect.value))
  for (const button of productButtons) {
    button.addEventListener('click', () => {
      const nextProduct = button.dataset.product as ProductId
      if (nextProduct === product) return
      product = nextProduct
      syncProductControls()
      const params = new URLSearchParams(location.search)
      params.set('product', product)
      history.replaceState(null, '', `${location.pathname}?${params}`)
      renderLegend(product)
      updateDocumentTitle()
      setPlaying(false)
      if (radarSelect.value) loadFrames(radarSelect.value)
    })
  }
  radarSearch.addEventListener('focus', openRadarSuggestions)
  radarSearch.addEventListener('input', openRadarSuggestions)
  radarSearch.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      cancelLocationSearch()
      closeRadarSuggestions()
      return
    }
    if (e.key === 'Enter') {
      e.preventDefault()
      const query = radarSearch.value.trim()
      const pick = suggestionMatches[suggestionActive] ?? suggestionMatches[0]
      if (pick) {
        void chooseSuggestion(pick)
      } else if (query) {
        cancelLocationSearch()
        closeRadarSuggestions()
        void runLocationSearch(query, true)
      }
      return
    }
    if (radarSuggestions.hidden) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      highlightSuggestion(suggestionActive + 1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      highlightSuggestion(suggestionActive - 1)
    }
  })
  document.addEventListener('pointerdown', (e) => {
    if (!searchBox.contains(e.target as Node)) {
      cancelLocationSearch()
      closeRadarSuggestions()
    }
  })
  stationsBtn.addEventListener('click', () => {
    stationsVisible = !stationsVisible
    stationsBtn.setAttribute('aria-pressed', String(stationsVisible))
    stationsLabel.textContent = stationsVisible ? 'Hide radar buttons' : 'Show radar buttons'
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
        const { latitude, longitude } = pos.coords
        showUserLocation(latitude, longitude)
        try {
          const [nearest] = await nearestRadar(latitude, longitude)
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
  retryBtn.addEventListener('click', () => { retryLoad?.() })
  playBtn.addEventListener('click', () => setPlaying(!playing))
  prevBtn.addEventListener('click', () => {
    setPlaying(false)
    showFrame(index - 1)
  })
  nextBtn.addEventListener('click', () => {
    setPlaying(false)
    showFrame(index + 1)
  })
  // The range already handles mouse, touch and keyboard input. Update its
  // bitmap synchronously; only the higher resolution refinement is delayed.
  scrub.addEventListener('pointerdown', () => {
    scrubbing = true
    cancelDetail()
    if (playing) setPlaying(false)
  })
  scrub.addEventListener('input', () => {
    if (playing) setPlaying(false)
    showFrame(scrub.valueAsNumber)
  })
  const settleScrub = () => {
    if (!scrubbing) return
    scrubbing = false
    scheduleDetail()
  }
  scrub.addEventListener('change', settleScrub)
  window.addEventListener('pointerup', settleScrub)
  window.addEventListener('pointercancel', settleScrub)
  window.addEventListener('blur', settleScrub)
  speedSel.addEventListener('change', () => playing && setPlaying(true))
  opacity.addEventListener('input', () => radarLayer?.setOpacity(Number(opacity.value)))
  document.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return
    if (e.code === 'Space' && e.target instanceof HTMLButtonElement) return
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
    if (document.hidden || scrubbing) return
    const id = radarSelect.value
    if (id) loadFrames(id)
  }, REFRESH_MS)
}

// Offline shell (manifest + service worker) in production builds only;
// dev relies on Vite's proxy and a live backend.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js')
}

void init()
