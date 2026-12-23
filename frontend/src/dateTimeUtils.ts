const TIME_ZONE = 'Asia/Kolkata'

type DateInput = string | Date | null | undefined

function parseAtendeaseDate(value: DateInput): Date | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value
  }
  if (!value) return null

  const text = String(value).trim()
  if (!text) return null

  // Treat YYYY-MM-DD as a calendar date, not as UTC midnight.
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (dateOnly) {
    const [, year, month, day] = dateOnly
    const parsed = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day), 12))
    return Number.isNaN(parsed.getTime()) ? null : parsed
  }

  // API timestamps are expected to include an offset. If a legacy timestamp
  // has no offset, interpret it in AtendEase's company timezone (India).
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)
  const normalized = !hasZone && /^\d{4}-\d{2}-\d{2}T/.test(text) ? text + '+05:30' : text
  const parsed = new Date(normalized)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}

export function formatAtendeaseDate(value: DateInput): string {
  const date = parseAtendeaseDate(value)
  if (!date) return '—'
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(date)
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value ?? ''
  return part('day') + '-' + part('month') + '-' + part('year')
}

export function formatAtendeaseTime(value: DateInput): string {
  const date = parseAtendeaseDate(value)
  if (!date) return '—'
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(date)
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find(item => item.type === type)?.value ?? ''
  const period = part('dayPeriod').toUpperCase()
  return part('hour') + ':' + part('minute') + ' ' + period
}

export function formatAtendeaseDateTime(value: DateInput): string {
  const date = formatAtendeaseDate(value)
  const time = formatAtendeaseTime(value)
  return date === '—' ? '—' : time === '—' ? date : date + ' ' + time
}
