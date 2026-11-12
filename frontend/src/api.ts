
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || ''

function apiUrl(path: string) {
  return `${API_BASE_URL}${path}`
}

export type Department = {
  id: number
  name: string
  is_active: boolean
}

export type Employee = {
  id: number
  employee_code: string
  full_name: string
  department_id: number | null
  is_active: boolean
  created_at: string
  enrollment_image_count: number
}

async function request<T>(
  url: string,
  options?: RequestInit
): Promise<T> {
  const token = sessionStorage.getItem('attendease_admin_token')
  const headers = new Headers(options?.headers || {})

  if (token) {
    headers.set('Authorization', `Bearer ${token}`)
  }

  const response = await fetch(apiUrl(url), {
    ...options,
    headers,
  })

  const data = await response.json().catch(() => ({}))

  if (!response.ok) {
    throw new Error(data.detail || `Request failed (${response.status})`)
  }

  return data as T
}

// Department and Employee APIs

export const api = {
  departments: () =>
    request<Department[]>('/api/departments'),

  createDepartment: (name: string) =>
    request<Department>('/api/departments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }),

  employees: (includeInactive = false) =>
    request<Employee[]>(
      `/api/employees?include_inactive=${includeInactive}`
    ),

  createEmployee: (payload: {
    employee_code: string
    full_name: string
    department_id: number | null
  }) =>
    request<Employee>('/api/employees', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  updateEmployee: (
    id: number,
    payload: Partial<
      Pick<Employee, 'full_name' | 'department_id' | 'is_active'>
    >
  ) =>
    request<Employee>(`/api/employees/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  uploadEnrollment: (id: number, images: Blob[]) => {
    const form = new FormData()

    images.forEach((image, index) => {
      form.append('images', image, `capture-${index + 1}.jpg`)
    })

    return request<{
      message: string
      saved_count: number
      recognition_ready: boolean
    }>(`/api/employees/${id}/face-enrollment`, {
      method: 'POST',
      body: form,
    })
  },
}

// Face Recognition APIs

export type RecognitionResult = {
  matched: boolean
  employee_id: number | null
  employee_code: string | null
  full_name: string | null
  similarity: number
  threshold: number
  model_version: string
  punch_token: string | null
}

export const faceApi = {
  createTemplate: (employeeId: number) =>
    request<{
      message: string
      employee_code: string
      processed_images: number
      recognition_ready: boolean
    }>(
      `/api/employees/${employeeId}/face-template`,
      { method: 'POST' }
    ),

  recognize: (blob: Blob) => {
    const form = new FormData()
    form.append('image', blob, 'face-snapshot.jpg')

    return request<RecognitionResult>(
      '/api/face/recognize',
      {
        method: 'POST',
        body: form,
      }
    )
  },
}

// Attendance APIs

export type AttendanceRow = {
  employee_id: number
  employee_code: string
  full_name: string
  work_date: string
  first_in: string | null
  last_out: string | null
  total_minutes: number
  total_hours: number
  required_minutes: number
  required_hours: number
  extra_minutes: number
  ot_hours: number
  status: string
  open_session: boolean
  has_punch: boolean
  calendar_day_type: string
  calendar_title: string | null
  is_scheduled_workday: boolean
  is_absent: boolean
  is_calendar_off: boolean
  sessions: {
    in_at: string
    out_at: string | null
    minutes: number
    in_event_id: number
    out_event_id: number | null
  }[]
}

export type AttendanceDay = {
  work_date: string
  employees: AttendanceRow[]
  totals: {
    employee_count: number
    present: number
    absent: number
    calendar_off: number
    scheduled_workdays: number
    completed: number
    in_progress: number
    total_ot_hours: number
  }
}

export type PunchStatus = {
  employee_id: number
  employee_code: string
  full_name: string
  last_event: 'IN' | 'OUT' | null
  last_event_at: string | null
  next_punch: 'IN' | 'OUT'
}

export type PunchEvent = {
  id: number
  employee_id: number
  employee_code: string
  full_name: string
  event_type: 'IN' | 'OUT'
  occurred_at: string
  confidence: number | null
  source: string
}

export const attendanceApi = {
  status: (employeeId: number) =>
    request<PunchStatus>(
      `/api/attendance/status/${employeeId}`
    ),

  punch: (payload: {
    employee_id: number
    event_type: 'IN' | 'OUT'
    confidence: number
    punch_token: string
    source?: string
  }) =>
    request<{
      message: string
      event_id: number
      next_punch: 'IN' | 'OUT'
      occurred_at: string
    }>('/api/attendance/punch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  day: (date: string) =>
    request<AttendanceDay>(
      `/api/attendance/day?work_date=${date}`
    ),

  events: (date: string) =>
    request<PunchEvent[]>(
      `/api/attendance/events?work_date=${date}`
    ),
}

// Monthly Reports APIs

export type MonthlyEmployeeSummary = {
  employee_id: number
  employee_code: string
  full_name: string
  department: string
  is_active: boolean
  days_present: number
  days_present_excluding_short: number
  short_hours_days: number
  scheduled_workdays: number
  absent_days: number
  calendar_off_days: number
  worked_on_off_days: number
  days_with_extra_time: number
  incomplete_days: number
  total_worked_minutes: number
  total_worked_hours: number
  total_extra_minutes: number
  total_ot_hours: number
}

export type MonthlyReport = {
  year: number
  month: number
  month_name: string
  employee_count: number
  summary: MonthlyEmployeeSummary[]
}

export const reportsApi = {
  monthly: (year: number, month: number) =>
    request<MonthlyReport>(
      `/api/reports/monthly?year=${year}&month=${month}`
    ),

  exportMonthly: async (year: number, month: number) => {
    const token = sessionStorage.getItem('attendease_admin_token') || ''

    const response = await fetch(
      apiUrl(`/api/reports/monthly/export?year=${year}&month=${month}`),
      {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      }
    )

    if (!response.ok) {
      const data = await response.json().catch(() => ({}))
      throw new Error(
        data.detail || `Export failed (${response.status})`
      )
    }

    return response.blob()
  },
}

// Admin APIs

export type AuditEntry = {
  id: number
  actor_username: string
  action: string
  entity_type: string
  entity_id: string | null
  reason: string | null
  details: string | null
  created_at: string
}

export type CalendarEntry = {
  id: number
  calendar_date: string
  title: string
  day_type: string
  created_by: string
}

export type TestingPunch = {
  id: number
  employee_id: number
  employee_code: string
  full_name: string
  event_type: 'IN' | 'OUT'
  occurred_at: string
}

export const adminApi = {
  testingPunches: (year: number, month: number) =>
    request<TestingPunch[]>(
      `/api/admin/testing/punches?year=${year}&month=${month}`
    ),

  createTestingPunch: (payload: {
    employee_id: number
    event_type: 'IN' | 'OUT'
    occurred_at: string
  }) =>
    request<TestingPunch>('/api/admin/testing/punches', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  deleteTestingPunch: (id: number) =>
    request<{ message: string }>(
      `/api/admin/testing/punches/${id}`,
      { method: 'DELETE' }
    ),

  bulkTestingPunches: (payload: {
    employee_id: number
    rows: {
      event_type: 'IN' | 'OUT'
      occurred_at: string
    }[]
  }) =>
    request<{
      created_count: number
      message: string
    }>('/api/admin/testing/punches/bulk', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  login: (username: string, password: string) =>
    request<{
      access_token: string
      token_type: string
      expires_in: number
      username: string
      role: string
      company_name?: string
    }>('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    }),

  audit: () =>
    request<AuditEntry[]>('/api/admin/audit?limit=200'),

  calendar: (year: number, month: number) =>
    request<CalendarEntry[]>(
      `/api/admin/calendar?year=${year}&month=${month}`
    ),

  addCalendar: (payload: {
    calendar_date: string
    title: string
    day_type: string
  }) =>
    request<CalendarEntry>('/api/admin/calendar', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  deleteCalendar: (id: number) =>
    request<{ message: string }>(
      `/api/admin/calendar/${id}`,
      { method: 'DELETE' }
    ),

  correctEvent: (
    id: number,
    payload: {
      event_type: 'IN' | 'OUT'
      occurred_at: string
      reason: string
    }
  ) =>
    request<{ message: string }>(
      `/api/admin/attendance/events/${id}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }
    ),
}

// Attendance Settings APIs

export type AttendanceSettings = {
  standard_required_hours: number
  night_required_hours: number
  night_window_start: string
  night_window_end: string
  night_window_enabled: boolean
  ot_minimum_minutes: number
  ot_half_hour_threshold: number
  attendance_day_start: string
}

export const authApi = {
  bootstrap: () =>
    request<{ registration_open: boolean }>(
      '/api/auth/bootstrap-status'
    ),

  register: (payload: {
    company_name: string
    username: string
    role: 'admin' | 'terminal'
    password: string
  }) =>
    request<{
      id: number
      username: string
      role: string
      company_name: string
    }>('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
}

export const settingsApi = {
  get: () =>
    request<AttendanceSettings>('/api/admin/settings'),

  save: (payload: AttendanceSettings) =>
    request<AttendanceSettings>('/api/admin/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
}
