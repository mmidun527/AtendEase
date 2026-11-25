import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const manifest = JSON.parse(await readFile(new URL('../public/manifest.webmanifest', import.meta.url), 'utf8'))
const serviceWorker = await readFile(new URL('../public/sw.js', import.meta.url), 'utf8')
const appHtml = await readFile(new URL('../index.html', import.meta.url), 'utf8')

test('AtendEase manifest keeps the existing login and role-routing entry point', () => {
  assert.equal(manifest.name, 'AtendEase')
  assert.equal(manifest.short_name, 'AtendEase')
  assert.equal(manifest.start_url, '/')
  assert.equal(manifest.scope, '/')
  assert.equal(manifest.display, 'standalone')
  assert.equal(manifest.orientation, 'portrait')
  assert.equal(manifest.theme_color, '#17395b')
  assert.ok(manifest.icons.some(icon => icon.sizes === '192x192' && icon.purpose === 'any'))
  assert.ok(manifest.icons.some(icon => icon.sizes === '512x512' && icon.purpose === 'any'))
  assert.ok(manifest.icons.some(icon => icon.sizes === '512x512' && icon.purpose === 'maskable'))
})

test('application entry links the PWA manifest and app icons', () => {
  assert.match(appHtml, /rel="manifest" href="\/manifest\.webmanifest"/)
  assert.match(appHtml, /\/icons\/icon-192\.png/)
  assert.match(appHtml, /viewport-fit=cover/)
})

test('service worker never intercepts or caches API requests', () => {
  assert.match(serviceWorker, /url\.pathname\.startsWith\('\/api\/'\)/)
  assert.match(serviceWorker, /if \(url\.pathname\.startsWith\('\/api\/'\)\) return/)
  assert.match(serviceWorker, /if \(url\.origin !== self\.location\.origin\) return false/)
})

test('service worker runtime cache is restricted to bundled code, styles and fonts', () => {
  assert.ok(serviceWorker.includes("url.pathname.startsWith('/assets/')"))
  assert.ok(serviceWorker.includes("return /\\.(?:m?js|css|woff2?|ttf|otf)$/i.test(url.pathname)"))
  assert.ok(serviceWorker.includes("contentType"))
  assert.ok(serviceWorker.includes("cache.put(request, response.clone())"))
  assert.doesNotMatch(serviceWorker, /url\.pathname\.startsWith\('\/uploads\/'\)/)
})

test('offline navigation falls back to the cached application shell without caching attendance data', () => {
  assert.match(serviceWorker, /fetch\(request\)\.then\(async response =>/)
  assert.match(serviceWorker, /cache\.put\('\/index\.html', response\.clone\(\)\)/)
  assert.match(serviceWorker, /caches\.match\('\/index\.html'\)/)
  assert.match(serviceWorker, /caches\.match\('\/offline\.html'\)/)
  assert.match(serviceWorker, /AtendEase is unavailable offline/)
  assert.match(serviceWorker, /if \(url\.pathname\.startsWith\('\/api\/'\)\) return/)
})

test('PWA icon PNGs use the required Android dimensions', async () => {
  const icon192 = await readFile(new URL('../public/icons/icon-192.png', import.meta.url))
  const icon512 = await readFile(new URL('../public/icons/icon-512.png', import.meta.url))
  const maskable512 = await readFile(new URL('../public/icons/icon-maskable-512.png', import.meta.url))
  for (const icon of [icon192, icon512, maskable512]) {
    assert.equal(icon.subarray(1, 4).toString(), 'PNG')
  }
  assert.equal(icon192.readUInt32BE(16), 192)
  assert.equal(icon192.readUInt32BE(20), 192)
  assert.equal(icon512.readUInt32BE(16), 512)
  assert.equal(icon512.readUInt32BE(20), 512)
  assert.equal(maskable512.readUInt32BE(16), 512)
  assert.equal(maskable512.readUInt32BE(20), 512)
})
