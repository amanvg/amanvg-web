// Colorbars matching the backend's render scales exactly
// (backend/src/render.rs `product_scale()`): reflectivity uses the
// palette in `REFLECTIVITY_PALETTE` (RGB hex copied verbatim, alpha
// copied from the `#RRGGBBAA` entries, so the legend matches the
// rendered bytes); velocity uses nexrad-render `velocity_scale()`.
// A value takes the color of the highest level at or below it. If the
// backend scale changes, regenerate these tables from the new scale —
// do not edit one side alone.

export type ProductId = 'reflectivity' | 'velocity'

export interface ScaleLevel {
  /** Threshold value; this level's color applies from here up to the next level. */
  value: number
  /** CSS hex, converted from the crate's 0..1 rgb floats. */
  color: string
  /** 8-bit alpha (default 255). Reflectivity ramps in from 0 below 5 dBZ. */
  alpha?: number
}

export interface ProductScale {
  id: ProductId
  /** Legend label, e.g. "Reflectivity (dBZ)". */
  label: string
  /** Display range: first level to last level + one step (the last
   *  level's color extends to the right edge of the bar). */
  min: number
  max: number
  levels: ScaleLevel[]
}

const rgb = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`

export const PRODUCT_SCALES: Record<ProductId, ProductScale> = {
  reflectivity: {
    id: 'reflectivity',
    label: 'Reflectivity (dBZ)',
    min: 0,
    max: 80, // last level 75 + one 5 dBZ step
    levels: [
      { value: 0, color: '#000000', alpha: 0 },
      { value: 5, color: '#357f72', alpha: 127 },
      { value: 10, color: '#3fae86', alpha: 170 },
      { value: 15, color: '#62c153', alpha: 217 },
      { value: 20, color: '#00ff00' },
      { value: 25, color: '#40ff40' },
      { value: 30, color: '#00c800' },
      { value: 35, color: '#ffff00' },
      { value: 40, color: '#ffc040' },
      { value: 45, color: '#ff8000' },
      { value: 50, color: '#ff0000' },
      { value: 55, color: '#ff0080' },
      { value: 60, color: '#ff00ff' },
      { value: 65, color: '#c000ff' },
      { value: 70, color: '#ffffff' },
      { value: 75, color: '#ffffff' },
    ],
  },
  velocity: {
    id: 'velocity',
    label: 'Velocity (m/s) · green toward, red away',
    min: -64,
    max: 80, // last level 64 + one 16 m/s step
    levels: [
      { value: -64, color: rgb(0, 0.3922, 0) },
      { value: -48, color: rgb(0, 0.5451, 0) },
      { value: -32, color: rgb(0, 0.8039, 0) },
      { value: -16, color: rgb(0.5647, 0.9333, 0.5647) },
      { value: -4, color: rgb(0.6627, 0.6627, 0.6627) },
      { value: 4, color: rgb(0.6627, 0.6627, 0.6627) },
      { value: 16, color: rgb(1, 0.7529, 0.7961) },
      { value: 32, color: rgb(1, 0.4118, 0.4118) },
      { value: 48, color: rgb(0.8039, 0, 0) },
      { value: 64, color: rgb(0.5451, 0, 0) },
    ],
  },
}

/** Bar position (percent) of a level's threshold in the display range. */
export function scalePosition(scale: ProductScale, value: number): number {
  return ((value - scale.min) / (scale.max - scale.min)) * 100
}

/** CSS color for a level, honouring its alpha (opaque levels keep the plain hex). */
function cssColor(level: ScaleLevel): string {
  if (level.alpha === undefined || level.alpha === 255) return level.color
  const r = parseInt(level.color.slice(1, 3), 16)
  const g = parseInt(level.color.slice(3, 5), 16)
  const b = parseInt(level.color.slice(5, 7), 16)
  return `rgba(${r}, ${g}, ${b}, ${(level.alpha / 255).toFixed(4)})`
}

/** Horizontal gradient string for the legend bar; each level spans from
 *  its threshold to the next level's threshold (the last to the edge). */
export function scaleGradient(scale: ProductScale): string {
  const stops = scale.levels.map((level, i) => {
    const from = scalePosition(scale, level.value)
    const next = scale.levels[i + 1]
    const to = next ? scalePosition(scale, next.value) : 100
    const color = cssColor(level)
    return `${color} ${from.toFixed(2)}%, ${color} ${to.toFixed(2)}%`
  })
  return `linear-gradient(to right, ${stops.join(', ')})`
}
