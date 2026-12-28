export type CameraFailure = {
  kind: 'permission' | 'unavailable'
  message: string
}
export type BackendFailure = {
  kind: 'auth' | 'blocked' | 'connection' | 'service' | 'error'
  message: string
}
export function describeBackendFailure(error: unknown): BackendFailure

export type PunchFailure = {
  kind: 'review' | 'cooldown' | 'unknown' | 'auth' | 'access' | 'connection' | 'service' | 'error'
  title: string
  message: string
  connectionLost: boolean
}
export function classifyCameraError(error: unknown): CameraFailure
export function describePunchFailure(error: unknown): PunchFailure

export type RecognitionFeedback = {
  step: 'waiting' | 'multiple' | 'unknown'
  message: string
}
export function describeRecognitionStatus(status: string | undefined): RecognitionFeedback
