/**
 * User-facing terminal error mapping.
 * Keep transport/server details out of the employee-facing display.
 */
export function classifyCameraError(error) {
  const name = error && typeof error === 'object' && 'name' in error
    ? String(error.name || '')
    : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return {
      kind: 'permission',
      message: 'Camera access is blocked. Allow camera permission in your browser settings, then retry.',
    }
  }
  if (name === 'NotFoundError' || name === 'NotReadableError' || name === 'OverconstrainedError') {
    return {
      kind: 'unavailable',
      message: 'The camera could not be started. Check the camera device and close other apps using it, then retry.',
    }
  }
  return {
    kind: 'unavailable',
    message: 'The camera is unavailable right now. Check the device and retry.',
  }
}

export function describePunchFailure(error) {
  const detail = typeof error === 'string'
    ? error
    : error && typeof error === 'object' && 'message' in error
      ? String(error.message || '')
      : ''
  const value = detail.toLowerCase()

  if (value.includes('review') || value.includes('stale session') || value.includes('administrator approval')) {
    return {
      kind: 'review',
      title: 'Administrator review required',
      message: 'This attendance needs administrator attention. Please contact your supervisor before trying again.',
      connectionLost: false,
    }
  }
  if (value.includes('duplicate') || value.includes('cooldown') || value.includes('wait') || value.includes('429')) {
    return {
      kind: 'cooldown',
      title: 'Please wait before trying again',
      message: 'A recent punch was detected. Wait for the indicated cooldown to finish and let the camera area clear before another scan.',
      connectionLost: false,
    }
  }
  if (value.includes('unknown') || value.includes('not recognized') || value.includes('no active employee')) {
    return {
      kind: 'unknown',
      title: 'Employee could not be verified',
      message: 'Please try again with your face clearly visible, or ask an administrator to check your enrollment.',
      connectionLost: false,
    }
  }
  if (value.includes('401') || value.includes('login token is invalid') || value.includes('login token') || value.includes('login required') || value.includes('expired or revoked')) {
    return {
      kind: 'auth',
      title: 'Terminal login expired',
      message: 'The saved terminal login is no longer valid. Sign in again to continue. No attendance punch was confirmed.',
      connectionLost: false,
      authenticationRequired: true,
    }
  }
  if (value.includes('failed to fetch') || value.includes('networkerror') || value.includes('network request failed') || value.includes('load failed') || value.includes('timeout')) {
    return {
      kind: 'connection',
      title: 'Attendance not confirmed',
      message: 'The connection was interrupted. No automatic retry was sent. Wait for the terminal to reconnect and ask an administrator to verify the punch before trying again.',
      connectionLost: true,
    }
  }
  if (value.includes('503') || value.includes('service unavailable') || value.includes('face recognition service')) {
    return {
      kind: 'service',
      title: 'Recognition service unavailable',
      message: 'The recognition service is temporarily unavailable. Please wait and contact an administrator if the problem continues.',
      connectionLost: false,
    }
  }
  return {
    kind: 'error',
    title: 'Attendance could not be confirmed',
    message: 'The attendance request was not confirmed. Please contact an administrator to verify the record before trying again.',
    connectionLost: false,
  }
}


export function describeRecognitionStatus(status) {
  if (status === 'no_face') {
    return { step: 'waiting', message: 'Face moved out of the recognition area. Please face the camera.' }
  }
  if (status === 'multiple_faces') {
    return { step: 'multiple', message: 'Multiple faces detected. Please ensure only one person is in front of the camera.' }
  }
  if (status === 'no_templates') {
    return { step: 'waiting', message: 'No employee face templates are enrolled yet. Please contact an administrator.' }
  }
  if (status === 'processing_error') {
    return { step: 'waiting', message: 'Face image quality is insufficient. Please face the camera clearly.' }
  }
  return { step: 'unknown', message: 'Employee not recognized. Please try again with your face clearly visible.' }
}
