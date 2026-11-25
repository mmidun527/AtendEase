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
