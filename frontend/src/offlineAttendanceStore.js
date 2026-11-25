/**
 * Phase 2 offline attendance persistence.
 * Metadata only: face images/embeddings are not stored and no sync is performed.
 */
const DB_NAME = 'attendease-offline'
const DB_VERSION = 1
const PUNCH_STORE = 'pending-punches'
const DEVICE_STORE = 'device-metadata'

export function createOfflinePunch(input, now = new Date()) {
  const companyId = Number(input?.companyId)
  const employeeId = Number(input?.employeeId)
  const type = String(input?.type || '').toUpperCase()
  if (!Number.isSafeInteger(companyId) || companyId <= 0) throw new Error('A valid companyId is required')
  if (!Number.isSafeInteger(employeeId) || employeeId <= 0) throw new Error('A valid employeeId is required')
  if (type !== 'IN' && type !== 'OUT') throw new Error('Punch type must be IN or OUT')
  const occurredDate = new Date(input.occurredAt || now.toISOString())
  if (Number.isNaN(occurredDate.getTime())) throw new Error('A valid device timestamp is required')
  return {
    id: input.id || createId(),
    companyId, employeeId, type,
    occurredAt: occurredDate.toISOString(),
    createdAt: now.toISOString(),
    syncStatus: 'pending',
    source: 'offline-terminal',
    clockOffsetMs: Number.isFinite(input.clockOffsetMs) ? input.clockOffsetMs : null,
  }
}

function createId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID()
  return 'offline-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2)
}

function openDatabase() {
  if (!globalThis.indexedDB) return Promise.reject(new Error('IndexedDB is unavailable on this device'))
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(PUNCH_STORE)) {
        const store = db.createObjectStore(PUNCH_STORE, { keyPath: 'id' })
        store.createIndex('by-company-status', ['companyId', 'syncStatus'], { unique: false })
        store.createIndex('by-employee-created', ['employeeId', 'createdAt'], { unique: false })
      }
      if (!db.objectStoreNames.contains(DEVICE_STORE)) db.createObjectStore(DEVICE_STORE, { keyPath: 'key' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('Could not open offline attendance storage'))
    request.onblocked = () => reject(new Error('Offline storage upgrade is blocked by another AtendEase tab'))
  })
}

function transact(storeName, mode, action) {
  return openDatabase().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, mode)
    let request
    try { request = action(tx.objectStore(storeName)) } catch (error) {
      db.close(); reject(error); return
    }
    tx.oncomplete = () => { db.close(); resolve(request?.result) }
    tx.onerror = () => { db.close(); reject(tx.error || new Error('Offline storage transaction failed')) }
    tx.onabort = () => { db.close(); reject(tx.error || new Error('Offline storage transaction aborted')) }
  }))
}

export async function saveOfflinePunch(input, now = new Date()) {
  const punch = createOfflinePunch(input, now)
  await transact(PUNCH_STORE, 'readwrite', store => store.add(punch))
  return punch
}

export async function listPendingOfflinePunches(companyId) {
  const id = Number(companyId)
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('A valid companyId is required')
  const db = await openDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction(PUNCH_STORE, 'readonly')
        .objectStore(PUNCH_STORE).index('by-company-status').getAll([id, 'pending'])
      request.onsuccess = () => resolve(request.result || [])
      request.onerror = () => reject(request.error || new Error('Could not read pending attendance'))
    })
  } finally { db.close() }
}

export async function countPendingOfflinePunches(companyId) {
  return (await listPendingOfflinePunches(companyId)).length
}

export async function getOfflineStorageStatus() {
  try {
    const db = await openDatabase()
    db.close()
    return { available: true, persistent: true, error: null }
  } catch (error) {
    return { available: false, persistent: false, error: error instanceof Error ? error.message : 'Offline storage unavailable' }
  }
}

export async function saveOfflineDeviceMetadata(key, value) {
  if (!key || typeof key !== 'string') throw new Error('A metadata key is required')
  await transact(DEVICE_STORE, 'readwrite', store => store.put({ key, value, updatedAt: new Date().toISOString() }))
}

export async function readOfflineDeviceMetadata(key) {
  const db = await openDatabase()
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction(DEVICE_STORE, 'readonly').objectStore(DEVICE_STORE).get(key)
      request.onsuccess = () => resolve(request.result?.value ?? null)
      request.onerror = () => reject(request.error || new Error('Could not read device metadata'))
    })
  } finally { db.close() }
}
