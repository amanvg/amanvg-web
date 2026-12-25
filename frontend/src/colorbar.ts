// Colorbars matching the backend's render scales exactly:
// nexrad-render 1.0.0 `reflectivity_scale()` / `velocity_scale()`
// (backend/src/render.rs uses `default_scale(Product::…)`). A value takes
// the color of the highest level at or below it. If the backend ever
// swaps in an NWS palette, regenerate these tables from the new scales.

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
      { value: 0, color: rgb(0, 0, 0) },
      { value: 5, color: rgb(0, 1, 1) },
      { value: 10, color: rgb(0.5294, 0.8078, 0.9216) },
      { value: 15, color: rgb(0, 0, 1) },
      { value: 20, color: rgb(0, 1, 0) },
      { value: 25, color: rgb(0.1961, 0.8039, 0.1961) },
      { value: 30, color: rgb(0.1333, 0.5451, 0.1333) },
      { value: 35, color: rgb(0.9333, 0.9333, 0) },
      { value: 40, color: rgb(0.9333, 0.8627, 0.5098) },
      { value: 45, color: rgb(0.9333, 0.4627, 0.1294) },
      { value: 50, color: rgb(1, 0.1882, 0.1882) },
      { value: 55, color: rgb(0.6902, 0.1882, 0.3765) },
      { value: 60, color: rgb(0.6902, 0.1882, 0.3765) },
      { value: 65, color: rgb(0.7294, 0.3333, 0.8275) },
      { value: 70, color: rgb(1, 0, 1) },
      { value: 75, color: rgb(1, 1, 1) },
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
