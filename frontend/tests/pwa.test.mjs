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

test('service worker only runtime-caches versioned script, style and font assets', () => {
  assert.match(serviceWorker, /url\.pathname\.startsWith\('\/assets\/'\)/)
  assert.match(serviceWorker, /\\\.\(\?:m\?js\|css\|woff2\?\|ttf\|otf\)\$/)
  assert.doesNotMatch(serviceWorker, /url\.pathname\.startsWith\('\/uploads\/'\)/)
})

test('offline navigation shows an unavailable message instead of using stale attendance data', () => {
  assert.match(serviceWorker, /fetch\(request\)\.catch\(async \(\) =>/)
  assert.match(serviceWorker, /caches\.match\('\/offline\.html'\)/)
  assert.match(serviceWorker, /AtendEase is unavailable offline/)
})
