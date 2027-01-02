// Typed client for the radard-compatible API (docs/api-contract.md).
// Base: VITE_API_BASE in production; '' (same origin, Vite proxies /api)
// in dev. Frame `url`s from the API are root-relative, so rebase them.

export const API_BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/$/, '')

export interface Radar {
  id: string
  name: string
  lat: number
  lon: number
  status: string
}

export interface Bounds {
  west: number
  south: number
  east: number
  north: number
}

export interface Frame {
  time: string // ISO 8601, UTC, e.g. 2026-12-25T04:53:00Z
  url: string // rebased onto BASE
  bounds: Bounds
  product: string
  radar: string
  sourceProduct?: string
}

async function getJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const res = await fetch(`${API_BASE}${path}`, signal ? { signal } : undefined)
  if (!res.ok) {
    let detail = ''
    try {
      detail = ((await res.json()) as { error?: string }).error ?? ''
    } catch {
      /* non-JSON error body */
    }
    throw new Error(`${res.status} ${res.statusText}${detail ? `: ${detail}` : ''}`)
  }
  return res.json() as Promise<T>
}

export function listRadars(): Promise<Radar[]> {
  return getJson<Radar[]>('/api/radars')
}

export function nearestRadar(lat: number, lon: number): Promise<Radar[]> {
  return getJson<Radar[]>(`/api/radars?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`)
}

export async function listFrames(
  radar: string,
  product: string = 'reflectivity',
  opts: { hours?: number; limit?: number; preview?: boolean } = {},
  signal?: AbortSignal,
): Promise<Frame[]> {
  const params = new URLSearchParams({ product, radar })
  if (opts.hours !== undefined) params.set('hours', String(opts.hours))
  if (opts.limit !== undefined) params.set('limit', String(opts.limit))
  if (opts.preview) params.set('preview', 'true')
  const raw = await getJson<Frame[]>(`/api/frames?${params}`, signal)
  // API returns newest first; the loop plays oldest -> newest.
  return raw
    .map((f) => ({ ...f, url: `${API_BASE}${f.url}` }))
    .reverse()
}

// A cold listing only knows the station's nominal range. Use the extent of
// the actual rendered sweep so the preview lines up with the detail tiles.
export async function loadPreview(frame: Frame, signal: AbortSignal) {
  const url = new URL(frame.url, location.href)
  url.searchParams.set('size', '512')
  url.searchParams.set('projection', 'mercator')
  const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) })
  if (!res.ok) throw new Error(`Preview failed: ${res.status}`)
  const bounds: Bounds = JSON.parse(res.headers.get('X-Radar-Bounds') ?? 'null')
  if (!bounds || ![bounds.west, bounds.south, bounds.east, bounds.north].every(Number.isFinite)
      || bounds.south >= bounds.north || bounds.west >= bounds.east) {
    throw new Error('Invalid radar image extent')
  }
  const blob = await res.blob()
  signal.throwIfAborted()
  const image = await createImageBitmap(blob, { premultiplyAlpha: 'premultiply' })
  return { image, bounds }
}
