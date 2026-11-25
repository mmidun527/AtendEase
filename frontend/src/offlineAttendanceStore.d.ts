export type OfflinePunchInput = {
  id?: string
  companyId: number
  employeeId: number
  type: 'IN' | 'OUT'
  occurredAt?: string
  clockOffsetMs?: number | null
}
export type OfflinePunch = OfflinePunchInput & {
  id: string
  occurredAt: string
  createdAt: string
  syncStatus: 'pending'
  source: 'offline-terminal'
  clockOffsetMs: number | null
}
export function createOfflinePunch(input: OfflinePunchInput, now?: Date): OfflinePunch
export function saveOfflinePunch(input: OfflinePunchInput, now?: Date): Promise<OfflinePunch>
export function listPendingOfflinePunches(companyId: number): Promise<OfflinePunch[]>
export function countPendingOfflinePunches(companyId: number): Promise<number>
export function getOfflineStorageStatus(): Promise<{ available: boolean; persistent: boolean; error: string | null }>
export function saveOfflineDeviceMetadata(key: string, value: unknown): Promise<void>
export function readOfflineDeviceMetadata(key: string): Promise<unknown | null>

export type OfflineDirectory = {
  companyId: number
  companyName: string
  generatedAt: string
  modelVersion: string
  similarityThreshold: number
  employees: { id: number; employeeCode: string; fullName: string }[]
  templates: { employeeId: number; embedding: number[] }[]
  terminalConfig: {
    face_stability_seconds: number
    recognition_consistent_frames: number
    face_rearm_seconds: number
    punch_cooldown_minutes: number
    manual_scan_button_enabled: boolean
  } | null
}
export function saveOfflineDirectory(bundle: unknown, encryptionSecret: string): Promise<{ companyId: number; employeeCount: number; templateCount: number; generatedAt: string }>
export function readOfflineDirectory(companyId: number, encryptionSecret: string): Promise<OfflineDirectory | null>
export function matchOfflineEmbedding(probe: number[], directory: OfflineDirectory): { matched: boolean; employee: OfflineDirectory['employees'][number] | null; similarity: number }

export function matchOfflineEmbedding(probe: number[], directory: OfflineDirectory): { matched: boolean; employee: OfflineDirectory['employees'][number] | null; similarity: number }
