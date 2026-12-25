// Typed client for the radard API (docs/api-contract.md).
// Base: VITE_API_BASE in production; '' (same origin, Vite proxies /api)
// in dev. Frame `url`s from the API are root-relative, so rebase them.

const BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/$/, '')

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
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`${BASE}${path}`)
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
  limit = 10,
): Promise<Frame[]> {
  const raw = await getJson<Frame[]>(
    `/api/frames?product=${encodeURIComponent(product)}&radar=${encodeURIComponent(radar)}&limit=${limit}`,
  )
  // API returns newest first; the loop plays oldest -> newest.
  return raw
    .map((f) => ({ ...f, url: `${BASE}${f.url}` }))
    .reverse()
}

export function frameImageUrl(frame: Frame, size = 1024): string {
  const sep = frame.url.includes('?') ? '&' : '?'
  return `${frame.url}${sep}size=${size}`
}
