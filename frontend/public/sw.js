/* Offline shell for the radar PWA.
 *
 * Strategies, by request:
 * - App shell (navigations + same-origin JS/CSS/manifest/icons): network
 *   first, falling back to cache so the app opens offline.
 * - /api/radars: stale-while-revalidate (radar metadata barely changes).
 * - /api/frame.png and /tiles/*: cache-first. Rendered frames are
 *   immutable by (product, radar, time), so a cached tile is always
 *   correct; fresh frames fetch through and populate the cache.
 * Everything else (basemap tiles, /api/frames) passes through.
 *
 * Bump CACHE_VERSION to drop the old shell on deploy.
 */
const CACHE_VERSION = 'radar-shell-v1'
const SHELL_CACHE = `${CACHE_VERSION}-shell`
const DATA_CACHE = `${CACHE_VERSION}-data`

const SHELL_URLS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-512-maskable.png',
]

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((cache) => cache.addAll(SHELL_URLS))
      .then(() => self.skipWaiting()),
  )
})

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => !key.startsWith(CACHE_VERSION))
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  )
})

async function networkFirst(request) {
  try {
    const response = await fetch(request)
    if (response.ok) {
      const cache = await caches.open(SHELL_CACHE)
      await cache.put(request, response.clone())
    }
    return response
  } catch {
    const cached = await caches.match(request, { ignoreSearch: true })
    if (cached) return cached
    throw new Error(`offline and not cached: ${request.url}`)
  }
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(DATA_CACHE)
  const cached = await cache.match(request)
  const refresh = fetch(request)
    .then(async (response) => {
      if (response.ok) await cache.put(request, response.clone())
      return response
    })
    .catch(() => cached)
  return cached ?? (await refresh)
}

async function cacheFirst(request) {
  const cache = await caches.open(DATA_CACHE)
  const cached = await cache.match(request)
  if (cached) return cached
  const response = await fetch(request)
  if (response.ok) await cache.put(request, response.clone())
  return response
}

self.addEventListener('fetch', (event) => {
  const { request } = event
  if (request.method !== 'GET') return
  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return // basemaps etc.: passthrough

  if (
    request.mode === 'navigate' ||
    url.pathname.endsWith('.js') ||
    url.pathname.endsWith('.css') ||
    url.pathname === '/manifest.webmanifest' ||
    url.pathname.startsWith('/icons/')
  ) {
    event.respondWith(networkFirst(request))
  } else if (url.pathname === '/api/radars') {
    event.respondWith(staleWhileRevalidate(request))
  } else if (url.pathname === '/api/frame.png' || url.pathname.startsWith('/tiles/')) {
    event.respondWith(cacheFirst(request))
  }
})
