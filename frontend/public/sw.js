/* AtendEase application-shell service worker.
 * Only same-origin app navigation and versioned static JS/CSS/font assets are cached.
 * API, authentication, employee data, images, and biometric material are never cached.
 */
const CACHE_PREFIX = 'attendease-shell-'
const CACHE_NAME = CACHE_PREFIX + 'v2'
const APP_SHELL = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/offline.html',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/brand/fingerprint-a.svg',
]

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  )
})

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys.filter(key => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map(key => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  )
})

function isCacheableStaticAsset(url, request) {
  if (url.origin !== self.location.origin) return false
  if (request.method !== 'GET') return false
  if (url.pathname.startsWith('/api/')) return false
  if (request.headers.has('authorization')) return false
  if (!url.pathname.startsWith('/assets/')) return false
  return /\.(?:m?js|css|woff2?|ttf|otf)$/i.test(url.pathname)
}

self.addEventListener('fetch', event => {
  const request = event.request
  if (request.method !== 'GET') return

  const url = new URL(request.url)
  if (url.origin !== self.location.origin) return
  if (url.pathname.startsWith('/api/')) return

  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).then(async response => {
        if (response.ok) {
          const cache = await caches.open(CACHE_NAME)
          await cache.put('/index.html', response.clone())
        }
        return response
      }).catch(async () => {
        // Prefer the installed application shell so the terminal can start offline.
        const appShell = await caches.match('/index.html')
        if (appShell) return appShell
        const cachedOffline = await caches.match('/offline.html')
        return cachedOffline || new Response(
          '<!doctype html><title>AtendEase unavailable</title><h1>AtendEase is unavailable offline</h1><p>Reconnect and reopen the installed app after it has cached the application shell.</p>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' }, status: 503 }
        )
      })
    )
    return
  }

  // Manifest and generated home-screen icons are pre-cached as install assets.
  if (['/manifest.webmanifest', '/icons/icon-192.png', '/icons/icon-512.png', '/icons/icon-maskable-512.png', '/brand/fingerprint-a.svg', '/offline.html'].includes(url.pathname)) {
    event.respondWith(
      caches.match(request).then(cached => cached || fetch(request))
    )
    return
  }

  if (!isCacheableStaticAsset(url, request)) return

  event.respondWith(
    caches.open(CACHE_NAME).then(async cache => {
      const cached = await cache.match(request)
      if (cached) return cached
      const response = await fetch(request)
      const contentType = response.headers.get('content-type') || ''
      if (response.ok && /(?:javascript|ecmascript|text\/css|font\/)/i.test(contentType)) {
        await cache.put(request, response.clone())
      }
      return response
    })
  )
})


self.addEventListener('push', event => {
  let payload = {}
  try {
    payload = event.data ? event.data.json() : {}
  } catch {
    payload = { title: 'AtendEase', body: event.data ? event.data.text() : 'You have a new notification.' }
  }
  const title = payload.title || 'AtendEase'
  const options = {
    body: payload.body || 'You have a new notification.',
    icon: '/icons/icon-192.png',
    badge: '/icons/icon-192.png',
    tag: payload.event_id ? `attendease-${payload.event_id}` : 'attendease-notification',
    data: { url: payload.url || '/', event_type: payload.event_type || 'general' },
    renotify: false,
  }
  event.waitUntil(self.registration.showNotification(title, options))
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const targetUrl = new URL(event.notification.data?.url || '/', self.location.origin).href
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    for (const client of windows) {
      if (client.url.startsWith(self.location.origin) && 'focus' in client) {
        await client.focus()
        if ('navigate' in client && client.url !== targetUrl) await client.navigate(targetUrl)
        return
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(targetUrl)
  })())
})
