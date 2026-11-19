import test from 'node:test'
import assert from 'node:assert/strict'
import { formatDurationMinutes, formatSignedDurationMinutes } from '../src/monthlyReportUtils.js'

test('monthly reports format durations as HH:MM and keep totals beyond 24 hours', () => {
  assert.equal(formatDurationMinutes(0), '00:00')
  assert.equal(formatDurationMinutes(510), '08:30')
  assert.equal(formatDurationMinutes(1530), '25:30')
})

test('monthly reports keep positive and negative time differences explicit', () => {
  assert.equal(formatSignedDurationMinutes(45), '+00:45')
  assert.equal(formatSignedDurationMinutes(-95), '−01:35')
  assert.equal(formatSignedDurationMinutes(0), '00:00')
})
