
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || ''

function apiUrl(path: string) {
  return `${API_BASE_URL}${path}`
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
    throw new Error(data.detail || `Request failed (${response.status})`)
  }
  return response.blob()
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

  exportMonthly: async (year: number, month: number, departmentId?: number, employeeId?: number) => {
    const token = sessionStorage.getItem('attendease_admin_token') || ''
    const response = await fetch(
      apiUrl(`/api/reports/monthly/export?${monthlyReportParams(year, month, departmentId, employeeId).toString()}`),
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

  pendingPunches: () => request<{
    count:number; pending_punches:{
      id:number;employee_id:number;employee_code:string;full_name:string;
      captured_at:string;confidence:number;source:string;session_id:number;
      session_started_at:string;session_age_hours:number;
    }[];
  }>('/api/admin/attendance/pending-punches'),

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

  resolveStaleSession: (id:number,payload:{action:'record_out'|'void_in';occurred_at?:string;reason:string}) =>
    request<{message:string;session_id:number;status:string}>(`/api/admin/attendance/sessions/${id}/resolve`, {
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
  effective_from: string
}

export type TerminalConfig = {
  face_stability_seconds:number
  recognition_consistent_frames:number
  face_rearm_seconds:number
  punch_cooldown_minutes:number
  manual_scan_button_enabled:boolean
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
  get: () => request<AttendanceSettings>('/api/admin/settings'),
  save: (payload: AttendanceSettings) => request<AttendanceSettings>('/api/admin/settings', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  }),
  terminalConfig: () => request<TerminalConfig>('/api/terminal/config'),
}



export type CompanySettings = {id:number;name:string;is_active:boolean;created_at:string|null}
export type ManagedAccount = {id:number;username:string;role:'admin'|'terminal';is_active:boolean;created_at:string;is_current:boolean}
export type ShiftRule = {
  id:number;name:string;required_hours:number;start_time:string|null;end_time:string|null;
  applies_from:string|null;grace_period_minutes:number;is_default:boolean;is_active:boolean;
  assigned_employee_count?:number
}
export type ShiftAssignment = {
  employee_id:number;employee_code:string;full_name:string;department_id:number|null;
  department_name:string;shift_id:number|null;shift_name:string;required_hours:number|null;
  effective_from:string|null
}
export type WeeklyScheduleDay = {weekday:number;day_type:'working_day'|'weekly_off'}
export type AnnualHoliday = {
  id:number;month:number;day:number;title:string;effective_from:string;is_active:boolean
}
export type CalendarPreviewEntry = {
  id:number;calendar_date:string;title:string;day_type:string;source:string
}

export const configurationApi = {
  company:()=>request<CompanySettings>('/api/admin/company'),
  saveCompany:(name:string)=>request<CompanySettings>('/api/admin/company',{
    method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({name}),
  }),
  accounts:()=>request<ManagedAccount[]>('/api/admin/accounts'),
  renameOwnAccount:(username:string)=>request<{message:string;username:string}>('/api/admin/account',{
    method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({username}),
  }),
  changePassword:(current_password:string,new_password:string)=>request<{message:string}>('/api/admin/account/change-password',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({current_password,new_password}),
  }),
  setAccountActive:(id:number,is_active:boolean)=>request<ManagedAccount>('/api/admin/accounts/'+id+'/status',{
    method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({is_active}),
  }),
  shifts:()=>request<ShiftRule[]>('/api/admin/shifts'),
  createShift:(payload:Omit<ShiftRule,'id'|'assigned_employee_count'>)=>request<ShiftRule>('/api/admin/shifts',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
  }),
  updateShift:(id:number,payload:Omit<ShiftRule,'id'|'assigned_employee_count'>)=>request<ShiftRule>('/api/admin/shifts/'+id,{
    method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
  }),
  assignShift:(id:number,payload:{employee_ids:number[];department_id:number|null;effective_from:string;reason:string})=>
    request<{assigned_count:number;employee_ids:number[];effective_from:string}>('/api/admin/shifts/'+id+'/assign',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
    }),
  shiftAssignments:(onDate?:string)=>request<ShiftAssignment[]>('/api/admin/shifts/assignments'+(onDate?'?on_date='+onDate:'')),
  weeklySchedule:()=>request<{schedule:WeeklyScheduleDay[]}>('/api/admin/calendar/weekly'),
  saveWeeklySchedule:(schedule:WeeklyScheduleDay[],effective_from:string)=>
    request<{message:string;generated:number;updated:number;removed:number;through:string}>('/api/admin/calendar/weekly',{
      method:'PUT',headers:{'Content-Type':'application/json'},body:JSON.stringify({schedule,effective_from}),
    }),
  annualHolidays:()=>request<AnnualHoliday[]>('/api/admin/calendar/annual-holidays'),
  createAnnualHoliday:(payload:{month:number;day:number;title:string;effective_from:string})=>
    request<AnnualHoliday>('/api/admin/calendar/annual-holidays',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
    }),
  updateAnnualHoliday:(id:number,payload:{month:number;day:number;title:string;effective_from:string;is_active:boolean})=>
    request<AnnualHoliday>('/api/admin/calendar/annual-holidays/'+id,{
      method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
    }),
  deactivateAnnualHoliday:(id:number)=>request<{message:string;future_records_removed:number}>(
    '/api/admin/calendar/annual-holidays/'+id+'/deactivate',{method:'POST'}),
  calendarPreview:(year:number,month:number)=>request<CalendarPreviewEntry[]>(
    '/api/admin/calendar/preview?year='+year+'&month='+month),
  editManualCalendar:(id:number,payload:{calendar_date:string;title:string;day_type:string})=>
    request<CalendarEntry>('/api/admin/calendar/manual/'+id,{
      method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
    }),
  settingsRevisions:()=>request<{id:number;effective_from:string;created_by:string}[]>('/api/admin/settings/revisions'),
}

// Phase 14 Developer Console API. Developer access uses its own token.
export type DeveloperCompany = {
  company_id:number; company_name:string; created_at:string|null; is_active:boolean;
  plan_id:number|null; plan_name:string; max_employees:number; max_admins:number; storage_limit_mb:number;
  subscription_expires_at:string|null; employees:number; active_employees:number; admins:number;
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
  if(!response.ok) throw new Error(data.detail||`Request failed (${response.status})`)
  return data as T
}
export const developerApi = {
  login:async(username:string,password:string)=>{
    const response=await fetch(apiUrl('/api/developer/login'),{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({username,password})})
    const data=await response.json().catch(()=>({}))
    if(!response.ok) throw new Error(data.detail||'Developer login failed')
    return data as {access_token:string;token_type:string;role:string;username:string;expires_in:number}
  },
  overview:()=>developerRequest<DeveloperOverviewData>('/api/developer/overview'),
  updateCompany:(id:number,payload:Record<string,unknown>)=>developerRequest<{message:string}>(`/api/developer/companies/${id}`,{method:'PATCH',body:JSON.stringify(payload)}),
  plans:()=>developerRequest<SubscriptionPlan[]>('/api/developer/plans'),
  createPlan:(payload:Omit<SubscriptionPlan,'id'>)=>developerRequest<SubscriptionPlan>('/api/developer/plans',{method:'POST',body:JSON.stringify(payload)}),
  updatePlan:(id:number,payload:Omit<SubscriptionPlan,'id'>)=>developerRequest<{message:string}>(`/api/developer/plans/${id}`,{method:'PATCH',body:JSON.stringify(payload)}),
  audit:()=>developerRequest<any[]>('/api/developer/audit?limit=200'),
  system:()=>developerRequest<any>('/api/developer/system'),
}
