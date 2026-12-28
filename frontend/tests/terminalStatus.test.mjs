import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyCameraError, describeBackendFailure, describePunchFailure } from '../src/terminalStatus.js'

test('camera permission failures are explained without browser exception text', () => {
  const result = classifyCameraError({ name: 'NotAllowedError', message: 'Permission denied by browser' })
  assert.equal(result.kind, 'permission')
  assert.match(result.message, /Allow camera permission/)
  assert.doesNotMatch(result.message, /NotAllowedError/)
})

test('camera device failures offer a retry path', () => {
  const result = classifyCameraError({ name: 'NotReadableError' })
  assert.equal(result.kind, 'unavailable')
  assert.match(result.message, /retry/i)
})

test('stale sessions are presented as administrator review, not success', () => {
  const result = describePunchFailure(new Error('Attendance requires administrator review'))
  assert.equal(result.kind, 'review')
  assert.equal(result.connectionLost, false)
  assert.match(result.title, /review/i)
})

test('duplicate and cooldown errors ask the employee to wait', () => {
  const result = describePunchFailure(new Error('Duplicate punch blocked. Please wait 2 minutes.'))
  assert.equal(result.kind, 'cooldown')
  assert.equal(result.connectionLost, false)
})

test('network errors are unconfirmed and are never described as a recorded punch', () => {
  const result = describePunchFailure(new TypeError('Failed to fetch'))
  assert.equal(result.kind, 'connection')
  assert.equal(result.connectionLost, true)
  assert.match(result.message, /No automatic retry/)
  assert.doesNotMatch(result.message, /successfully recorded/i)
})

test('unknown employees receive non-technical guidance', () => {
  const result = describePunchFailure(new Error('Unknown employee'))
  assert.equal(result.kind, 'unknown')
  assert.match(result.message, /enrollment/i)
})

test('unknown face results are clearly distinguished from no face', async () => {
  const { describeRecognitionStatus } = await import('../src/terminalStatus.js')
  const result = describeRecognitionStatus('unknown_face')
  assert.equal(result.step, 'unknown')
  assert.match(result.message, /Employee not recognized/)
})

test('multiple faces request one employee at a time', async () => {
  const { describeRecognitionStatus } = await import('../src/terminalStatus.js')
  const result = describeRecognitionStatus('multiple_faces')
  assert.equal(result.step, 'multiple')
  assert.match(result.message, /only one person/)
})

test('face recognition service outage is not classified as network disconnection', () => {
  const result = describePunchFailure(new Error('Request failed (503)'))
  assert.equal(result.kind, 'service')
  assert.equal(result.connectionLost, false)
})

test('only an actual HTTP 401 is treated as an invalid sign-in', () => {
  const result = describeBackendFailure(Object.assign(new Error('Request failed (401)'), { status: 401 }))
  assert.equal(result.kind, 'auth')
  assert.match(result.message, /sign in again/i)
})

test('server errors mentioning expired are not misclassified as expired login', () => {
  const result = describeBackendFailure(Object.assign(new Error('A temporary cache entry expired'), { status: 503 }))
  assert.equal(result.kind, 'service')
  assert.doesNotMatch(result.message, /sign in again/i)
})

test('company access restrictions explain the cause without logging the user out', () => {
  const result = describeBackendFailure(Object.assign(new Error('This company subscription has expired.'), { status: 403 }))
  assert.equal(result.kind, 'blocked')
  assert.match(result.message, /subscription/i)
})

test('network failures are explained as connection problems', () => {
  const result = describeBackendFailure(new TypeError('Failed to fetch'))
  assert.equal(result.kind, 'connection')
  assert.match(result.message, /internet connection/i)
})

test('HTTP 403 punch failures are not reported as expired sessions', () => {
  const result = describePunchFailure(Object.assign(new Error('Company workspace unavailable'), { status: 403 }))
  assert.equal(result.kind, 'access')
  assert.doesNotMatch(result.title, /expired/i)
})
