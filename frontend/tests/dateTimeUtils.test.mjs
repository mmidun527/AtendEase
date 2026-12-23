import test from 'node:test'
import assert from 'node:assert/strict'
import { formatAtendeaseDate, formatAtendeaseTime, formatAtendeaseDateTime } from '../src/dateTimeUtils.js'

test('formats calendar dates as DD-MM-YYYY without shifting the day', () => {
  assert.equal(formatAtendeaseDate('2026-12-23'), '23-12-2026')
})

test('formats timestamps in India time as 12-hour time without timezone text', () => {
  assert.equal(formatAtendeaseTime('2026-12-23T13:00:00Z'), '06:30 PM')
})

test('formats combined date and time consistently', () => {
  assert.equal(formatAtendeaseDateTime('2026-12-23T13:00:00Z'), '23-12-2026 06:30 PM')
})

test('interprets offset-free legacy timestamps as India local time', () => {
  assert.equal(formatAtendeaseDateTime('2026-12-23T18:30:00'), '23-12-2026 06:30 PM')
})

test('returns a dash for missing or invalid values', () => {
  assert.equal(formatAtendeaseDate(null), '—')
  assert.equal(formatAtendeaseDateTime('not-a-date'), '—')
})
