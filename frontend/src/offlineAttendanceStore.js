/**
 * Phase 2 offline attendance persistence.
 * Metadata only: face images/embeddings are not stored and no sync is performed.
 */
const DB_NAME = 'attendease-offline'
const DB_VERSION = 1
const PUNCH_STORE = 'pending-punches'
const DEVICE_STORE = 'device-metadata'
const DIRECTORY_STORE = 'offline-directory'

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
      if (!db.objectStoreNames.contains(DIRECTORY_STORE)) db.createObjectStore(DIRECTORY_STORE, { keyPath: 'companyId' })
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
 
async function deriveDirectoryKey(secret, salt) {
  if (!globalThis.crypto?.subtle) throw new Error('Secure browser encryption is unavailable on this device')
  if (typeof secret !== 'string' || secret.length < 16) throw new Error('Sign in again to unlock the offline employee directory')
  const material = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: 310000, hash: 'SHA-256' },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

export async function saveOfflineDirectory(bundle, encryptionSecret) {
  const companyId = Number(bundle?.company_id)
  if (!Number.isSafeInteger(companyId) || companyId <= 0) throw new Error('Offline bundle has an invalid company ID')
  if (!Array.isArray(bundle.employees) || !Array.isArray(bundle.templates)) throw new Error('Offline bundle is incomplete')
  if (!bundle.model_version || !Number.isFinite(bundle.similarity_threshold)) throw new Error('Offline recognition metadata is missing')
  const employeeIds = new Set(bundle.employees.filter(x => x && Number.isSafeInteger(x.id)).map(x => x.id))
  const templates = bundle.templates.filter(x =>
    x && employeeIds.has(x.employee_id) && Array.isArray(x.embedding)
    && x.embedding.length === 128 && x.embedding.every(Number.isFinite)
  )
  const directory = {
    companyId,
    companyName: String(bundle.company_name || ''),
    generatedAt: String(bundle.generated_at || new Date().toISOString()),
    modelVersion: String(bundle.model_version),
    similarityThreshold: Number(bundle.similarity_threshold),
    employees: bundle.employees.filter(x => employeeIds.has(x.id)).map(x => ({
      id: x.id, employeeCode: String(x.employee_code || ''), fullName: String(x.full_name || ''),
    })),
    templates: templates.map(x => ({ employeeId: x.employee_id, embedding: x.embedding })),
    terminalConfig: bundle.terminal_config || null,
  }
  if (!directory.employees.length || !directory.templates.length) throw new Error('No active employees with compatible face templates are available')
  const salt = crypto.getRandomValues(new Uint8Array(16))
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const key = await deriveDirectoryKey(encryptionSecret, salt)
  const plaintext = new TextEncoder().encode(JSON.stringify(directory))
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plaintext)
  const record = {
    companyId,
    encrypted: true,
    salt: Array.from(salt),
    iv: Array.from(iv),
    ciphertext: Array.from(new Uint8Array(ciphertext)),
    updatedAt: new Date().toISOString(),
  }
  await transact(DIRECTORY_STORE, 'readwrite', store => store.put(record))
  return { companyId, employeeCount: directory.employees.length, templateCount: directory.templates.length, generatedAt: directory.generatedAt }
}

export async function readOfflineDirectory(companyId, encryptionSecret) {
  const id = Number(companyId)
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('A valid companyId is required')
  const db = await openDatabase()
  let record
  try {
    record = await new Promise((resolve, reject) => {
      const request = db.transaction(DIRECTORY_STORE, 'readonly').objectStore(DIRECTORY_STORE).get(id)
      request.onsuccess = () => resolve(request.result || null)
      request.onerror = () => reject(request.error || new Error('Could not read offline employee directory'))
    })
  } finally { db.close() }
  if (!record) return null
  if (!record.encrypted) throw new Error('Offline employee data is not encrypted. Reconnect and prepare it again.')
  try {
    const salt = new Uint8Array(record.salt)
    const iv = new Uint8Array(record.iv)
    const key = await deriveDirectoryKey(encryptionSecret, salt)
    const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, new Uint8Array(record.ciphertext))
    const directory = JSON.parse(new TextDecoder().decode(plaintext))
    if (directory.companyId !== id) throw new Error('Company mismatch')
    return directory
  } catch {
    throw new Error('Could not unlock the offline employee directory. Sign in again while online and prepare offline data.')
  }
}

export function matchOfflineEmbedding(probe, directory) {
  if (!Array.isArray(probe) || probe.length !== 128 || !probe.every(Number.isFinite)) {
    throw new Error('A valid 128-value face embedding is required')
  }
  if (!directory || !Array.isArray(directory.templates) || !Array.isArray(directory.employees)) {
    throw new Error('Offline employee directory is unavailable')
  }
  const probeNorm = Math.sqrt(probe.reduce((sum, value) => sum + value * value, 0))
  if (!Number.isFinite(probeNorm) || probeNorm < 1e-12) throw new Error('Invalid face embedding')
  let best = null
  for (const template of directory.templates) {
    if (!Array.isArray(template.embedding) || template.embedding.length !== 128) continue
    const vector = template.embedding
    const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0))
    if (!Number.isFinite(norm) || norm < 1e-12) continue
    const score = vector.reduce((sum, value, index) => sum + (value / norm) * (probe[index] / probeNorm), 0)
    if (!best || score > best.similarity) best = { employeeId: template.employeeId, similarity: score }
  }
  if (!best) return { matched: false, employee: null, similarity: -1 }
  const employee = directory.employees.find(x => x.id === best.employeeId) || null
  const matched = Boolean(employee) && best.similarity >= directory.similarityThreshold
  return { matched, employee: matched ? employee : null, similarity: Number(best.similarity.toFixed(4)) }
}
