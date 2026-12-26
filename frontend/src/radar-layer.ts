import type { ImageSource, Map } from 'maplibre-gl'
import type { Preview } from './frame-buffer'

const PREVIEW = 'radar-preview'
const DETAIL = 'radar-detail'

// Scrubbing swaps a bitmap on one persistent texture. Only a settled frame
// gets a tile source, and it must be complete before it replaces the preview.
export class RadarLayer {
  private readonly map: Map
  private opacity: number
  private current: Preview | null = null
  private detail: 'none' | 'loading' | 'ready' | 'failed' = 'none'

  constructor(map: Map, opacity: number) {
    this.map = map
    this.opacity = opacity
    map.on('sourcedata', (event) => {
      // Metadata arrives before any tiles have even been requested.
      if (event.sourceId !== DETAIL || !event.tile || !event.isSourceLoaded || this.detail !== 'loading') return
      this.detail = 'ready'
      this.setOpacity(this.opacity)
    })
    map.on('error', (event) => {
      if ('sourceId' in event && event.sourceId === DETAIL) {
        this.detail = 'failed'
        this.setOpacity(this.opacity)
      } else {
        console.error(event.error)
      }
    })
  }

  show(preview: Preview) {
    if (this.current === preview) return
    this.dropDetail()
    const { west, south, east, north } = preview.bounds
    const coordinates: [[number, number], [number, number], [number, number], [number, number]] = [
      [west, north], [east, north], [east, south], [west, south],
    ]
    if (!this.current) {
      this.map.addSource(PREVIEW, { type: 'image', coordinates })
      this.addLayer(PREVIEW, this.opacity)
    }
    const source = this.map.getSource(PREVIEW) as ImageSource
    source.updateImage({ image: preview.image, coordinates })
    this.current = preview
  }

  sharpen(template: string) {
    if (!this.current || this.detail !== 'none') return
    const { west, south, east, north } = this.current.bounds
    this.detail = 'loading'
    this.map.addSource(DETAIL, {
      type: 'raster', tiles: [template], tileSize: 256,
      bounds: [west, south, east, north], minzoom: 0, maxzoom: 19,
    })
    this.addLayer(DETAIL, 0)
  }

  setOpacity(value: number) {
    this.opacity = value
    const sharp = this.detail === 'ready'
    if (this.current) this.map.setPaintProperty(PREVIEW, 'raster-opacity', sharp ? 0 : value)
    if (this.map.getLayer(DETAIL)) this.map.setPaintProperty(DETAIL, 'raster-opacity', sharp ? value : 0)
  }

  dropDetail() {
    if (this.detail === 'none') return
    this.detail = 'none'
    if (this.map.getLayer(DETAIL)) this.map.removeLayer(DETAIL)
    if (this.map.getSource(DETAIL)) this.map.removeSource(DETAIL)
    this.setOpacity(this.opacity)
  }

  clear() {
    this.dropDetail()
    if (this.map.getLayer(PREVIEW)) this.map.removeLayer(PREVIEW)
    if (this.map.getSource(PREVIEW)) this.map.removeSource(PREVIEW)
    this.current = null
  }

  private addLayer(id: string, opacity: number) {
    this.map.addLayer({
      id, type: 'raster', source: id,
      paint: {
        'raster-opacity': opacity,
        'raster-opacity-transition': { duration: 0, delay: 0 },
        'raster-resampling': 'linear',
        'raster-fade-duration': 0,
      },
    })
  }
}
