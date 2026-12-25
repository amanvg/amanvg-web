// Colorbars matching the backend's render scales exactly
// (backend/src/render.rs `product_scale()`): reflectivity uses the
// NWS palette in `NWS_REFLECTIVITY` (hex values copied verbatim, so the
// legend matches the rendered bytes); velocity uses nexrad-render
// `velocity_scale()`. A value takes the color of the highest level at
// or below it. If the backend scale changes, regenerate these tables
// from the new scale — do not edit one side alone.

export type ProductId = 'reflectivity' | 'velocity'

export interface ScaleLevel {
  /** Threshold value; this level's color applies from here up to the next level. */
  value: number
  /** CSS hex, converted from the crate's 0..1 rgb floats. */
  color: string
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
      { value: 0, color: '#000000' },
      { value: 5, color: '#00c8ff' },
      { value: 10, color: '#0080ff' },
      { value: 15, color: '#0000ff' },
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

/** Horizontal gradient string for the legend bar; each level spans from
 *  its threshold to the next level's threshold (the last to the edge). */
export function scaleGradient(scale: ProductScale): string {
  const stops = scale.levels.map((level, i) => {
    const from = scalePosition(scale, level.value)
    const next = scale.levels[i + 1]
    const to = next ? scalePosition(scale, next.value) : 100
    return `${level.color} ${from.toFixed(2)}%, ${level.color} ${to.toFixed(2)}%`
  })
  return `linear-gradient(to right, ${stops.join(', ')})`
}
