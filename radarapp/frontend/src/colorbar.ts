// Colorbars matching the backend's render scales exactly
// (backend/src/render.rs `product_scale()`): reflectivity uses the
// palette in `REFLECTIVITY_PALETTE` (RGB hex copied verbatim, alpha
// copied from the `#RRGGBBAA` entries, including the halved alpha below
// 20 dBZ, so the legend matches the rendered bytes); velocity uses
// nexrad-render `velocity_scale()`.
// A value takes the color of the highest level at or below it. If the
// backend scale changes, regenerate these tables from the new scale —
// do not edit one side alone.

export type ProductId = 'reflectivity' | 'velocity'

export interface ScaleLevel {
  /** Threshold value; this level's color applies from here up to the next level. */
  value: number
  /** CSS hex, converted from the crate's 0..1 rgb floats. */
  color: string
  /** 8-bit alpha (default 255). Reflectivity below 20 dBZ uses half the normal alpha. */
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
  /** Label every this many dBZ; omit to label every level. */
  tickStep?: number
}

const rgb = (r: number, g: number, b: number) =>
  `#${[r, g, b].map((v) => Math.round(v * 255).toString(16).padStart(2, '0')).join('')}`

export const PRODUCT_SCALES: Record<ProductId, ProductScale> = {
  reflectivity: {
    id: 'reflectivity',
    label: 'Reflectivity (dBZ)',
    min: 0,
    max: 80, // last level 79.5 + one 0.5 dBZ step
    tickStep: 5, // label every 5 dBZ while the gradient uses every 0.5 dBZ color
    levels: [
      { value: 0, color: '#8b9392', alpha: 0 },
      { value: 0.5, color: '#879091', alpha: 3 },
      { value: 1, color: '#828c90', alpha: 7 },
      { value: 1.5, color: '#7d888f', alpha: 10 },
      { value: 2, color: '#78848e', alpha: 14 },
      { value: 2.5, color: '#73808e', alpha: 17 },
      { value: 3, color: '#6f7c8d', alpha: 21 },
      { value: 3.5, color: '#6a788c', alpha: 24 },
      { value: 4, color: '#65748b', alpha: 28 },
      { value: 4.5, color: '#60708a', alpha: 31 },
      { value: 5, color: '#5c6d89', alpha: 35 },
      { value: 5.5, color: '#576988', alpha: 38 },
      { value: 6, color: '#526587', alpha: 42 },
      { value: 6.5, color: '#4d6186', alpha: 46 },
      { value: 7, color: '#495d85', alpha: 49 },
      { value: 7.5, color: '#445984', alpha: 53 },
      { value: 8, color: '#3f5583', alpha: 56 },
      { value: 8.5, color: '#3a5182', alpha: 60 },
      { value: 9, color: '#364e82', alpha: 63 },
      { value: 9.5, color: '#375184', alpha: 67 },
      { value: 10, color: '#395586', alpha: 70 },
      { value: 10.5, color: '#3b5988', alpha: 74 },
      { value: 11, color: '#3d5d8a', alpha: 77 },
      { value: 11.5, color: '#3f618d', alpha: 81 },
      { value: 12, color: '#41658f', alpha: 85 },
      { value: 12.5, color: '#436991', alpha: 88 },
      { value: 13, color: '#456d93', alpha: 92 },
      { value: 13.5, color: '#477195', alpha: 95 },
      { value: 14, color: '#497598', alpha: 99 },
      { value: 14.5, color: '#4a799a', alpha: 102 },
      { value: 15, color: '#4c7d9c', alpha: 106 },
      { value: 15.5, color: '#4e819e', alpha: 109 },
      { value: 16, color: '#5085a0', alpha: 113 },
      { value: 16.5, color: '#5289a3', alpha: 116 },
      { value: 17, color: '#548da5', alpha: 120 },
      { value: 17.5, color: '#5691a7', alpha: 123 },
      { value: 18, color: '#5895a9', alpha: 127 },
      { value: 18.5, color: '#5a99ab', alpha: 127 },
      { value: 19, color: '#5c9dae', alpha: 127 },
      { value: 19.5, color: '#4ca58e', alpha: 127 },
      { value: 20, color: '#3cad6e' },
      { value: 20.5, color: '#2db64e' },
      { value: 21, color: '#2aaf48' },
      { value: 21.5, color: '#27a943' },
      { value: 22, color: '#25a33e' },
      { value: 22.5, color: '#229c38' },
      { value: 23, color: '#1f9633' },
      { value: 23.5, color: '#1d902e' },
      { value: 24, color: '#1a8928' },
      { value: 24.5, color: '#188323' },
      { value: 25, color: '#157d1e' },
      { value: 25.5, color: '#127618' },
      { value: 26, color: '#107013' },
      { value: 26.5, color: '#0d6a0e' },
      { value: 27, color: '#0b6409' },
      { value: 27.5, color: '#237308' },
      { value: 28, color: '#3b8207' },
      { value: 28.5, color: '#539106' },
      { value: 29, color: '#6ba105' },
      { value: 29.5, color: '#83b004' },
      { value: 30, color: '#9bbf03' },
      { value: 30.5, color: '#b3cf02' },
      { value: 31, color: '#cbde01' },
      { value: 31.5, color: '#e3ed00' },
      { value: 32, color: '#fcfd00' },
      { value: 32.5, color: '#f8f800' },
      { value: 33, color: '#f4f300' },
      { value: 33.5, color: '#f1ee00' },
      { value: 34, color: '#ede900' },
      { value: 34.5, color: '#e9e400' },
      { value: 35, color: '#e6df00' },
      { value: 35.5, color: '#e2da00' },
      { value: 36, color: '#ded500' },
      { value: 36.5, color: '#dbd000' },
      { value: 37, color: '#d7cb00' },
      { value: 37.5, color: '#d3c600' },
      { value: 38, color: '#d0c100' },
      { value: 38.5, color: '#ccbc00' },
      { value: 39, color: '#c8b700' },
      { value: 39.5, color: '#c5b300' },
      { value: 40, color: '#fa9400' },
      { value: 40.5, color: '#f69000' },
      { value: 41, color: '#f28d01' },
      { value: 41.5, color: '#ee8a01' },
      { value: 42, color: '#ea8702' },
      { value: 42.5, color: '#e78403' },
      { value: 43, color: '#e38103' },
      { value: 43.5, color: '#df7e04' },
      { value: 44, color: '#db7b05' },
      { value: 44.5, color: '#d77805' },
      { value: 45, color: '#d47406' },
      { value: 45.5, color: '#d07106' },
      { value: 46, color: '#cc6e07' },
      { value: 46.5, color: '#c86b08' },
      { value: 47, color: '#c46808' },
      { value: 47.5, color: '#c16509' },
      { value: 48, color: '#bd620a' },
      { value: 48.5, color: '#b95f0a' },
      { value: 49, color: '#b55c0b' },
      { value: 49.5, color: '#b2590c' },
      { value: 50, color: '#f9230b' },
      { value: 50.5, color: '#f2230c' },
      { value: 51, color: '#ec230d' },
      { value: 51.5, color: '#e6230e' },
      { value: 52, color: '#df240f' },
      { value: 52.5, color: '#d92410' },
      { value: 53, color: '#d32411' },
      { value: 53.5, color: '#cd2412' },
      { value: 54, color: '#c62513' },
      { value: 54.5, color: '#c02514' },
      { value: 55, color: '#ba2516' },
      { value: 55.5, color: '#b42517' },
      { value: 56, color: '#ad2618' },
      { value: 56.5, color: '#a72619' },
      { value: 57, color: '#a1261a' },
      { value: 57.5, color: '#9b261b' },
      { value: 58, color: '#94271c' },
      { value: 58.5, color: '#8e271d' },
      { value: 59, color: '#88271e' },
      { value: 59.5, color: '#822820' },
      { value: 60, color: '#ca99b4' },
      { value: 60.5, color: '#c992b0' },
      { value: 61, color: '#c98bad' },
      { value: 61.5, color: '#c885a9' },
      { value: 62, color: '#c87ea6' },
      { value: 62.5, color: '#c778a2' },
      { value: 63, color: '#c7719f' },
      { value: 63.5, color: '#c76a9b' },
      { value: 64, color: '#c66498' },
      { value: 64.5, color: '#c65d94' },
      { value: 65, color: '#c55791' },
      { value: 65.5, color: '#c5508d' },
      { value: 66, color: '#c44a8a' },
      { value: 66.5, color: '#c44386' },
      { value: 67, color: '#c43c83' },
      { value: 67.5, color: '#c3367f' },
      { value: 68, color: '#c32f7c' },
      { value: 68.5, color: '#c22978' },
      { value: 69, color: '#c22275' },
      { value: 69.5, color: '#c21c72' },
      { value: 70, color: '#9a24e0' },
      { value: 70.5, color: '#9522db' },
      { value: 71, color: '#9021d7' },
      { value: 71.5, color: '#8b20d2' },
      { value: 72, color: '#861fce' },
      { value: 72.5, color: '#811ec9' },
      { value: 73, color: '#7c1dc5' },
      { value: 73.5, color: '#781cc1' },
      { value: 74, color: '#731bbc' },
      { value: 74.5, color: '#6e1ab8' },
      { value: 75, color: '#6918b3' },
      { value: 75.5, color: '#6417af' },
      { value: 76, color: '#5f16aa' },
      { value: 76.5, color: '#5b15a6' },
      { value: 77, color: '#5614a2' },
      { value: 77.5, color: '#51139d' },
      { value: 78, color: '#4c1299' },
      { value: 78.5, color: '#471194' },
      { value: 79, color: '#421090' },
      { value: 79.5, color: '#3e0f8c' },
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
