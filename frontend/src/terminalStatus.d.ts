export type CameraFailure = {
  kind: 'permission' | 'unavailable'
  message: string
}
export type PunchFailure = {
  kind: 'review' | 'cooldown' | 'unknown' | 'connection' | 'service' | 'error'
  title: string
  message: string
  connectionLost: boolean
}
export function classifyCameraError(error: unknown): CameraFailure
export function describePunchFailure(error: unknown): PunchFailure
