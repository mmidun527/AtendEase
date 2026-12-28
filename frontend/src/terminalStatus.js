/**
 * Classify backend failures by their actual HTTP status, not by broad keyword
 * matching. In particular, a generic server message containing "expired" or
 * "revoked" must never force a user back to the sign-in screen.
 */
export function describeBackendFailure(error) {
  const status = Number(error && typeof error === 'object' && 'status' in error ? error.status : 0)
  const detail = error && typeof error === 'object' && 'message' in error
    ? String(error.message || '')
    : ''
  const value = detail.toLowerCase()

  if (status === 401) {
    return {
      kind: 'auth',
      message: 'Your sign-in is no longer valid. Please sign in again to continue.',
    }
  }
  if (status === 403 || status === 423) {
    if (value.includes('subscription')) {
      return { kind: 'blocked', message: 'This company subscription is not active. Please contact your company administrator.' }
    }
    if (value.includes('suspend') || value.includes('workspace unavailable')) {
      return { kind: 'blocked', message: 'This company workspace is currently unavailable. Please contact AtendEase support.' }
    }
    if (status === 423 || value.includes('temporarily locked')) {
      return { kind: 'blocked', message: 'This account is temporarily locked. Please contact your company administrator.' }
    }
    if (value.includes('device') && (value.includes('revoked') || value.includes('registered'))) {
      return { kind: 'blocked', message: 'This terminal is no longer authorised. Please contact your company administrator.' }
    }
    return { kind: 'blocked', message: 'This account does not currently have permission to use the attendance terminal. Please contact your administrator.' }
  }
  if (status >= 500) {
    return {
      kind: 'service',
      message: 'The attendance server is temporarily having a problem. Please wait a moment and try again.',
    }
  }
  if (error instanceof TypeError || /failed to fetch|networkerror|network request failed|load failed|timeout/i.test(value)) {
    return {
      kind: 'connection',
      message: 'We cannot reach the attendance server. Check the internet connection and try again.',
    }
  }
  if (status === 404) {
    return {
      kind: 'error',
      message: 'The attendance service could not find the requested information. Refresh the page; if this continues, contact support.',
    }
  }
  return {
    kind: 'error',
    message: 'Something unexpected stopped the attendance service. Please refresh the page and try again. If it continues, contact support.',
  }
}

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
  const status = Number(error && typeof error === 'object' && 'status' in error ? error.status : 0)
  if (status === 401 || value.includes('login token is invalid') || value.includes('login token') || value.includes('login required')) {
    return {
      kind: 'auth',
      title: 'Sign-in required',
      message: 'Your sign-in is no longer valid. Please sign in again. No attendance punch was confirmed.',
      connectionLost: false,
      authenticationRequired: true,
    }
  }
  if (status === 403 || status === 423) {
    return {
      kind: 'access',
      title: 'Attendance access unavailable',
      message: status === 423
        ? 'This account is temporarily locked. Please contact your company administrator.'
        : 'This account is not currently allowed to record attendance. Please contact your company administrator.',
      connectionLost: false,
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
  if (status >= 500 || value.includes('503') || value.includes('service unavailable') || value.includes('face recognition service')) {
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
