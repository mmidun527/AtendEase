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
