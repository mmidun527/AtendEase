
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || ''

function apiUrl(path: string) {
  return `${API_BASE_URL}${path}`
}

const BACKEND_WAKE_ATTEMPTS = 12
const BACKEND_WAKE_RETRY_MS = 2500
const BACKEND_WAKE_REQUEST_TIMEOUT_MS = 15000

/**
 * Render may need time to resume a sleeping service. Poll the read-only health
 * endpoint before sending credentials so a cold-start failure never repeats a
 * login POST or increments failed-login counters.
 */
async function waitForBackendReady(onStatus?: (message: string) => void): Promise<void> {
  let lastError = 'The server has not responded yet.'

  for (let attempt = 0; attempt < BACKEND_WAKE_ATTEMPTS; attempt += 1) {
    onStatus?.(
      attempt === 0
        ? 'Connecting to AtendEase…'
        : `Waking up the AtendEase server… (${attempt + 1}/${BACKEND_WAKE_ATTEMPTS})`
    )

    const controller = new AbortController()
    const timeout = window.setTimeout(
      () => controller.abort(),
      BACKEND_WAKE_REQUEST_TIMEOUT_MS
    )

    try {
      const response = await fetch(apiUrl('/api/health'), {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: controller.signal,
      })
      const health = await response.json().catch(() => null)

      if (response.ok && health?.status === 'ok') {
        onStatus?.('Server is ready. Signing in securely…')
        return
      }

      lastError = `Server is starting (HTTP ${response.status}).`
    } catch (error) {
      lastError = error instanceof Error && error.name === 'AbortError'
        ? 'The server is taking longer than usual to respond.'
        : 'Waiting for the AtendEase server to become available.'
    } finally {
      window.clearTimeout(timeout)
    }

    if (attempt < BACKEND_WAKE_ATTEMPTS - 1) {
      await new Promise(resolve => window.setTimeout(resolve, BACKEND_WAKE_RETRY_MS))
    }
  }

  throw new Error(
    `AtendEase is taking longer than usual to wake up. Please wait a minute and try signing in again. ${lastError}`
  )
}

export type Department = {
  id: number
  name: string
  is_active: boolean
}

export type DepartmentDetails = Department & {
  created_at: string | null
  total_employees: number
  active_employees: number
  inactive_employees: number
  face_enrolled_employees: number
  employees_requiring_face_enrollment: number
  employees: Employee[]
}

export type DepartmentAssignmentHistory = {
  id: number
  department_id: number | null
  department_name: string
  effective_from: string
  effective_to: string | null
  created_at: string | null
  created_by: string
  reason: string
}

export type EmployeeDepartmentHistory = {
  employee_id: number
  employee_code: string
  full_name: string
  current_department_id: number | null
  assignments: DepartmentAssignmentHistory[]
}

export type Employee = {
  id: number
  employee_code: string
  full_name: string
  department_id: number | null
  department_name?: string | null
  is_active: boolean
  created_at: string
  enrollment_image_count: number
  face_enrollment_status: 'complete' | 'needs_attention' | 'not_enrolled'
  recognition_ready: boolean
}

export type EmployeeStatistics = {
  total_employees: number
  active_employees: number
  inactive_employees: number
  face_enrolled_employees: number
  employees_requiring_face_enrollment: number
}

export type EmployeeProfile = {
  employee: Employee
  attendance_summary: {
    history_days: number
    employee_created_date: string
    scheduled_days: number
    days_present: number
    absent_days: number
    attendance_rate: number
    total_worked_minutes: number
  }
  history: {
    work_date: string
    status: string
    first_in: string | null
    last_out: string | null
    worked_minutes: number
    required_minutes: number
    extra_minutes: number
    sessions: number
    open_session: boolean
    calendar_day_type: string
    is_scheduled_workday: boolean
  }[]
}

export type EmployeeImportPreview = {
  total_rows: number
  valid_rows: number
  invalid_rows: number
  warning_rows: number
  rows: {
    row_number: number
    employee_code: string
    full_name: string
    department_name: string
    department_id: number | null
    valid: boolean
    errors: string[]
    warnings: string[]
  }[]
}

export type EmployeeImportResult = {
  imported_count: number
  failed_count: number
  imported: { row_number: number; employee_code: string; status: string; message: string }[]
  failed: { row_number: number; employee_code: string; status: string; message: string }[]
  warnings: { row_number: number; employee_code: string; messages: string[] }[]
}

async function requestBlob(url: string): Promise<Blob> {
  const token = sessionStorage.getItem('attendease_admin_token')
  const headers = new Headers()
  if (token) headers.set('Authorization', `Bearer ${token}`)
  const response = await fetch(apiUrl(url), { headers })
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    throw new Error(typeof data.detail === 'string' ? data.detail : data.detail?.message || `Request failed (${response.status})`)
  }
  return response.blob()
}

export class ApiRequestError extends Error {
  readonly status: number
  readonly code?: string

  constructor(status: number, message: string, code?: string) {
    super(message)
    this.name = 'ApiRequestError'
    this.status = status
    this.code = code
  }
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
    const detail = data?.detail
    const message = typeof detail === 'string'
      ? detail
      : typeof detail?.message === 'string'
        ? detail.message
        : `Request failed (${response.status})`
    const code = typeof detail?.code === 'string' ? detail.code : undefined
    throw new ApiRequestError(response.status, message, code)
  }

  return data as T
}

// Department and Employee APIs

export const api = {
  departments: (includeInactive = false) =>
    request<Department[]>(`/api/departments?include_inactive=${includeInactive}`),

  departmentDetails: (id: number) =>
    request<DepartmentDetails>(`/api/departments/${id}`),

  createDepartment: (name: string) =>
    request<Department>('/api/departments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }),

  renameDepartment: (id: number, name: string) =>
    request<Department>(`/api/departments/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    }),

  deactivateDepartment: (id: number, payload: {
    action: 'move' | 'unassign'
    destination_department_id?: number | null
    reason: string
  }) =>
    request<{
      id: number
      is_active: boolean
      affected_employee_count: number
      active_employee_count: number
      inactive_employee_count: number
      destination_department_id: number | null
    }>(`/api/departments/${id}/deactivate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  reactivateDepartment: (id: number) =>
    request<Department>(`/api/departments/${id}/reactivate`, { method: 'POST' }),

  assignDepartmentEmployees: (departmentId: number, payload: {
    employee_ids: number[]
    reason: string
  }) =>
    request<{
      changed_employee_ids: number[]
      unchanged_employee_ids: number[]
      changed_count: number
      selected_count: number
      active_employee_count: number
      inactive_employee_count: number
      destination_department_id: number | null
    }>(`/api/departments/${departmentId}/assign-employees`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  employeeDepartmentHistory: (id: number) =>
    request<EmployeeDepartmentHistory>(`/api/employees/${id}/department-history`),

  employees: (filters: {
    includeInactive?: boolean
    search?: string
    departmentId?: number | null
    employmentStatus?: string
    faceEnrollmentStatus?: string
  } = {}) => {
    const params = new URLSearchParams()
    params.set('include_inactive', String(filters.includeInactive ?? false))
    if (filters.search?.trim()) params.set('search', filters.search.trim())
    if (filters.departmentId) params.set('department_id', String(filters.departmentId))
    if (filters.employmentStatus && filters.employmentStatus !== 'all') params.set('employment_status', filters.employmentStatus)
    if (filters.faceEnrollmentStatus && filters.faceEnrollmentStatus !== 'all') params.set('face_enrollment_status', filters.faceEnrollmentStatus)
    return request<Employee[]>(`/api/employees?${params.toString()}`)
  },

  employeeStats: () => request<EmployeeStatistics>('/api/employees/stats'),

  employeeProfile: (id: number, historyDays = 30) =>
    request<EmployeeProfile>(`/api/employees/${id}/profile?history_days=${historyDays}`),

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

  employeeImportTemplate: () => requestBlob('/api/employees/import-template'),
  exportEmployees: (format: 'csv' | 'xlsx', includeInactive = true) =>
    requestBlob(`/api/employees/export?format=${format}&include_inactive=${includeInactive}`),

  previewEmployeeImport: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return request<EmployeeImportPreview>('/api/employees/import/preview', { method: 'POST', body: form })
  },

  importEmployees: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return request<EmployeeImportResult>('/api/employees/import', { method: 'POST', body: form })
  },

  updateEmployee: (
    id: number,
    payload: Partial<
      Pick<Employee, 'full_name' | 'department_id' | 'is_active'> & { department_change_reason?: string }
    >
  ) =>
    request<Employee>(`/api/employees/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),

  uploadEnrollment: (id: number, images: Blob[], replaceExisting = false) => {
    const form = new FormData()
    form.append('replace_existing', String(replaceExisting))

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
  status?: 'matched' | 'unknown_face' | 'no_face' | 'multiple_faces' | 'no_templates' | 'processing_error'
  message?: string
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

  recognize: (blob: Blob, issuePunchToken = true) => {
    const form = new FormData()
    form.append('image', blob, 'face-snapshot.jpg')
    return request<RecognitionResult>(
      `/api/face/recognize?issue_punch_token=${issuePunchToken}`,
      { method: 'POST', body: form }
    )
  },

  checkEmployeeStoredFace: (employeeId: number, image: Blob) => {
    const form = new FormData()
    form.append('image', image, 'employee-sample.jpg')
    return request<RecognitionResult & {
      expected_employee_id: number
      expected_employee_code: string
      expected_full_name: string
      is_expected_employee: boolean
    }>(`/api/employees/${employeeId}/face-sample-check`, {
      method: 'POST', body: form,
    })
  },

  detectFaceCount: (blob: Blob) => {
    const form = new FormData()
    form.append('image', blob, 'presence-frame.jpg')
    return request<{ face_count: number }>('/api/face/detect-count', {
      method: 'POST', body: form,
    })
  },
}

// Phase 17 company administrator overview
export type OverviewDashboardData = {
  company_name: string
  work_date: string
  timezone: string
  snapshot: {
    present_today: number
    currently_inside: number
    absent_today: number
    active_employees: number
  }
  action_required: {
    pending_punch_approvals: number
    stale_or_unclosed_sessions: number
    employees_without_face_enrollment: number
    total: number
  }
  trend: {
    work_date: string
    present: number
    absent: number
    scheduled: number
  }[]
  recent_activity: {
    id: number
    employee_id: number
    employee_code: string
    employee_name: string
    department: string
    event_type: 'IN' | 'OUT'
    occurred_at: string
    source: string
  }[]
  setup: {
    departments_complete: boolean
    employees_complete: boolean
    face_enrollment_complete: boolean
    show_checklist: boolean
  }
}

export const dashboardApi = {
  overview: () => request<OverviewDashboardData>('/api/admin/overview'),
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
  is_upcoming?: boolean
  is_completed_attendance_date?: boolean
  department_id?: number | null
  department?: string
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
    short_hours?: number
    employees_with_overtime?: number
    total_ot_hours: number
  }
}

export type PunchStatus = {
  employee_id: number
  employee_code: string
  full_name: string
  last_event: 'IN' | 'OUT' | null
  last_event_at: string | null
  next_punch: 'IN' | 'OUT' | 'REVIEW'
  session_status?: 'none' | 'open' | 'stale_pending_review'
  session_age_hours?: number | null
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
  is_voided?: boolean
  department_id?: number | null
  department?: string
  record_status?: 'valid' | 'voided'
}

export type AttendanceAnalytics = {
  start_date: string
  end_date: string
  summary: {
    active_employees: number
    scheduled_employee_days: number
    present_employee_days: number
    absent_employee_days: number
    short_hours_employee_days: number
    attendance_percentage: number
    total_overtime_hours: number
  }
  daily: {
    work_date: string
    scheduled: number
    present: number
    absent: number
    short_hours: number
    overtime_hours: number
    attendance_percentage: number
  }[]
  departments: {
    department_id: number | null
    department: string
    scheduled: number
    present: number
    absent: number
    short_hours: number
    overtime_hours: number
    attendance_percentage: number
  }[]
  employees: {
    employee_id: number
    employee_code: string
    full_name: string
    department: string
    scheduled_days: number
    present_days: number
    absent_days: number
    short_hours_days: number
    worked_minutes: number
    overtime_hours: number
    attendance_percentage: number
  }[]
}

export type AttendanceEventFilters = {
  startDate?: string
  endDate?: string
  departmentId?: number | null
  search?: string
  eventType?: 'IN' | 'OUT' | 'all'
  source?: string
  timeFrom?: string
  timeTo?: string
  recordStatus?: 'all' | 'valid' | 'voided'
  sort?: 'asc' | 'desc'
  employeeId?: number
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

  autoPunch: (payload: { employee_id:number; confidence:number; punch_token:string }) =>
    request<{
      status?:'pending_admin_review'|'recorded';
      message:string; event_id?:number; employee_id:number; employee_code:string;
      full_name:string; event_type?:'IN'|'OUT'; occurred_at?:string; observed_at?:string;
      pending_punch_id?:number; next_punch?:'IN'|'OUT';
    }>('/api/attendance/auto-punch', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload),
    }),

  day: (date: string) =>
    request<AttendanceDay>(
      `/api/attendance/day?work_date=${date}`
    ),

  events: (date: string, filters: AttendanceEventFilters = {}) => {
    const params = new URLSearchParams()
    if (filters.startDate || filters.endDate) {
      if (filters.startDate) params.set('start_date', filters.startDate)
      if (filters.endDate) params.set('end_date', filters.endDate)
    } else {
      params.set('work_date', date)
    }
    if (filters.departmentId) params.set('department_id', String(filters.departmentId))
    if (filters.search?.trim()) params.set('search', filters.search.trim())
    if (filters.eventType && filters.eventType !== 'all') params.set('event_type', filters.eventType)
    if (filters.source && filters.source !== 'all') params.set('source', filters.source)
    if (filters.timeFrom) params.set('time_from', filters.timeFrom)
    if (filters.timeTo) params.set('time_to', filters.timeTo)
    if (filters.recordStatus && filters.recordStatus !== 'all') params.set('record_status', filters.recordStatus)
    if (filters.sort) params.set('sort', filters.sort)
    if (filters.employeeId) params.set('employee_id', String(filters.employeeId))
    params.set('limit', '1000')
    return request<PunchEvent[]>(`/api/attendance/events?${params.toString()}`)
  },

  analytics: (startDate: string, endDate: string, departmentId?: number | null) => {
    const params = new URLSearchParams({ start_date: startDate, end_date: endDate })
    if (departmentId) params.set('department_id', String(departmentId))
    return request<AttendanceAnalytics>(`/api/admin/attendance/analytics?${params.toString()}`)
  },

  export: (scope: 'daily' | 'punches', format: 'csv' | 'xlsx', filters: {
    workDate?: string
    startDate?: string
    endDate?: string
    departmentId?: number | null
    employeeId?: number | null
    search?: string
    status?: string
    overtimeOnly?: boolean
    eventType?: 'IN' | 'OUT' | 'all'
    source?: string
    timeFrom?: string
    timeTo?: string
    recordStatus?: 'all' | 'valid' | 'voided'
    sort?: 'asc' | 'desc'
  } = {}) => {
    const params = new URLSearchParams({ scope, format })
    if (filters.workDate) params.set('work_date', filters.workDate)
    if (filters.startDate) params.set('start_date', filters.startDate)
    if (filters.endDate) params.set('end_date', filters.endDate)
    if (filters.departmentId) params.set('department_id', String(filters.departmentId))
    if (filters.employeeId) params.set('employee_id', String(filters.employeeId))
    if (filters.search?.trim()) params.set('search', filters.search.trim())
    if (filters.status && filters.status !== 'all') params.set('status', filters.status)
    if (filters.overtimeOnly) params.set('overtime_only', 'true')
    if (filters.eventType && filters.eventType !== 'all') params.set('event_type', filters.eventType)
    if (filters.source && filters.source !== 'all') params.set('source', filters.source)
    if (filters.timeFrom) params.set('time_from', filters.timeFrom)
    if (filters.timeTo) params.set('time_to', filters.timeTo)
    if (filters.recordStatus && filters.recordStatus !== 'all') params.set('record_status', filters.recordStatus)
    if (filters.sort) params.set('sort', filters.sort)
    return requestBlob(`/api/admin/attendance/export?${params.toString()}`)
  },
}

// Monthly Reports APIs
export type MonthlyEmployeeSummary = {
  employee_id: number
  employee_code: string
  full_name: string
  department_id: number | null
  department: string
  is_active: boolean
  days_present: number
  present_scheduled_days: number
  days_present_excluding_short: number
  short_hours_days: number
  scheduled_workdays: number
  absent_days: number
  calendar_off_days: number
  worked_on_off_days: number
  days_with_extra_time: number
  incomplete_days: number
  days_with_records: number
  total_worked_minutes: number
  total_worked_hours: number
  total_extra_minutes: number
  total_short_minutes: number
  total_ot_minutes: number
  total_ot_hours: number
  attendance_percentage: number
}

export type MonthlyPunchLogEntry = {
  id: number
  employee_id: number
  employee_code: string
  full_name: string
  event_type: 'IN' | 'OUT'
  occurred_at: string
  confidence: number | null
  source: string
  is_voided: boolean
}

export type MonthlyDailyDetail = AttendanceRow & {
  department: string
  department_id: number | null
  is_active: boolean
  is_upcoming: boolean
}

export type MonthlyCompanySummary = {
  active_employee_count: number
  employees_attended: number
  present_days: number
  absent_days: number
  scheduled_workdays: number
  attendance_percentage: number
  total_overtime_minutes: number
  total_overtime_hours: number
  total_worked_minutes: number
  short_hours_occurrences: number
  total_short_minutes: number
}

export type MonthlyDepartmentSummary = {
  department_id: number | null
  department: string
  total_employees: number
  employees_attended: number
  present_days: number
  absent_days: number
  scheduled_workdays: number
  attendance_percentage: number
  total_overtime_minutes: number
  total_overtime_hours: number
  short_hours_occurrences: number
  average_worked_minutes: number
}

export type MonthlyTrendPoint = {
  work_date: string
  scheduled: number
  present: number
  absent: number
  overtime_minutes: number
  overtime_hours: number
  attendance_percentage: number
}

export type MonthlyReport = {
  year: number
  month: number
  month_name: string
  company_name: string
  as_of_date: string
  employee_count: number
  summary: MonthlyEmployeeSummary[]
  daily: MonthlyDailyDetail[]
  punch_log: MonthlyPunchLogEntry[]
  company_summary: MonthlyCompanySummary
  departments: MonthlyDepartmentSummary[]
  daily_trend: MonthlyTrendPoint[]
  attendance_distribution: { label: string; count: number }[]
  previous_month: {
    year: number
    month: number
    month_name: string
    as_of_date: string
    company_summary: MonthlyCompanySummary
    departments: MonthlyDepartmentSummary[]
  }
  filters: {
    department_id: number | null
    employee_id: number | null
  }
}

function monthlyReportParams(year: number, month: number, departmentId?: number, employeeId?: number): URLSearchParams {
  const params = new URLSearchParams({ year: String(year), month: String(month) })
  if (departmentId !== undefined) params.set('department_id', String(departmentId))
  if (employeeId !== undefined) params.set('employee_id', String(employeeId))
  return params
}

export const reportsApi = {
  monthly: (year: number, month: number, departmentId?: number, employeeId?: number) =>
    request<MonthlyReport>(
      `/api/reports/monthly?${monthlyReportParams(year, month, departmentId, employeeId).toString()}`
    ),

  staleSessionsForExport: (year: number, month: number, departmentId?: number, employeeId?: number) =>
    request<{stale_session_count:number;has_stale_sessions:boolean}>(
      `/api/reports/monthly/export-warning?${monthlyReportParams(year, month, departmentId, employeeId).toString()}`
    ),

  exportMonthly: async (year: number, month: number, departmentId?: number, employeeId?: number, allowStale = false) => {
    const token = sessionStorage.getItem('attendease_admin_token') || ''
    const params = monthlyReportParams(year, month, departmentId, employeeId)
    if (allowStale) params.set('allow_stale', 'true')
    const response = await fetch(
      apiUrl(`/api/reports/monthly/export?${params.toString()}`),
      { headers: { Authorization: `Bearer ${token}` } },
    )
    if (!response.ok) {
      const data = await response.json().catch(() => ({}))
      throw new Error(data.detail || `Export failed (${response.status})`)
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

export type CompanyProfile = {
  name: string
  username: string
  email: string | null
  contact_number: string | null
  address: string | null
  gstin: string | null
  created_at: string | null
}

export type SubscriptionStatus = {
  status: 'active' | 'grace_period' | 'expired'
  grace_days_remaining: number
  grace_ends_at: string | null
  subscription_starts_at: string | null
  subscription_expires_at: string | null
}

export const adminApi = {
  subscriptionStatus: () => request<SubscriptionStatus>('/api/auth/subscription-status'),
  companyProfile: () => request<CompanyProfile>('/api/admin/company-profile'),
  updateCompanyProfile: (payload: Pick<CompanyProfile, 'name' | 'contact_number' | 'address' | 'gstin'>) =>
    request<CompanyProfile & { message: string }>('/api/admin/company-profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  terminalSessions: () => request<{sessions:TerminalSessionRow[]}>('/api/admin/terminal-sessions'),
  androidTerminalDevices: () => request<AndroidTerminalDevice[]>('/api/admin/terminal-devices'),
  resetAndroidTerminalBinding: (deviceId:number) => request<{message:string;device_id:number}>(`/api/admin/terminal-devices/${deviceId}/reset-binding`,{method:'POST'}),
  revokeAndroidTerminalDevice: (deviceId:number) => request<{message:string;device_id:number}>(`/api/admin/terminal-devices/${deviceId}/revoke`,{method:'POST'}),
  renewTerminalSession: (sessionId:string) => request<{message:string;expires_at:string}>(`/api/admin/terminal-sessions/${encodeURIComponent(sessionId)}/renew`,{method:'POST'}),
  revokeTerminalSession: (sessionId:string) => request<{message:string}>(`/api/admin/terminal-sessions/${encodeURIComponent(sessionId)}/revoke`,{method:'POST'}),
  renewAllTerminalSessions: () => request<{message:string;renewed_count:number;expires_at:string}>('/api/admin/terminal-sessions/renew-all',{method:'POST'}),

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

  login: async (username: string, password: string, onStatus?: (message: string) => void) => {
    await waitForBackendReady(onStatus)
    return request<{
      access_token: string
      token_type: string
      expires_in: number
      username: string
      role: string
      company_id?: number
      company_name?: string
      force_password_reset?: boolean
      subscription_status?: 'active' | 'grace_period' | 'expired'
      grace_days_remaining?: number
      grace_ends_at?: string | null
    }>('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
  },

  audit: () =>
    request<AuditEntry[]>('/api/admin/audit?limit=200'),

  pendingPunches: () => request<{
    count:number; pending_punches:{
      id:number;employee_id:number;employee_code:string;full_name:string;
      captured_at:string;confidence:number;source:string;session_id:number;
      session_started_at:string;session_age_hours:number;
    }[];
  }>('/api/admin/attendance/pending-punches'),

  offlinePunchReviews: () => request<{
    count:number; offline_punches:{
      id:number;employee_id:number;employee_code:string;full_name:string;
      event_type:'IN'|'OUT';captured_at:string|null;confidence:number;reason:string|null;received_at:string;
      session_id:number;session_started_at:string|null;session_age_hours:number|null;additional_pending_count:number;
    }[];
  }>('/api/admin/attendance/offline-punch-reviews'),

  resolveOfflinePunchReview: async (id:number,payload:{
    action:'close_previous_and_start_new'|'use_pending_as_previous_out';
    previous_out_at?:string;reason:string;
  }) => {
    // A Render free instance may sleep while the admin dashboard is open.
    // Wake it with a safe health check before sending this state-changing POST.
    await waitForBackendReady()
    try {
      return await request<{
        message:string;receipt_id:number;action:string;captured_at:string;
        previous_out_at:string;new_in_at:string|null;
      }>(`/api/admin/attendance/offline-punch-reviews/${id}/resolve`,{
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
      })
    } catch (error) {
      if (error instanceof TypeError && /fetch/i.test(error.message)) {
        throw new Error('The AtendEase server became unreachable while saving. Please check your connection and try again. Your review has not been confirmed.')
      }
      throw error
    }
  },

  resolvePendingPunch: (id:number,payload:{
    action:'close_previous_and_start_new'|'use_pending_as_previous_out';
    previous_out_at?:string;reason:string;
  }) => request<{
    message:string;pending_punch_id:number;action:string;captured_at:string;
    previous_out_at:string;new_in_at:string|null;
  }>(`/api/admin/attendance/pending-punches/${id}/resolve`,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
  }),

  staleSessions: () => request<{
    count:number; threshold_hours:number; sessions: {
      id:number; employee_id:number; employee_code:string; full_name:string;
      in_event_id:number; started_at:string; age_hours:number; status:string;
      recent_activity:{id:number;event_type:'IN'|'OUT';occurred_at:string;source:string}[];
    }[];
  }>('/api/admin/attendance/sessions/review'),

  resolveStaleSession: (id:number,payload:{action:'record_out'|'accept_existing'|'void_in';occurred_at?:string;reason:string}) =>
    request<{message:string;session_id:number;status:string;reclassified_event_count:number}>(`/api/admin/attendance/sessions/${id}/resolve`, {
      method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload),
    }),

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

  createManualEvent: (payload: {
    employee_id: number
    event_type: 'IN' | 'OUT'
    occurred_at: string
    reason: string
  }) => request<TestingPunch>('/api/admin/attendance/events', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  }),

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

  deleteEvent: (id: number, reason: string) =>
    request<{ message: string }>(
      `/api/admin/attendance/events/${id}?reason=${encodeURIComponent(reason)}`,
      { method: 'DELETE' }
    ),

  correctionHistory: (id: number) =>
    request<{ history: {
      actor: string
      created_at: string
      reason: string | null
      before: { event_type?: string; occurred_at?: string }
      after: { event_type?: string; occurred_at?: string }
    }[] }>(`/api/admin/attendance/events/${id}/corrections`),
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
  max_open_session_hours: number
  punch_cooldown_minutes: number
  face_stability_seconds: number
  recognition_consistent_frames: number
  face_rearm_seconds: number
  manual_scan_button_enabled: boolean
}

export type TerminalSessionRow = {
  session_id:string; user_id:number; username:string; company_id:number; company_name?:string;
  company_active?:boolean; user_active?:boolean; is_active?:boolean;
  created_at:string|null; last_activity_at:string|null; expires_at:string|null;
  ip_address:string|null; status:'Active'|'Expired'|'Revoked';
}

export type AndroidTerminalDevice = {
  id: number
  username: string
  device_name: string
  is_active: boolean
  registered_at: string | null
  last_seen_at: string | null
}

export type TerminalConfig = {
  face_stability_seconds:number
  recognition_consistent_frames:number
  face_rearm_seconds:number
  punch_cooldown_minutes:number
  manual_scan_button_enabled:boolean
}

export type TerminalOfflineBundle = {
  company_id:number
  company_name:string
  generated_at:string
  model_version:string
  similarity_threshold:number
  employees:{id:number;employee_code:string;full_name:string}[]
  templates:{employee_id:number;embedding:number[]}[]
  terminal_config:TerminalConfig
}


export const authApi = {
  bootstrap: () =>
    request<{ registration_open: boolean }>(
      '/api/auth/bootstrap-status'
    ),

  checkCompanyUsername: (username: string) =>
    request<{ available: boolean; message: string }>('/api/auth/check-username', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username }),
    }),

  checkCompanyEmail: (google_id_token: string) =>
    request<{ available: boolean; email: string; message: string }>('/api/auth/check-company-email', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ google_id_token }),
    }),

  registerCompany: (payload: { company_name: string; username: string; google_id_token: string; password: string }) =>
    request<{ id: number; username: string; role: string; company_name: string; company_id: number }>('/api/auth/register-company', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
    }),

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

  changePassword: (current_password: string, new_password: string) =>
    request<{ message: string }>('/api/auth/change-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ current_password, new_password }),
    }),
}

export type NotificationConfig = {
  available: boolean
  public_key: string
  enabled: boolean
  active_devices: number
}

export type NotificationHistoryItem = {
  id: number
  event_type: string
  title: string
  body: string
  created_at: string
  read_at: string | null
}

export type NotificationHistoryResponse = {
  notifications: NotificationHistoryItem[]
  total: number
  unread_count: number
}

export const notificationsApi = {
  history: () => request<NotificationHistoryResponse>('/api/admin/notifications/history'),
  markRead: (id: number) => request<{id:number;read_at:string}>(`/api/admin/notifications/${id}/read`, { method: 'POST' }),
  markAllRead: () => request<{updated:number;read_at:string}>('/api/admin/notifications/read-all', { method: 'POST' }),
  config: () => request<NotificationConfig>('/api/admin/notifications/config'),
  subscribe: (subscription: PushSubscriptionJSON) => request<{enabled:boolean;message:string}>(
    '/api/admin/notifications/subscriptions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(subscription),
    }
  ),
  unsubscribe: (subscription: PushSubscriptionJSON) => request<{enabled:boolean;message:string}>(
    '/api/admin/notifications/subscriptions', {
      method: 'DELETE', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(subscription),
    }
  ),
}

export const settingsApi = {
  get: () => request<AttendanceSettings>('/api/admin/settings'),
  save: (payload: AttendanceSettings) => request<AttendanceSettings>('/api/admin/settings', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }),
  terminalConfig: () => request<TerminalConfig>('/api/terminal/config'),
  offlineBundle: () => request<TerminalOfflineBundle>('/api/terminal/offline-bundle'),
}


// Phase 14 Developer Console API. Developer access uses its own token.
export type DeveloperCompany = {
  company_id:number; company_name:string; created_at:string|null; is_active:boolean;
  plan_id:number|null; plan_name:string; max_employees:number; max_admins:number; storage_limit_mb:number;
  subscription_starts_at:string|null; subscription_expires_at:string|null; subscription_status:string;
  employees:number; active_employees:number; admins:number;
  accounts:number; punch_events:number; storage_bytes:number; storage_mb:number;
}
export type DeveloperOverviewData = {
  company_count:number; active_company_count:number; suspended_company_count:number;
  account_count:number; employee_count:number; active_employee_count:number;
  punch_event_count:number; storage_bytes:number; companies:DeveloperCompany[];
}
export type SubscriptionPlan = {
  id:number; name:string; monthly_price:number; annual_price:number; max_employees:number;
  max_admins:number; storage_limit_mb:number; features:string[]; is_active:boolean;
}
const developerRequest = async <T,>(path:string, options?:RequestInit):Promise<T> => {
  const token=sessionStorage.getItem('attendease_admin_token')||''
  const headers=new Headers(options?.headers||{})
  headers.set('Authorization',`Bearer ${token}`)
  if(options?.body && !(options.body instanceof FormData)) headers.set('Content-Type','application/json')
  const response=await fetch(apiUrl(path),{...options,headers})
  const data=await response.json().catch(()=>({}))
  if(!response.ok) {
    const detail=data?.detail
    const message=typeof detail==='string'
      ? detail
      : typeof detail?.message==='string'
        ? detail.message
        : `Request failed (${response.status})`
    throw new Error(message)
  }
  return data as T
}

export type DeveloperSaasOverview = {
  period:string; bucket:string;
  stats:{total_companies:number;active_companies:number;suspended_companies:number;total_employees:number;total_users:number;total_admins:number};
  registrations:{period:string;count:number}[];
  status_breakdown:{status:string;count:number}[];
  recent_companies:(DeveloperCompany & {name?:string;company_id:number;created_at:string|null;is_active:boolean})[];
  attention:{company_id:number;name:string;reason:string;is_active:boolean;created_at:string|null}[];
}
export type DeveloperCompanyListResponse = {total:number;page:number;page_size:number;pages:number;companies:any[]}
export type DeveloperEmployeeRow = {
  id:number
  employee_code:string
  full_name:string
  department_id:number|null
  department_name:string|null
  is_active:boolean
  created_at:string|null
}
export type DeveloperEmployeeListResponse = {
  total:number
  page:number
  page_size:number
  pages:number
  employees:DeveloperEmployeeRow[]
}
export type DeveloperEmployeeDeletePreview = {
  company_id:number
  employee:{id:number;employee_code:string;full_name:string;department_name:string|null;is_active:boolean}
  related_record_counts:Record<string,number>
  enrollment_folder_exists:boolean
}
export type DeveloperEmployeeDeleteResult = {
  message:string
  company_id:number
  employee:DeveloperEmployeeDeletePreview['employee']
  deleted_related_records:Record<string,number>
  biometric_files_removed:boolean
  audit_recorded:boolean
}

export const developerApi = {
  terminalSessions:(params:{company_id?:number;search?:string}={})=>developerRequest<{sessions:TerminalSessionRow[]}>('/api/developer/terminal-sessions?'+new URLSearchParams(Object.entries(params).filter(([,v])=>v!==undefined).map(([k,v])=>[k,String(v)] as [string,string])).toString()),
  renewTerminalSession:(sessionId:string)=>developerRequest<{message:string;expires_at:string}>(`/api/developer/terminal-sessions/${encodeURIComponent(sessionId)}/renew`,{method:'POST'}),
  revokeTerminalSession:(sessionId:string)=>developerRequest<{message:string}>(`/api/developer/terminal-sessions/${encodeURIComponent(sessionId)}/revoke`,{method:'POST'}),
  renewAllTerminalSessions:(companyId?:number)=>developerRequest<{message:string;renewed_count:number;expires_at:string}>('/api/developer/terminal-sessions/renew-all'+(companyId?('?company_id='+companyId):''),{method:'POST'}),

  saasOverview:(period:string='30d')=>developerRequest<DeveloperSaasOverview>(`/api/developer/saas-overview?period=${encodeURIComponent(period)}`),
  companyList:(params:{search?:string;status?:string;sort?:string;created_after?:string;created_before?:string;min_employees?:number;max_employees?:number;page?:number;page_size?:number})=>developerRequest<DeveloperCompanyListResponse>('/api/developer/companies/list?'+new URLSearchParams(Object.entries(params).filter(([,v])=>v!==undefined).map(([k,v])=>[k,String(v)] as [string,string])).toString()),
  createCompany:(payload:{company_name:string;admin_username:string;admin_password:string})=>developerRequest<{company_id:number;name:string;admin_username:string}>(`/api/developer/companies/create`,{method:'POST',body:JSON.stringify(payload)}),
  companyProfile:(id:number)=>developerRequest<any>(`/api/developer/companies/${id}/profile`),
  companyAccessHistory:(id:number,page=1,page_size=25)=>developerRequest<any>(`/api/developer/companies/${id}/access-history?page=${page}&page_size=${page_size}`),
  suspendCompany:(id:number,payload:{reason:string;expires_at?:string|null})=>developerRequest<any>(`/api/developer/companies/${id}/access/suspend`,{method:'POST',body:JSON.stringify(payload)}),
  reactivateCompany:(id:number,reason='Access restored by Developer.')=>developerRequest<any>(`/api/developer/companies/${id}/access/reactivate`,{method:'POST',body:JSON.stringify({reason})}),
  editCompanySuspension:(id:number,payload:{reason:string;expires_at?:string|null})=>developerRequest<any>(`/api/developer/companies/${id}/access/suspension`,{method:'PATCH',body:JSON.stringify(payload)}),
  users:(params:{search?:string;company_id?:number;role?:string;status?:string;sort?:string;page?:number;page_size?:number})=>developerRequest<any>('/api/developer/users?'+new URLSearchParams(Object.entries(params).filter(([,v])=>v!==undefined).map(([k,v])=>[k,String(v)] as [string,string])).toString()),
  userProfile:(id:number)=>developerRequest<any>(`/api/developer/users/${id}`),
  userSessions:(id:number,page=1,page_size=25)=>developerRequest<any>(`/api/developer/users/${id}/sessions?page=${page}&page_size=${page_size}`),
  userEvents:(id:number,page=1,page_size=25)=>developerRequest<any>(`/api/developer/users/${id}/events?page=${page}&page_size=${page_size}`),
  platformUserEvents:(params:{company_id?:number;event_type?:string;result?:string;start_date?:string;end_date?:string;page?:number;page_size?:number}={})=>developerRequest<any>('/api/developer/user-events?'+new URLSearchParams(Object.entries(params).filter(([,v])=>v!==undefined).map(([k,v])=>[k,String(v)] as [string,string])).toString()),
  deactivateUser:(id:number,reason='Account deactivated by Developer.')=>developerRequest<any>(`/api/developer/users/${id}/deactivate`,{method:'POST',body:JSON.stringify({reason})}),
  reactivateUser:(id:number,reason='Account reactivated by Developer.')=>developerRequest<any>(`/api/developer/users/${id}/reactivate`,{method:'POST',body:JSON.stringify({reason})}),
  lockUser:(id:number,payload:{duration_minutes:number;reason:string})=>developerRequest<any>(`/api/developer/users/${id}/lock`,{method:'POST',body:JSON.stringify(payload)}),
  unlockUser:(id:number,reason='Account unlocked by Developer.')=>developerRequest<any>(`/api/developer/users/${id}/unlock`,{method:'POST',body:JSON.stringify({reason})}),
  forcePasswordReset:(id:number,reason='Password reset required by Developer.')=>developerRequest<any>(`/api/developer/users/${id}/force-password-reset`,{method:'POST',body:JSON.stringify({reason})}),
  revokeUserSessions:(id:number,reason='Sessions revoked by Developer.')=>developerRequest<any>(`/api/developer/users/${id}/revoke-sessions`,{method:'POST',body:JSON.stringify({reason})}),
  login:async(username:string,password:string,onStatus?:(message:string)=>void)=>{
    await waitForBackendReady(onStatus)
    const response=await fetch(apiUrl('/api/developer/login'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username,password})})
    const data=await response.json().catch(()=>({}))
    if(!response.ok) throw new Error(data.detail||'Developer login failed')
    return data as {access_token:string;token_type:string;role:string;username:string;expires_in:number}
  },
  overview:()=>developerRequest<DeveloperOverviewData>('/api/developer/overview'),
  companyDeletePreview:(id:number)=>developerRequest<{
    company_id:number;company_name:string;company_email:string|null;is_active:boolean;
    counts_by_table:Record<string,number>;total_database_records:number;employee_count:number;
    biometric_file_count:number;biometric_storage_bytes:number;
  }>(`/api/developer/companies/${id}/permanent-delete-preview`),
  permanentlyDeleteCompany:(id:number,confirm_company_name:string)=>developerRequest<{
    message:string;company:{company_id:number;company_name:string;company_email:string|null};
    deleted_related_records:Record<string,number>;biometric_files_removed:boolean;audit_recorded:boolean;
  }>(`/api/developer/companies/${id}/permanent-delete`,{method:'POST',body:JSON.stringify({confirm_company_name})}),
  updateCompany:(id:number,payload:Record<string,unknown>)=>developerRequest<{message:string}>(`/api/developer/companies/${id}`,{method:'PATCH',body:JSON.stringify(payload)}),
  plans:()=>developerRequest<SubscriptionPlan[]>('/api/developer/plans'),
  createPlan:(payload:Omit<SubscriptionPlan,'id'>)=>developerRequest<SubscriptionPlan>('/api/developer/plans',{method:'POST',body:JSON.stringify(payload)}),
  updatePlan:(id:number,payload:Omit<SubscriptionPlan,'id'>)=>developerRequest<{message:string}>(`/api/developer/plans/${id}`,{method:'PATCH',body:JSON.stringify(payload)}),
  audit:()=>developerRequest<any[]>('/api/developer/audit?limit=200'),
    auditEvents:(params:{search?:string;action?:string;entity_type?:string;start_date?:string;end_date?:string;page?:number;page_size?:number}={})=>developerRequest<any>('/api/developer/audit/events?'+new URLSearchParams(Object.entries(params).filter(([,v])=>v!==undefined).map(([k,v])=>[k,String(v)] as [string,string])).toString()),
    developerProfile:()=>developerRequest<any>('/api/developer/settings/profile'),
    updateDeveloperProfile:(payload:{current_password:string;username:string})=>developerRequest<any>('/api/developer/settings/profile',{method:'PUT',body:JSON.stringify(payload)}),
    changeDeveloperPassword:(payload:{current_password:string;new_password:string})=>developerRequest<any>('/api/developer/settings/password',{method:'POST',body:JSON.stringify(payload)}),
    developerSessions:()=>developerRequest<any>('/api/developer/settings/sessions'),
    logoutAllDeveloperSessions:()=>developerRequest<any>('/api/developer/settings/sessions/logout-all',{method:'POST'}),
    updateDeveloperSecurity:(payload:{current_password:string;session_ttl_hours:number})=>developerRequest<any>('/api/developer/settings/security',{method:'PUT',body:JSON.stringify(payload)}),
  system:()=>developerRequest<any>('/api/developer/system'),
  monitoring:()=>developerRequest<any>('/api/developer/monitoring'),
  companyEmployees:(companyId:number,search='',page=1,pageSize=100)=>developerRequest<DeveloperEmployeeListResponse>(
    `/api/developer/companies/${companyId}/employees?${new URLSearchParams({search,page:String(page),page_size:String(pageSize)}).toString()}`
  ),
  employeeDeletePreview:(companyId:number,employeeId:number)=>developerRequest<DeveloperEmployeeDeletePreview>(
    `/api/developer/companies/${companyId}/employees/${employeeId}/permanent-delete-preview`
  ),
  permanentlyDeleteEmployee:(companyId:number,employeeId:number,payload:{confirm_employee_code:string;reason:string})=>developerRequest<DeveloperEmployeeDeleteResult>(
    `/api/developer/companies/${companyId}/employees/${employeeId}/permanent-delete`,
    {method:'POST',body:JSON.stringify(payload)}
  ),
  sandbox:()=>developerRequest<any>("/api/developer/sandbox"),
  testingEmployees:(companyId:number)=>developerRequest<Employee[]>(`/api/developer/companies/${companyId}/testing/employees`),
  testingPunches:(companyId:number,year:number,month:number)=>developerRequest<TestingPunch[]>(`/api/developer/companies/${companyId}/testing/punches?year=${year}&month=${month}`),
  createTestingPunch:(companyId:number,payload:{employee_id:number;event_type:'IN'|'OUT';occurred_at:string})=>developerRequest<TestingPunch>(`/api/developer/companies/${companyId}/testing/punches`,{method:'POST',body:JSON.stringify(payload)}),
  bulkTestingPunches:(companyId:number,payload:{employee_id:number;rows:{event_type:'IN'|'OUT';occurred_at:string}[]})=>developerRequest<{created_count:number;message:string}>(`/api/developer/companies/${companyId}/testing/punches/bulk`,{method:'POST',body:JSON.stringify(payload)}),
  deleteTestingPunch:(companyId:number,id:number)=>developerRequest<{message:string}>(`/api/developer/companies/${companyId}/testing/punches/${id}`,{method:'DELETE'}),
}
