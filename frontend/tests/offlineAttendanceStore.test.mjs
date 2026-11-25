import test from 'node:test'
import assert from 'node:assert/strict'
import { createOfflinePunch } from '../src/offlineAttendanceStore.js'

test('normalizes a pending IN punch and preserves device time', () => {
  const now = new Date('2026-11-25T10:00:00.000Z')
  const punch = createOfflinePunch({
    companyId: 7, employeeId: 42, type: 'in',
    occurredAt: '2026-11-25T09:58:00+00:00', clockOffsetMs: 120000,
  }, now)
  assert.equal(punch.companyId, 7)
  assert.equal(punch.employeeId, 42)
  assert.equal(punch.type, 'IN')
  assert.equal(punch.occurredAt, '2026-11-25T09:58:00.000Z')
  assert.equal(punch.createdAt, '2026-11-25T10:00:00.000Z')
  assert.equal(punch.syncStatus, 'pending')
  assert.equal(punch.clockOffsetMs, 120000)
  assert.ok(punch.id)
})

test('rejects invalid company, employee and punch type', () => {
  assert.throws(() => createOfflinePunch({ companyId: 0, employeeId: 1, type: 'IN' }), /companyId/)
  assert.throws(() => createOfflinePunch({ companyId: 1, employeeId: -1, type: 'IN' }), /employeeId/)
  assert.throws(() => createOfflinePunch({ companyId: 1, employeeId: 1, type: 'BREAK' }), /IN or OUT/)
})

test('rejects invalid device timestamps', () => {
  assert.throws(() => createOfflinePunch({
    companyId: 1, employeeId: 2, type: 'OUT', occurredAt: 'not-a-date',
  }), /timestamp/)
})

import { matchOfflineEmbedding } from '../src/offlineAttendanceStore.js'

test('matches the highest cosine-similarity employee using the server threshold', () => {
  const directory = {
    similarityThreshold: 0.45,
    employees: [{ id: 12, employeeCode: 'E12', fullName: 'Employee 12' }],
    templates: [{ employeeId: 12, embedding: Array.from({ length: 128 }, (_, i) => i === 0 ? 1 : 0) }],
  }
  const result = matchOfflineEmbedding(Array.from({ length: 128 }, (_, i) => i === 0 ? 1 : 0), directory)
  assert.equal(result.matched, true)
  assert.equal(result.employee.id, 12)
  assert.equal(result.similarity, 1)
})

test('does not match a vector below the configured threshold', () => {
  const directory = {
    similarityThreshold: 0.9,
    employees: [{ id: 12, employeeCode: 'E12', fullName: 'Employee 12' }],
    templates: [{ employeeId: 12, embedding: Array.from({ length: 128 }, (_, i) => i === 0 ? 1 : 0) }],
  }
  const probe = Array.from({ length: 128 }, (_, i) => i === 1 ? 1 : 0)
  const result = matchOfflineEmbedding(probe, directory)
  assert.equal(result.matched, false)
  assert.equal(result.employee, null)
})

test('rejects invalid embedding vectors', () => {
  assert.throws(() => matchOfflineEmbedding([1, 2], { templates: [], employees: [] }), /128-value/)
})
