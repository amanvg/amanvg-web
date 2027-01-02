export interface Place {
  label: string
  lat: number
  lon: number
}

interface GeocodeCandidate {
  address?: string
  location?: { x: number; y: number }
}

interface GeocodeResponse {
  candidates?: GeocodeCandidate[]
  error?: { message?: string }
}

/// Geocode a place using Esri's key-less World Geocoding Service.
export async function searchPlaces(query: string, signal?: AbortSignal): Promise<Place[]> {
  const params = new URLSearchParams({
    SingleLine: query,
    f: 'json',
    maxLocations: '5',
  })
  const timeout = AbortSignal.timeout(10_000)
  const res = await fetch(
    `https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?${params}`,
    { signal: signal ? AbortSignal.any([signal, timeout]) : timeout },
  )
  if (!res.ok) throw new Error(`Location search failed: ${res.status} ${res.statusText}`)
  const data = await res.json() as GeocodeResponse
  if (data.error) throw new Error(data.error.message ?? 'Location search failed')

  const seen = new Set<string>()
  const places: Place[] = []
  for (const candidate of data.candidates ?? []) {
    const label = candidate.address
    const location = candidate.location
    if (!label || !location || !Number.isFinite(location.x) || !Number.isFinite(location.y)) continue
    const key = `${location.y.toFixed(4)},${location.x.toFixed(4)}`
    if (seen.has(key)) continue
    seen.add(key)
    places.push({ label, lat: location.y, lon: location.x })
  }
  return places
}
