// Reflectivity colorbar matching the backend's render scale exactly:
// nexrad-render 1.0.0 `reflectivity_scale()` (backend/src/render.rs uses
// `default_scale(Product::Reflectivity)`). Levels step every 5 dBZ; a value
// takes the color of the highest level at or below it, and values < 0 dBZ
// take the first (black) color. If the backend ever swaps in an NWS palette,
// regenerate this table from the new scale.

export interface ScaleLevel {
  dbz: number
  /** CSS hex, converted from the crate's 0..1 rgb floats. */
  color: string
}

const rgb = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`

export const REFLECTIVITY_SCALE: ScaleLevel[] = [
  { dbz: 0, color: rgb(0, 0, 0) },
  { dbz: 5, color: rgb(0, 1, 1) },
  { dbz: 10, color: rgb(0.5294, 0.8078, 0.9216) },
  { dbz: 15, color: rgb(0, 0, 1) },
  { dbz: 20, color: rgb(0, 1, 0) },
  { dbz: 25, color: rgb(0.1961, 0.8039, 0.1961) },
  { dbz: 30, color: rgb(0.1333, 0.5451, 0.1333) },
  { dbz: 35, color: rgb(0.9333, 0.9333, 0) },
  { dbz: 40, color: rgb(0.9333, 0.8627, 0.5098) },
  { dbz: 45, color: rgb(0.9333, 0.4627, 0.1294) },
  { dbz: 50, color: rgb(1, 0.1882, 0.1882) },
  { dbz: 55, color: rgb(0.6902, 0.1882, 0.3765) },
  { dbz: 60, color: rgb(0.6902, 0.1882, 0.3765) },
  { dbz: 65, color: rgb(0.7294, 0.3333, 0.8275) },
  { dbz: 70, color: rgb(1, 0, 1) },
  { dbz: 75, color: rgb(1, 1, 1) },
]

/** Horizontal gradient string for the legend bar (each level spans 5 dBZ). */
export function colorbarGradient(): string {
  const stops = REFLECTIVITY_SCALE.map((level, i) => {
    const from = (i / REFLECTIVITY_SCALE.length) * 100
    const to = ((i + 1) / REFLECTIVITY_SCALE.length) * 100
    return `${level.color} ${from.toFixed(2)}%, ${level.color} ${to.toFixed(2)}%`
  })
  return `linear-gradient(to right, ${stops.join(', ')})`
}
