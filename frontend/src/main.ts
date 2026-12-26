import * as maplibregl from 'maplibre-gl'
import 'maplibre-gl/dist/maplibre-gl.css'
import './style.css'
import { listFrames, listRadars, nearestRadar, type Frame, type Radar } from './api'
import { PRODUCT_SCALES, scaleGradient, scalePosition, type ProductId } from './colorbar'
import { FrameLoader } from './frame-loading'
import { TilePrefetcher, tilesForView, type LatLonBounds, type TileCoord } from './tile-prefetch'

const FRAME_SOURCE = 'radar-frame'
const FRAME_LAYER = 'radar-frame-layer'
// Whole-frame PNG shown beneath the slippy tiles while they load, so
// playback never blanks out on a cold frame. Replaced by tiles as
// they arrive; removed with the frame layer on a station change.
const PLACEHOLDER_SOURCE = 'radar-placeholder'
const PLACEHOLDER_LAYER = 'radar-placeholder-layer'
const REFRESH_MS = 120_000
const SPEEDS: Record<string, number> = { '0.5': 2400, '1': 1200, '2': 600, '4': 300, '8': 150, '16': 75 } // ms per frame
// Frames warmed in the direction of travel (nearest first). At 4x
// (300 ms/frame) a cold tile render needs ~1 s of lead; 4 frames
// covers it, and the disk/HTTP caches make the second pass over a
// window instant. Only one frame is warmed in the opposite
// direction, so scrubbing back gets the same lead as playing
// forward — warming just 1 behind made every backward step cold.
const PREFETCH_DIRECTION = 4
const PREFETCH_OPPOSITE = 1
// Loop length, RadarScope-style: the display is the most recent 40
// volumes from a fixed 24 h lookback. The 24 h window used to
// return ~207 frames, which is what made a
// station switch feel like warming a day of weather; 40 frames is
// ~3 h at a 5-minute scan rate and keeps preload, scrubbing and
// the backend warm all bounded by the same number.
const MAX_LOOP_FRAMES = 40

const $ = <T extends HTMLElement>(sel: string) => {
  const el = document.querySelector<T>(sel)
  if (!el) throw new Error(`missing element: ${sel}`)
  return el
}

const mapEl = $('#map')
const productSelect = $<HTMLSelectElement>('#product-select')
const radarSelect = $<HTMLSelectElement>('#radar-select')
const radarSearch = $<HTMLInputElement>('#radar-search')
const radarSuggestions = $<HTMLUListElement>('#radar-suggestions')
const searchBox = $('.search-box')
const stationsBtn = $<HTMLButtonElement>('#toggle-stations')
const locateBtn = $<HTMLButtonElement>('#locate')
const playBtn = $<HTMLButtonElement>('#play')
const prevBtn = $<HTMLButtonElement>('#prev')
const nextBtn = $<HTMLButtonElement>('#next')
const scrub = $<HTMLInputElement>('#scrub')
const speedSel = $<HTMLSelectElement>('#speed')
const opacity = $<HTMLInputElement>('#opacity')
const timeLabel = $('#time-label')
const frameCount = $('#frame-count')
const preloadStatus = $('#preload-status')
const statusEl = $('#status')
const statusText = $('#status-text')
const retryBtn = $<HTMLButtonElement>('#retry-load')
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
// Fixed lookback for frame listings and backend warming. (Was a
// user-selectable 1 h / 6 h / 24 h control; removed, 24 h kept.)
const WINDOW_HOURS = 24
let radars: Radar[] = []
let frames: Frame[] = []
let index = 0
let playing = false
let timer: ReturnType<typeof setInterval> | null = null
let map: maplibregl.Map | null = null
let currentTiles: string | null = null
let stationsVisible = false
const prefetcher = new TilePrefetcher()
const stationMarkers = new Map<string, maplibregl.Marker>()

/// Slippy-tile template for `frame` (product + radar + time are baked
/// in; MapLibre substitutes {z}/{x}/{y}).
function tileTemplate(frame: Frame): string {
  return `${import.meta.env.VITE_API_BASE ?? ''}/tiles/${frame.product}/${frame.radar}/{z}/{x}/{y}.png?time=${encodeURIComponent(frame.time)}`
}

function tileUrl(frame: { product: string; radar: string; time: string }, tile: TileCoord): string {
  return `${import.meta.env.VITE_API_BASE ?? ''}/tiles/${frame.product}/${frame.radar}/${tile.z}/${tile.x}/${tile.y}.png?time=${encodeURIComponent(frame.time)}`
}

let lastPrefetchIndex: number | null = null

/// Warm the viewport tiles for frames around `index`, nearest first
/// in the direction of travel (backwards gets the same lead as
/// forwards). A single batched call supersedes the previous batch's
/// queued requests, so a scrub drag doesn't pile up tiles for frames
/// already skipped past. Prefetching is viewport-scoped, so a pan
/// re-warms for the new view via the `moveend` handler.
function prefetchAround(index: number) {
  // While a flyTo (station change) is still animating, getBounds()
  // is a viewport between the old and new station: prefetching
  // against it enqueues tiles for a view that will never be shown
  // and `seen` marks them done. The moveend handler re-runs this
  // once the fly settles, against the real bounds.
  if (!map || frames.length === 0 || map.isMoving()) return
  const bounds = map.getBounds()
  const view: LatLonBounds = {
    west: bounds.getWest(),
    south: bounds.getSouth(),
    east: bounds.getEast(),
    north: bounds.getNorth(),
  }
  const direction =
    lastPrefetchIndex === null || index === lastPrefetchIndex ? 0 : index < lastPrefetchIndex ? -1 : 1
  lastPrefetchIndex = index
  const offsets: number[] = []
  if (direction === -1) {
    for (let d = 1; d <= PREFETCH_DIRECTION; d++) offsets.push(-d)
    for (let d = 1; d <= PREFETCH_OPPOSITE; d++) offsets.push(d)
  } else if (direction === 1) {
    for (let d = 1; d <= PREFETCH_DIRECTION; d++) offsets.push(d)
    for (let d = 1; d <= PREFETCH_OPPOSITE; d++) offsets.push(-d)
  } else {
    // First show or a pan: warm both ways, nearest first.
    for (let d = 1; d <= PREFETCH_DIRECTION; d++) offsets.push(d, -d)
  }
  const targets = offsets
    .map((d) => (playing ? (index + d + frames.length) % frames.length : index + d))
    .filter((t) => t >= 0 && t < frames.length && t !== index)
  prefetcher.prefetch(targets.map((t) => frames[t]), view, map.getZoom(), tileUrl)
}

/// Preload the whole selected window's viewport tiles, starting at
/// the current frame and wrapping in playback order, so scrubbing
/// anywhere in the window hits only warm caches. Near-frame
/// prefetching still jumps the queue; a pan/zoom re-runs this and
/// only fetches tiles not already seen.
function preloadSlideshow() {
  // Same mid-flight guard as prefetchAround: the moveend handler
  // re-runs this with settled bounds. Without it, a station change
  // preloaded against the old station's viewport (usually zero
  // intersecting tiles), leaving the new station's preload to the
  // moveend alone — and, via the `!progress` check in the poll
  // below, firing the bulk warm immediately instead of deferring.
  if (!map || frames.length === 0 || map.isMoving()) return
  const bounds = map.getBounds()
  const view: LatLonBounds = {
    west: bounds.getWest(),
    south: bounds.getSouth(),
    east: bounds.getEast(),
    north: bounds.getNorth(),
  }
  const ordered = Array.from({ length: frames.length }, (_, k) => frames[(index + k) % frames.length])
  prefetcher.preloadAll(ordered, view, map.getZoom(), tileUrl)
}

/// Bulk whole-frame warming, deferred until the viewport-tile
/// preload has landed (see the progress interval in `init`):
/// firing it at load time made 165 placeholder renders compete
/// with the first frame's tiles for decode/render slots, and the
/// placeholder is only a fallback for frames whose tiles are not
/// warmed yet. `null` while no warm is pending.
let deferredWarm: { radarId: string; deadline: number } | null = null
// Fallback only when no preload job ever started (e.g. the settled
// viewport does not intersect the station at all). A running preload
// on a cold 24 h window takes ~90 s, so the old 20 s deadline fired
// the bulk warm straight into the middle of it.
const WARM_DEFER_MS = 20_000

/// Ask the backend to pre-render every frame in the window's
/// whole-frame PNG (the placeholder size) into its disk cache.
/// Fire-and-forget: placeholders then hit the cache on first show.
function warmBackendFrames(radarId: string) {
  const base = import.meta.env.VITE_API_BASE ?? ''
  void fetch(
    `${base}/api/warm?radar=${encodeURIComponent(radarId)}&product=${encodeURIComponent(product)}&hours=${WINDOW_HOURS}&limit=${MAX_LOOP_FRAMES}&size=512`,
  ).catch(() => { /* warming is a best-effort cache fill */ })
}

/// Tell the backend to stop warming any other station's window.
/// The previous station's warm is fire-and-forget, so without this
/// it keeps decoding/rendering its frames while the new station's
/// tiles are cold. Fire-and-forget: warming is a best-effort fill.
function cancelOtherWarms(radarId: string) {
  const base = import.meta.env.VITE_API_BASE ?? ''
  void fetch(`${base}/api/warm/cancel?radar=${encodeURIComponent(radarId)}`).catch(() => {})
}

/// The one and only basemap: Esri World Street Map (free, key-less).
/// Light like RadarScope's default: roads, town names, state/country
/// labels — the radar echo stays visible because radar tiles are
/// opaque-ish and saturated, not because the land is dark. CARTO's
/// basemaps.cartocdn.com used to be key-less but now serves dimmed
/// "API KEY REQUIRED" watermark tiles without a key, so don't use it.
/// Note Esri's tile order is {z}/{y}/{x}, not XYZ's {z}/{x}/{y}.
function basemapStyle(): maplibregl.StyleSpecification {
  return {
    version: 8,
    sources: {
      basemap: {
        type: 'raster',
        tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}'],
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
  if (radar) setSiteOverlay(radar)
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

let retryLoad: (() => void) | null = null
function setStatus(msg: string | null, retry = false) {
  if (!msg) retryLoad = null
  // `empty` hides the content but keeps the row's height reserved.
  statusEl.classList.toggle('empty', !msg)
  if (msg) statusText.textContent = msg
  retryBtn.hidden = !msg || !retry || !retryLoad
}

let siteDotMarker: maplibregl.Marker | null = null
let rangeRingMarker: maplibregl.Marker | null = null
let rangeRingSvg: SVGSVGElement | null = null
let rangeRingCircle: SVGCircleElement | null = null
let ringRadar: Radar | null = null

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
  const p1 = map.project([ringRadar.lon, ringRadar.lat + 240 / 111.32])
  const r = Math.max(1, Math.round(Math.abs(p1.y - p0.y)))
  rangeRingSvg.setAttribute('width', String(r * 2))
  rangeRingSvg.setAttribute('height', String(r * 2))
  rangeRingSvg.setAttribute('viewBox', `${-r} ${-r} ${r * 2} ${r * 2}`)
  rangeRingCircle.setAttribute('r', String(r))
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
    // The placeholder costs a 512px decode + texture upload on
    // every frame change. Only pay it for frames whose viewport
    // tiles aren't already warmed — on a warmed frame it would
    // just be drawn underneath tiles that arrive instantly, and
    // a stale one from the previous frame must be hidden, not
    // left showing through transparent tile gaps.
    const bounds = map.getBounds()
    const view: LatLonBounds = {
      west: bounds.getWest(),
      south: bounds.getSouth(),
      east: bounds.getEast(),
      north: bounds.getNorth(),
    }
    // No viewport tiles for this frame (view off the sweep's extent):
    // the placeholder would be the only thing drawn, so hide any
    // stale one instead of paying a whole-frame render for it.
    if (tilesForView(frame, view, map.getZoom()).length === 0) {
      hidePlaceholder()
    } else if (prefetcher.isFrameWarmed(frame, view, map.getZoom(), tileUrl)) {
      hidePlaceholder()
    } else {
      showPlaceholder(frame)
    }
    const source = map.getSource(FRAME_SOURCE) as maplibregl.RasterTileSource | undefined
    if (source) {
      source.setTiles([template]) // setTiles re-renders the map itself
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
        paint: {
          'raster-opacity': Number(opacity.value),
          'raster-resampling': 'linear',
          // Default is 300 ms: at 4x playback every frame would
          // be mid-fade, compositing old and new tiles together.
          'raster-fade-duration': 0,
        },
      })
    }
  }
  if (map) prefetchAround(index)
}

/// Show the whole-frame PNG (512px, behind the tiles) for `frame`
/// under its bounds, so a cold frame renders instantly instead of
/// waiting on its first tile. `raster-fade-duration: 0` keeps the
/// swap from flashing when the tiles take over.
function hidePlaceholder() {
  if (map?.getLayer(PLACEHOLDER_LAYER)) {
    map.setLayoutProperty(PLACEHOLDER_LAYER, 'visibility', 'none')
  }
}

function showPlaceholder(frame: Frame) {
  if (!map) return
  if (map.getLayer(PLACEHOLDER_LAYER)) {
    map.setLayoutProperty(PLACEHOLDER_LAYER, 'visibility', 'visible')
  }
  const { west, south, east, north } = frame.bounds
  const coordinates: maplibregl.Coordinates = [
    [west, north],
    [east, north],
    [east, south],
    [west, south],
  ]
  const url = `${frame.url}${frame.url.includes('?') ? '&' : '?'}size=512`
  const source = map.getSource(PLACEHOLDER_SOURCE) as maplibregl.ImageSource | undefined
  if (source) {
    source.updateImage({ url, coordinates })
    return
  }
  map.addSource(PLACEHOLDER_SOURCE, { type: 'image', url, coordinates })
  map.addLayer(
    {
      id: PLACEHOLDER_LAYER,
      type: 'raster',
      source: PLACEHOLDER_SOURCE,
      paint: {
        'raster-opacity': Number(opacity.value),
        'raster-resampling': 'linear',
        'raster-fade-duration': 0,
      },
    },
    map.getLayer(FRAME_LAYER) ? FRAME_LAYER : undefined,
  )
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
  if (map?.getLayer(PLACEHOLDER_LAYER)) map.removeLayer(PLACEHOLDER_LAYER)
  if (map?.getSource(PLACEHOLDER_SOURCE)) map.removeSource(PLACEHOLDER_SOURCE)
  if (map?.getLayer(FRAME_LAYER)) map.removeLayer(FRAME_LAYER)
  if (map?.getSource(FRAME_SOURCE)) map.removeSource(FRAME_SOURCE)
  prefetcher.reset()
  // A pending deferred warm belongs to the station being replaced:
  // firing it after the switch would render the old station's
  // window on the backend while the new station's tiles are cold,
  // competing through the shared render semaphore.
  deferredWarm = null
  lastPrefetchIndex = null
  frames = []
  index = 0
  currentTiles = null
  displayedKey = null
  timeLabel.textContent = '—'
  frameCount.textContent = '– / –'
  scrub.max = '0'
  scrub.value = '0'
  setPlaying(false)
}

const frameLoader = new FrameLoader<Frame[]>(
  (key, signal) => {
    const [radarId, frameProduct, hours] = key.split('|')
    return listFrames(radarId, frameProduct, { hours: Number(hours), limit: MAX_LOOP_FRAMES }, signal)
  },
  {
    onStart: (key) => {
      const radarId = key.split('|')[0]
      resumePlaying = playing
      if (key !== displayedKey) clearDisplayedFrames()
      setStatus(`Loading frames for ${radarId}…`)
    },
    onSuccess: (key, next) => {
      const radarId = key.split('|')[0]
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
      showFrame(keepIndex === -1 ? next.length - 1 : Math.max(0, keepIndex), false)
      // Re-show with the image update (showFrame above skipped it).
      currentTiles = null
      showFrame(index)
      displayedKey = key
      if (wasPlaying) setPlaying(true)
      setStatus(null)
      // Preload this viewport's tiles for the loop (at most 40
      // frames) so playback/scrubbing flows on caches; bulk
      // whole-frame warming follows once the preload lands
      // (see deferredWarm).
      deferredWarm = { radarId, deadline: Date.now() + WARM_DEFER_MS }
      preloadSlideshow()
    },
    onError: (key, err) => handleFrameLoadError(key, err),
  },
)

function handleFrameLoadError(key: string, err: Error) {
  const radarId = key.split('|')[0]
  resumePlaying = false
  retryLoad = () => { void frameLoader.load(key) }
  setStatus(`Couldn't load frames for ${radarId}: ${err.message} — showing nothing rather than stale data.`, true)
  setPlaying(false)
}

function loadFrames(radarId: string) {
  void frameLoader.load(`${radarId}|${product}|${WINDOW_HOURS}`)
}

function selectRadar(id: string, fly = true) {
  const radar = radars.find((r) => r.id === id)
  if (!radar) return
  radarSelect.value = id
  const params = new URLSearchParams(location.search)
  params.set('radar', id)
  history.replaceState(null, '', `${location.pathname}?${params}`)
  if (fly && map) map.flyTo({ center: [radar.lon, radar.lat], zoom: 6, essential: true })
  setSiteOverlay(radar)
  updateStationButtonsActive()
  // Stop the previous station's bulk warm before its frames are
  // even requested; it would otherwise keep rendering while this
  // station's tiles are cold.
  cancelOtherWarms(id)
  loadFrames(id)
}

// Radar search: a combobox whose suggestion list drops down from the
// input. Filters by site id or city/state name; Enter, click, or
// arrow keys + Enter pick a station; Escape / outside click closes.
let suggestionMatches: Radar[] = []
let suggestionActive = -1

function closeRadarSuggestions() {
  radarSuggestions.hidden = true
  radarSuggestions.replaceChildren()
  radarSearch.setAttribute('aria-expanded', 'false')
  radarSearch.setAttribute('aria-activedescendant', '')
  suggestionMatches = []
  suggestionActive = -1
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

function openRadarSuggestions() {
  const q = radarSearch.value.trim().toUpperCase()
  suggestionMatches = radars.filter(
    (r) => !q || r.id.includes(q) || r.name.toUpperCase().includes(q),
  )
  radarSuggestions.replaceChildren()
  if (!suggestionMatches.length) {
    const li = document.createElement('li')
    li.className = 'no-results'
    li.textContent = 'No radars match'
    radarSuggestions.append(li)
  }
  for (const r of suggestionMatches) {
    const li = document.createElement('li')
    li.id = `suggestion-${r.id}`
    li.role = 'option'
    li.setAttribute('aria-selected', 'false')
    li.textContent = `${r.id} — ${r.name}`
    li.addEventListener('click', () => chooseSuggestion(r.id))
    li.addEventListener('mouseenter', () => highlightSuggestion(suggestionMatches.indexOf(r)))
    radarSuggestions.append(li)
  }
  radarSuggestions.hidden = false
  radarSearch.setAttribute('aria-expanded', 'true')
  highlightSuggestion(0)
}

function chooseSuggestion(id: string) {
  radarSearch.value = ''
  closeRadarSuggestions()
  radarSearch.blur()
  selectRadar(id)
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
    style: basemapStyle(),
    center: [-98.4, 37.4], // Dodge City, KS (KDDC)
    zoom: 6,
  })
  map.addControl(new maplibregl.NavigationControl(), 'top-right')
  map.addControl(new maplibregl.ScaleControl(), 'bottom-right')
  // The range-ring SVG is sized in screen pixels; keep it tracking zoom.
  map.on('move', updateRangeRingSize)
  // Station buttons are viewport-culled; re-derive them as the view pans/zooms.
  map.on('moveend', () => {
    if (stationsVisible) refreshStationButtons()
    prefetchAround(index)
    preloadSlideshow()
  })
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
  radarSearch.addEventListener('focus', openRadarSuggestions)
  radarSearch.addEventListener('input', openRadarSuggestions)
  radarSearch.addEventListener('keydown', (e) => {
    if (radarSuggestions.hidden) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      highlightSuggestion(suggestionActive + 1)
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      highlightSuggestion(suggestionActive - 1)
    } else if (e.key === 'Enter') {
      e.preventDefault()
      const pick = suggestionMatches[suggestionActive]
      if (pick) chooseSuggestion(pick.id)
    } else if (e.key === 'Escape') {
      closeRadarSuggestions()
    }
  })
  document.addEventListener('pointerdown', (e) => {
    if (!searchBox.contains(e.target as Node)) closeRadarSuggestions()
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
  // A drag fires `input` far faster than a frame can change: each
  // showFrame re-points the tile source and re-fetches the
  // placeholder, so uncoalesced drags queued tile renders for
  // frames already skipped past. Collapse a burst to the latest
  // target, one show per animation frame.
  let scrubTarget: number | null = null
  let scrubRaf = 0
  scrub.addEventListener('input', () => {
    setPlaying(false)
    scrubTarget = Number(scrub.value)
    if (scrubRaf) return
    scrubRaf = requestAnimationFrame(() => {
      scrubRaf = 0
      if (scrubTarget !== null) showFrame(scrubTarget)
    })
  })
  speedSel.addEventListener('change', () => playing && setPlaying(true))
  opacity.addEventListener('input', () => {
    if (map?.getLayer(FRAME_LAYER)) map.setPaintProperty(FRAME_LAYER, 'raster-opacity', Number(opacity.value))
    if (map?.getLayer(PLACEHOLDER_LAYER)) map.setPaintProperty(PLACEHOLDER_LAYER, 'raster-opacity', Number(opacity.value))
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

  // Preload progress for the whole-window warm (tile counts only;
  // backend whole-frame warming has no progress channel). Also
  // releases the deferred bulk whole-frame warm once the preload
  // has landed — or, if it is taking a long time (cold cache),
  // after WARM_DEFER_MS so placeholders still get filled.
  setInterval(() => {
    const progress = prefetcher.preloadProgress()
    // Only release the warm once a preload job for the current
    // station has actually completed, or the fallback deadline
    // passes. `!progress` is not “done”: it also means the preload
    // never enqueued anything (e.g. it ran against a mid-flight
    // viewport and was skipped), and firing the warm then put the
    // bulk whole-frame renders on the backend at the same instant
    // as the new station's first tiles.
    // Release the warm only when a preload job for the current
    // station has actually completed, or when no preload job ever
    // started and the fallback deadline passes. A running preload
    // (`progress !== null`) is never interrupted by the deadline:
    // on a cold 24 h window it takes ~90 s, and firing the bulk
    // whole-frame renders at 20 s put them on the backend at the
    // same instant as the new station's still-cold tiles.
    if (deferredWarm && ((progress !== null && progress.done >= progress.total) || (progress === null && Date.now() >= deferredWarm.deadline))) {
      warmBackendFrames(deferredWarm.radarId)
      deferredWarm = null
    }
    preloadStatus.textContent =
      progress && progress.done < progress.total
        ? `Preloading slideshow… ${Math.round((100 * progress.done) / progress.total)}% (${progress.done}/${progress.total} tiles)`
        : ''
  }, 300)
  setInterval(() => {
    if (document.hidden) return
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
