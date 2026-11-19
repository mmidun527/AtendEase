export function formatDurationMinutes(minutes) {
  const value = Math.max(0, Math.round(Number(minutes) || 0))
  return String(Math.floor(value / 60)).padStart(2, '0') + ':' + String(value % 60).padStart(2, '0')
}

export function formatSignedDurationMinutes(minutes) {
  const value = Math.round(Number(minutes) || 0)
  const sign = value > 0 ? '+' : value < 0 ? '−' : ''
  return sign + formatDurationMinutes(Math.abs(value))
}
