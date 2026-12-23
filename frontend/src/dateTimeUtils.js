const TIME_ZONE = 'Asia/Kolkata'

function parseAtendeaseDate(value) {
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value
  if (value === null || value === undefined || value === '') return null

  const text = String(value).trim()
  if (!text) return null

  // Calendar dates must not shift to the previous day through UTC conversion.
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (dateOnly) {
    const [, year, month, day] = dateOnly
    const parsed = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), 12))
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  // Offset-free legacy timestamps are interpreted as India local time.
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)
  const normalized = !hasZone && /^\d{4}-\d{2}-\d{2}T/.test(text) ? text + '+05:30' : text
  const parsed = new Date(normalized)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export function formatAtendeaseDate(value) {
  const date = parseAtendeaseDate(value)
  if (!date) return '—'
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE, day: '2-digit', month: '2-digit', year: 'numeric',
  }).formatToParts(date)
  const part = type => parts.find(item => item.type === type)?.value ?? ''
  return part('day') + '-' + part('month') + '-' + part('year')
}

export function formatAtendeaseTime(value) {
  const date = parseAtendeaseDate(value)
  if (!date) return '—'
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: TIME_ZONE, hour: '2-digit', minute: '2-digit', hour12: true,
  }).formatToParts(date)
  const part = type => parts.find(item => item.type === type)?.value ?? ''
  return part('hour') + ':' + part('minute') + ' ' + part('dayPeriod').toUpperCase()
}

export function formatAtendeaseDateTime(value) {
  const date = formatAtendeaseDate(value)
  const time = formatAtendeaseTime(value)
  return date === '—' ? '—' : time === '—' ? date : date + ' ' + time
}
