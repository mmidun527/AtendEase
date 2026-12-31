import { useEffect, useRef, useState } from 'react'
import type { ReactNode, FormEvent } from 'react'
import {
  Activity, Users, Clock3, CalendarDays, FileSpreadsheet, Settings, Power,
  ScanFace, ShieldCheck, Wifi, WifiOff, Building2, Plus, Search, Pencil, RotateCcw, History, ArrowRightLeft,
  Camera, X, UserRound, RefreshCw, Trash2, CheckCircle2, AlertCircle, Menu,
  Maximize2, Minimize2, Download, Upload, Eye, ArrowLeft, ArrowRight, Bell, BellOff, CircleHelp
} from 'lucide-react'
import { api, faceApi, attendanceApi, type Department, type DepartmentDetails, type Employee, type EmployeeStatistics, type EmployeeDepartmentHistory, type EmployeeProfile, type EmployeeImportPreview, type EmployeeImportResult, type RecognitionResult, type AttendanceDay, type PunchEvent, type PunchStatus, reportsApi, type MonthlyReport, adminApi, type AuditEntry, type CalendarEntry, authApi, settingsApi, notificationsApi, type NotificationConfig, type AttendanceSettings, type CompanyProfile, developerApi, type DeveloperOverviewData, type DeveloperCompany, type SubscriptionPlan, dashboardApi, type OverviewDashboardData } from './api'
import { classifyCameraError, describeBackendFailure, describePunchFailure, describeRecognitionStatus } from './terminalStatus.js'
import { formatDurationMinutes, formatSignedDurationMinutes } from './monthlyReportUtils.js'
import { filterDepartmentEmployees, getDepartmentMetrics, getSelectedEmployeeCounts, validateAssignmentReason, validateDepartmentName } from './departmentUtils.js'
import { formatAtendeaseDate, formatAtendeaseTime, formatAtendeaseDateTime } from './dateTimeUtils.js'


function LoadingSpinner({size=16,label,className=''}:{size?:number;label?:string;className?:string}) {
  return <span className={`ae-loading-indicator ${className}`} role="status" aria-label={label||'Loading'}><span className="ae-loading-spinner" style={{width:size,height:size}} aria-hidden="true"/>{label&&<span>{label}</span>}</span>
}

function LoadingState({label}:{label:string}) {
  return <div className="ae-loading-state"><LoadingSpinner size={22} label={label}/></div>
}

type Page = 'Overview' | 'Employees' | 'Departments' | 'Attendance' | 'Terminal setup' | 'Monthly reports' | 'Settings' | 'Testing' | 'Session review' | 'Notifications'

const navGroups = [
  { label: 'OVERVIEW', items: [
    { label: 'Overview' as Page, icon: Activity },
  ]},
  { label: 'ATTENDANCE MANAGEMENT', items: [
    { label: 'Attendance' as Page, icon: Clock3 },
    { label: 'Session review' as Page, icon: AlertCircle },
    { label: 'Terminal setup' as Page, icon: ScanFace },
  ]},
  { label: 'PEOPLE MANAGEMENT', items: [
    { label: 'Employees' as Page, icon: Users },
    { label: 'Departments' as Page, icon: Building2 },
  ]},
  { label: 'REPORTING', items: [
    { label: 'Monthly reports' as Page, icon: FileSpreadsheet },
  ]},
  { label: 'ADMINISTRATION', items: [
    { label: 'Settings' as Page, icon: Settings },
    { label: 'Notifications' as Page, icon: Bell },
  ]},
]

type OnboardingStep = {
  eyebrow: string
  title: string
  description: string
  page: Page
}

const ONBOARDING_STEPS: OnboardingStep[] = [
  { eyebrow: 'WELCOME', title: 'Welcome to AtendEase!', description: 'Let’s set up your attendance workspace together. I’ll introduce the important areas, then guide you through creating your first department and employee.', page: 'Overview' },
  { eyebrow: 'YOUR WORKSPACE', title: 'Your daily overview', description: 'This is your starting point. You can see attendance activity, employee status and useful shortcuts from here.', page: 'Overview' },
  { eyebrow: 'PEOPLE MANAGEMENT', title: 'Your employee directory', description: 'Employees is where you add team members, update their details and manage face enrollment. Employee actions are available from each row.', page: 'Employees' },
  { eyebrow: 'ORGANISATION', title: 'Departments keep teams organised', description: 'Create departments and assign employees to the right team. You can change assignments later without losing attendance history.', page: 'Departments' },
  { eyebrow: 'ATTENDANCE', title: 'Review daily attendance', description: 'Use Attendance to review punches, working time and employee status. Session review helps you investigate incomplete or unusual attendance sessions.', page: 'Attendance' },
  { eyebrow: 'REPORTING', title: 'Understand your reports', description: 'Monthly reports provide employee and department summaries, working hours and overtime, with Excel export for your records.', page: 'Monthly reports' },
  { eyebrow: 'ADMINISTRATION', title: 'Company settings and help', description: 'Settings contains company details, attendance rules, working calendar, accounts, terminal access and Help & Tour.', page: 'Settings' },
  { eyebrow: 'STEP 1 · ORGANISE YOUR TEAM', title: 'Create your first department', description: 'Choose Add department, enter a name such as Production or Office, and save it. This guide will continue automatically after it is created.', page: 'Departments' },
  { eyebrow: 'STEP 2 · ADD YOUR PEOPLE', title: 'Create your first employee', description: 'Open Add employee, enter the employee ID and name, select a department, and save. I’ll wait for the employee record to be created.', page: 'Employees' },
  { eyebrow: 'GREAT WORK', title: 'Your first employee is created', description: 'Excellent! You can edit the employee’s name and department later, and manage their face enrollment from the employee record.', page: 'Employees' },
  { eyebrow: 'STEP 3 · YOUR ATTENDANCE TERMINAL', title: 'Let’s prepare your first scan', description: 'AtendEase uses the Android app as the primary face-scanning terminal. Open the download page on your company phone, install the app and sign in with your company credentials.', page: 'Terminal setup' },
  { eyebrow: 'ALL SET', title: 'You’re ready to go!', description: 'Your workspace is ready. You can restart this guide any time from Settings → Help & Tour. Happy attendance tracking!', page: 'Terminal setup' },
]

type AppDialogRequest =
  | { kind: 'confirm'; title: string; message: string; resolve: (value: boolean) => void }
  | { kind: 'prompt'; title: string; message: string; resolve: (value: string | null) => void }

let appDialogPresenter: ((request: AppDialogRequest) => void) | null = null

function appConfirm(message: string, title = 'Confirm action'): Promise<boolean> {
  return new Promise(resolve => {
    if (!appDialogPresenter) { resolve(false); return }
    appDialogPresenter({ kind: 'confirm', title, message, resolve })
  })
}

function appPrompt(message: string, title = 'Enter a reason'): Promise<string | null> {
  return new Promise(resolve => {
    if (!appDialogPresenter) { resolve(null); return }
    appDialogPresenter({ kind: 'prompt', title, message, resolve })
  })
}

function MonthlyReportsPage() {
  const now = new Date()
  const [month, setMonth] = useState(String(now.getFullYear()) + '-' + String(now.getMonth() + 1).padStart(2, '0'))
  const [report, setReport] = useState<MonthlyReport | null>(null)
  const [tab, setTab] = useState<'overview' | 'departments' | 'employees' | 'daily' | 'punches'>('overview')
  const [loading, setLoading] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [exportWarningCount, setExportWarningCount] = useState<number | null>(null)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [departmentFilter, setDepartmentFilter] = useState('all')
  const [employeeFilter, setEmployeeFilter] = useState('all')
  const [dailySearch, setDailySearch] = useState('')
  const [dailyStatus, setDailyStatus] = useState('all')
  const [dailyPage, setDailyPage] = useState(1)
  const dailyPageSize = 15
  const [departments, setDepartments] = useState<Department[]>([])
  const [allEmployees, setAllEmployees] = useState<Employee[]>([])
  const [directoryError, setDirectoryError] = useState('')
  const [directoryLoaded, setDirectoryLoaded] = useState(false)
  const [punchEmployee, setPunchEmployee] = useState('all')
  const [editingMonthlyPunch, setEditingMonthlyPunch] = useState<MonthlyReport['punch_log'][number] | null>(null)
  const [monthlyPunchType, setMonthlyPunchType] = useState<'IN' | 'OUT'>('IN')
  const [monthlyPunchTime, setMonthlyPunchTime] = useState('')
  const [monthlyPunchReason, setMonthlyPunchReason] = useState('')
  const [savingMonthlyPunch, setSavingMonthlyPunch] = useState(false)
  const [showCreateMonthlyPunch, setShowCreateMonthlyPunch] = useState(false)
  const [newPunchEmployee, setNewPunchEmployee] = useState('')
  const [newPunchType, setNewPunchType] = useState<'IN' | 'OUT'>('IN')
  const [newPunchTime, setNewPunchTime] = useState('')
  const [newPunchReason, setNewPunchReason] = useState('')
  const [creatingMonthlyPunch, setCreatingMonthlyPunch] = useState(false)
  const [year, monthNumber] = month.split('-').map(Number)

  const departmentId = departmentFilter === 'all'
    ? undefined
    : departmentFilter === 'unassigned' ? 0 : Number(departmentFilter)
  const employeeId = employeeFilter === 'all' ? undefined : Number(employeeFilter)

  async function load() {
    if (!year || !monthNumber) return
    setLoading(true)
    setError('')
    setNotice('')
    try {
      const result = await reportsApi.monthly(year, monthNumber, departmentId, employeeId)
      setReport(result)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load monthly report')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [month, departmentFilter, employeeFilter])
  useEffect(() => {
    const handleRefresh=(event:Event)=>{
      const detail=(event as CustomEvent<{tasks:Promise<unknown>[]}>).detail
      const task=load()
      detail?.tasks?.push(task)
    }
    window.addEventListener('attendease:refresh-page',handleRefresh)
    return ()=>window.removeEventListener('attendease:refresh-page',handleRefresh)
  },[month,departmentFilter,employeeFilter])

  useEffect(() => {
    let active = true
    Promise.all([api.departments(true), api.employees({ includeInactive: true })])
      .then(([departmentRows, employeeRows]) => {
        if (!active) return
        setDepartments(departmentRows)
        setAllEmployees(employeeRows)
        setDirectoryLoaded(true)
      })
      .catch(e => {
        if (!active) return
        setDirectoryError(e instanceof Error ? e.message : 'Could not load employee and department filters')
      })
    return () => { active = false }
  }, [])

  async function download(confirmedWithStaleSessions = false) {
    if (!report || exporting) return
    setError('')
    setNotice('')
    if (!confirmedWithStaleSessions) {
      try {
        const warning = await reportsApi.staleSessionsForExport(year, monthNumber, departmentId, employeeId)
        if (warning.has_stale_sessions) {
          setExportWarningCount(warning.stale_session_count)
          return
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Could not check unresolved attendance sessions')
        return
      }
    }

    setExporting(true)
    setExportWarningCount(null)
    try {
      const blob = await reportsApi.exportMonthly(
        year, monthNumber, departmentId, employeeId, confirmedWithStaleSessions,
      )
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      const suffix = employeeId !== undefined ? '_employee_' + employeeId
        : departmentId !== undefined ? '_department_' + departmentId : ''
      anchor.download = 'attendance_' + year + '_' + String(monthNumber).padStart(2, '0') + suffix + '.xlsx'
      document.body.appendChild(anchor)
      anchor.click()
      anchor.remove()
      URL.revokeObjectURL(url)
      setNotice('Monthly Excel workbook downloaded.')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not export report')
    } finally {
      setExporting(false)
    }
  }

  function openCreateMonthlyPunch() {
    const activeEmployees = allEmployees.filter(employee => employee.is_active)
    setNewPunchEmployee(employeeFilter !== 'all' ? employeeFilter : activeEmployees[0] ? String(activeEmployees[0].id) : '')
    setNewPunchType('IN')
    setNewPunchTime(new Date().toLocaleString('sv-SE', { timeZone: 'Asia/Kolkata' }).replace(' ', 'T').slice(0, 16))
    setNewPunchReason('')
    setError('')
    setShowCreateMonthlyPunch(true)
  }

  async function createMonthlyPunch(e: FormEvent) {
    e.preventDefault()
    if (!newPunchEmployee || !newPunchTime || newPunchReason.trim().length < 5) {
      setError('Select an employee, enter a date/time and provide a reason of at least 5 characters.')
      return
    }
    setShowCreateMonthlyPunch(false)
    if (!(await appConfirm('Create this manual punch? All monthly attendance and Excel calculations will include it.'))) {
      setShowCreateMonthlyPunch(true)
      return
    }
    setCreatingMonthlyPunch(true)
    setError('')
    try {
      await adminApi.createManualEvent({
        employee_id: Number(newPunchEmployee),
        event_type: newPunchType,
        occurred_at: newPunchTime + ':00',
        reason: newPunchReason.trim(),
      })
      setShowCreateMonthlyPunch(false)
      setNotice('Manual punch created. Monthly attendance, working hours and Excel calculations have been refreshed.')
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not create punch')
    } finally {
      setCreatingMonthlyPunch(false)
    }
  }

  function openMonthlyPunchEditor(event: MonthlyReport['punch_log'][number]) {
    setEditingMonthlyPunch(event); setMonthlyPunchType(event.event_type)
    setMonthlyPunchTime(event.occurred_at.replace(' ', 'T').slice(0, 16))
    setMonthlyPunchReason(''); setError('')
  }
  async function saveMonthlyPunchCorrection(e: FormEvent) {
    e.preventDefault()
    if (!editingMonthlyPunch) return
    if (!monthlyPunchTime || monthlyPunchReason.trim().length < 5) {
      setError('Enter a valid punch time and a correction reason of at least 5 characters.'); return
    }
    if (!(await appConfirm('Save this punch correction? Monthly attendance, overtime and Excel calculations will use the corrected punch.'))) return
    setSavingMonthlyPunch(true); setError('')
    try {
      await adminApi.correctEvent(editingMonthlyPunch.id, {event_type:monthlyPunchType, occurred_at:monthlyPunchTime+':00', reason:monthlyPunchReason.trim()})
      setEditingMonthlyPunch(null)
      setNotice('Punch updated. Monthly attendance and Excel calculations have been refreshed.')
      await load()
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not update punch') }
    finally { setSavingMonthlyPunch(false) }
  }
  async function deleteMonthlyPunch(event: MonthlyReport['punch_log'][number]) {
    const reason = await appPrompt('Enter the reason for deleting this punch (minimum 5 characters):', 'Delete punch')
    if (reason === null) return
    if (reason.trim().length < 5) { setError('A deletion reason of at least 5 characters is required.'); return }
    if (!(await appConfirm('Delete this punch from attendance calculations? It will remain visible as VOIDED for audit purposes.'))) return
    setError('')
    try {
      await adminApi.deleteEvent(event.id, reason.trim())
      setNotice('Punch deleted. Monthly attendance and Excel exports now exclude it.')
      await load()
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not delete punch') }
  }

  const worked = formatDurationMinutes
  const signedTime = formatSignedDurationMinutes
  const percentage = (value: number) => (Number.isFinite(value) ? value : 0).toFixed(1) + '%'
  const change = (current: number, previous: number | undefined, suffix = '') => {
    if (previous === undefined || previous === null || !Number.isFinite(previous)) return 'No previous data'
    const difference = current - previous
    const sign = difference > 0 ? '+' : difference < 0 ? '−' : ''
    return sign + Math.abs(difference).toFixed(1) + suffix
  }
  const displayDate = (value: string, _weekday = false) => formatAtendeaseDate(value)
  const statusLabel = (status: string) => ({
    completed: 'Completed',
    in_progress: 'In progress',
    short_hours: 'Short hours',
    absent: 'Absent',
    upcoming: 'Upcoming',
    worked_on_off_day: 'Worked on off day',
    holiday: 'Holiday',
    weekly_off: 'Weekly off',
    company_closed: 'Company closed',
  } as Record<string, string>)[status] || status.replace(/_/g, ' ')

  const summary = report?.company_summary
  const previous = report?.previous_month.company_summary
  const selectedEmployee = report?.summary.find(row => String(row.employee_id) === employeeFilter)
  const employeeOptions = allEmployees
    .filter(employee => departmentFilter === 'all'
      || (departmentFilter === 'unassigned' ? employee.department_id == null : employee.department_id === Number(departmentFilter)))
    .slice()
    .sort((a, b) => (a.employee_code || '').localeCompare(b.employee_code || ''))
  const punchGroups = new Map<string, MonthlyReport['punch_log']>()
  for (const event of (report?.punch_log || []).filter(row => punchEmployee === 'all' || String(row.employee_id) === punchEmployee)) {
    const key = event.employee_code + ' · ' + event.full_name
    const rows = punchGroups.get(key) || []
    rows.push(event)
    punchGroups.set(key, rows)
  }
  const punchGroupEntries = Array.from(punchGroups.entries()).sort((a, b) => a[0].localeCompare(b[0]))
  const punchEmployees = Array.from(new Map<number, { id: number; label: string }>((report?.punch_log || []).map(row => [
    row.employee_id,
    { id: row.employee_id, label: row.employee_code + ' · ' + row.full_name },
  ] as [number, { id: number; label: string }])).values()).sort((a, b) => a.label.localeCompare(b.label))

  const dailyRows = (report?.daily || [])
    .filter(row => row.is_scheduled_workday || row.has_punch)
    .filter(row => dailyStatus === 'upcoming' ? row.status === 'upcoming' : row.status !== 'upcoming')
    .filter(row => dailyStatus === 'all' || row.status === dailyStatus)
    .filter(row => (row.employee_code + ' ' + row.full_name + ' ' + (row.department || '')).toLowerCase().includes(dailySearch.trim().toLowerCase()))
    .sort((a, b) => b.work_date.localeCompare(a.work_date) || a.employee_code.localeCompare(b.employee_code))
  const dailyPageCount = Math.max(1, Math.ceil(dailyRows.length / dailyPageSize))
  const pagedDailyRows = dailyRows.slice((dailyPage - 1) * dailyPageSize, dailyPage * dailyPageSize)
  useEffect(() => { setDailyPage(1) }, [month, departmentFilter, employeeFilter, dailyStatus, dailySearch])
  const employeeDailyRows = (report?.daily || [])
    .filter(row => row.employee_id === selectedEmployee?.employee_id)
    .filter(row => row.is_scheduled_workday || row.has_punch)
    .sort((a, b) => b.work_date.localeCompare(a.work_date))
  const maxDepartmentAttendance = Math.max(1, ...(report?.departments || []).map(row => row.attendance_percentage))
  const maxDailyAttendance = Math.max(1, ...(report?.daily_trend || []).map(row => row.attendance_percentage))
  const maxDailyOvertime = Math.max(1, ...(report?.daily_trend || []).map(row => row.overtime_minutes))
  const presentAbsentTotal = (summary?.present_days || 0) + (summary?.absent_days || 0)
  const presentShare = presentAbsentTotal ? (summary?.present_days || 0) / presentAbsentTotal * 100 : 0
  const absentShare = presentAbsentTotal ? (summary?.absent_days || 0) / presentAbsentTotal * 100 : 0
  const maxDistribution = Math.max(1, ...(report?.attendance_distribution || []).map(row => row.count))

  function selectDepartment(id: number | null) {
    setDepartmentFilter(id === null ? 'unassigned' : String(id))
    setEmployeeFilter('all')
  }

  function renderDailyTable(rows: MonthlyReport['daily']) {
    return <div className="table-wrap">
      <table className="attendance-table monthly-individual-table">
        <thead><tr><th>Date</th><th>Day</th><th>Employee ID</th><th>Employee name</th><th>Department</th><th>Status</th><th>IN Time</th><th>OUT Time</th><th>Daily punch pattern</th><th>Working Hours</th><th>Required Hours</th><th>Extra / Short</th></tr></thead>
        <tbody>
          {rows.map(row => <tr key={row.employee_id + '-' + row.work_date} className={row.status === 'short_hours' ? 'short-hours-row' : row.status === 'upcoming' ? 'upcoming-row' : ''}>
            <td>{row.work_date}</td>
            <td>{displayDate(row.work_date, true)}</td>
            <td><strong>{row.employee_code}</strong></td>
            <td><strong>{row.full_name}</strong></td>
            <td>{row.department || 'Unassigned'}</td>
            <td><span className={'attendance-status ' + row.status}>{statusLabel(row.status)}</span></td>
            <td>{row.first_in?formatAtendeaseTime(row.first_in):'—'}</td>
            <td>{row.last_out?formatAtendeaseTime(row.last_out):(row.open_session?'In progress':'—')}</td>
            <td><div className="report-session-pattern">{row.sessions.length ? row.sessions.map((session, index) => <span key={index} className="report-session-chip">{formatAtendeaseTime(session.in_at)}–{session.out_at?formatAtendeaseTime(session.out_at):'OPEN'}</span>) : <span className="report-session-empty">—</span>}</div></td>
            <td>{worked(row.total_minutes)}</td>
            <td>{worked(row.required_minutes)}</td>
            <td className={row.extra_minutes < 0 ? 'short-hours-value' : ''}>{row.open_session ? '00:00' : signedTime(row.extra_minutes)}</td>
          </tr>)}
          {!rows.length && <tr><td colSpan={12} className="empty-cell">No scheduled or recorded attendance dates for this selection.</td></tr>}
        </tbody>
      </table>
    </div>
  }

  return <section className="page-stack monthly-report-page">
    <div className="page-heading">
      <div>
        <div className="eyebrow">REPORTING & ANALYTICS</div>
        <h1>Monthly reports</h1>
        <p>{report?.company_name || sessionStorage.getItem('attendease_company_name') || 'Company workspace'} · Review attendance performance, compare departments and inspect employee records.</p>
      </div>
      <div className="report-controls">
        <input className="date-input" type="month" value={month} onChange={event => setMonth(event.target.value)} aria-label="Reporting month" />
        <button className="primary-btn" onClick={() => void download()} disabled={!report || loading || exporting}>
          <FileSpreadsheet size={15} /> {exporting ? 'Preparing…' : 'Export Excel'}
        </button>
      </div>
    </div>

    <div className="monthly-report-filters">
      <label>Department
        <select className="date-input" value={departmentFilter} onChange={event => { setDepartmentFilter(event.target.value); setEmployeeFilter('all') }}>
          <option value="all">All departments</option>
          {departments.map(department => <option key={department.id} value={department.id}>{department.name}</option>)}
          {allEmployees.some(employee => employee.department_id == null) && <option value="unassigned">Unassigned</option>}
        </select>
      </label>
      <label>Employee
        <select className="date-input" value={employeeFilter} onChange={event => setEmployeeFilter(event.target.value)} disabled={!directoryLoaded && !allEmployees.length}>
          <option value="all">All employees</option>
          {employeeOptions.map(employee => <option key={employee.id} value={employee.id}>{employee.employee_code} · {employee.full_name}</option>)}
        </select>
      </label>
      <button className="secondary-btn" onClick={() => { setDepartmentFilter('all'); setEmployeeFilter('all'); setDailyStatus('all'); setDailySearch('') }}>
        Reset filters
      </button>
    </div>

    {(error || notice || directoryError) && <div className={error || directoryError ? 'inline-error' : 'report-notice'}>{error || directoryError || notice}</div>}
    {loading && <div className="report-loading-line"><span /> Updating monthly report…</div>}
    {!report && loading && <div className="panel monthly-empty-state">Loading attendance data for {month}…</div>}
    {!report && !loading && !error && <div className="panel monthly-empty-state">No monthly report is available for this selection.</div>}

    {report && <>
      <div className="attendance-stats report-stats advanced-report-stats">
        <div className="attendance-stat"><span>Active employees</span><strong>{summary?.active_employee_count ?? 0}</strong><small>{summary?.employees_attended ?? 0} attended</small></div>
        <div className="attendance-stat"><span>Present days</span><strong>{summary?.present_days ?? 0}</strong><small>Scheduled days with attendance</small></div>
        <div className="attendance-stat"><span>Absent days</span><strong>{summary?.absent_days ?? 0}</strong><small>Only completed dates</small></div>
        <div className="attendance-stat"><span>Scheduled days</span><strong>{summary?.scheduled_workdays ?? 0}</strong><small>Employee working days</small></div>
        <div className="attendance-stat"><span>Attendance rate</span><strong>{percentage(summary?.attendance_percentage ?? 0)}</strong><small>{report.as_of_date ? 'Through ' + report.as_of_date : 'Selected month'}</small></div>
        <div className="attendance-stat"><span>Overtime</span><strong>{worked(summary?.total_overtime_minutes ?? 0)}</strong><small>Approved calculation rules</small></div>
        <div className="attendance-stat"><span>Short-hours days</span><strong>{summary?.short_hours_occurrences ?? 0}</strong><small>{worked(summary?.total_short_minutes ?? 0)} short</small></div>
      </div>

      <div className="report-tabs advanced-report-tabs" role="tablist" aria-label="Monthly report sections">
        <button role="tab" aria-selected={tab === 'overview'} className={tab === 'overview' ? 'active' : ''} onClick={() => setTab('overview')}>Overview</button>
        <button role="tab" aria-selected={tab === 'departments'} className={tab === 'departments' ? 'active' : ''} onClick={() => setTab('departments')}>Departments <span>{report.departments.length}</span></button>
        <button role="tab" aria-selected={tab === 'employees'} className={tab === 'employees' ? 'active' : ''} onClick={() => setTab('employees')}>Employees <span>{report.summary.length}</span></button>
        <button role="tab" aria-selected={tab === 'daily'} className={tab === 'daily' ? 'active' : ''} onClick={() => setTab('daily')}>Daily attendance <span>{dailyRows.length}</span></button>
        <button role="tab" aria-selected={tab === 'punches'} className={tab === 'punches' ? 'active' : ''} onClick={() => setTab('punches')}>Punch log <span>{report.punch_log.length}</span></button>
      </div>

      {tab === 'overview' && <>
        <div className="report-comparison-grid">
          <div className="panel report-comparison-card">
            <div className="panel-heading"><div><h2>Month-over-month performance</h2><p>{report.month_name} {report.year} compared with {report.previous_month.month_name} {report.previous_month.year}</p></div></div>
            <div className="report-comparison-metrics">
              <div><span>Attendance</span><strong>{percentage(summary?.attendance_percentage || 0)}</strong><small>{change(summary?.attendance_percentage || 0, previous?.attendance_percentage, ' pp')} vs previous month</small></div>
              <div><span>Present days</span><strong>{summary?.present_days || 0}</strong><small>{change(summary?.present_days || 0, previous?.present_days)} days</small></div>
              <div><span>Absent days</span><strong>{summary?.absent_days || 0}</strong><small>{change(summary?.absent_days || 0, previous?.absent_days)} days</small></div>
              <div><span>Overtime</span><strong>{worked(summary?.total_overtime_minutes || 0)}</strong><small>{previous ? change((summary?.total_overtime_hours || 0), previous.total_overtime_hours, ' h') + ' vs previous month' : 'No previous data'}</small></div>
              <div><span>Short-hours occurrences</span><strong>{summary?.short_hours_occurrences || 0}</strong><small>{change(summary?.short_hours_occurrences || 0, previous?.short_hours_occurrences)} days</small></div>
            </div>
          </div>
          <div className="panel report-comparison-card">
            <div className="panel-heading"><div><h2>Attendance distribution</h2><p>Active employees grouped by monthly attendance percentage</p></div></div>
            <div className="report-distribution-list">
              {report.attendance_distribution.map(item => <div className="report-distribution-row" key={item.label}>
                <span>{item.label}</span><div className="report-progress-track"><i style={{ width: (item.count / maxDistribution * 100) + '%' }} /></div><strong>{item.count}</strong>
              </div>)}
            </div>
          </div>
        </div>

        <div className="panel report-chart-panel">
          <div className="panel-heading"><div><h2>Daily attendance trend</h2><p>Present employees versus scheduled employees, through {report.as_of_date}</p></div><span className="event-count">{report.daily_trend.length} days</span></div>
          {report.daily_trend.length ? <div className="report-trend-chart" role="img" aria-label="Daily attendance percentages">
            {report.daily_trend.map(point => <div className="report-trend-column" key={point.work_date} title={displayDate(point.work_date) + ': ' + point.present + ' present / ' + point.scheduled + ' scheduled (' + percentage(point.attendance_percentage) + ')'}>
              <div className="report-trend-bar-track"><i style={{ height: (point.attendance_percentage > 0 ? Math.max(4, point.attendance_percentage) : 0) + '%' }} /></div>
              <span>{Number(point.work_date.slice(8, 10))}</span>
            </div>)}
          </div> : <div className="monthly-empty-state">No completed dates are available for the selected month yet.</div>}
        </div>

        <div className="report-comparison-grid">
          <div className="panel report-chart-panel">
            <div className="panel-heading"><div><h2>Present vs absent days</h2><p>Scheduled employee-days with attendance compared with completed scheduled absences</p></div></div>
            <div className="report-presence-comparison">
              <div className="report-presence-track"><i style={{ width: presentShare + '%' }} /><b style={{ width: absentShare + '%' }} /></div>
              <div><span><i className="present-key" /> Present <strong>{summary?.present_days || 0}</strong></span><span><i className="absent-key" /> Absent <strong>{summary?.absent_days || 0}</strong></span></div>
            </div>
          </div>
          <div className="panel report-chart-panel">
            <div className="panel-heading"><div><h2>Daily overtime trend</h2><p>Approved overtime accumulated per reporting date</p></div></div>
            {report.daily_trend.some(point => point.overtime_minutes > 0) ? <div className="report-trend-chart report-overtime-chart" role="img" aria-label="Daily overtime minutes">
              {report.daily_trend.map(point => <div className="report-trend-column" key={point.work_date} title={displayDate(point.work_date) + ': ' + worked(point.overtime_minutes) + ' overtime'}>
                <div className="report-trend-bar-track"><i style={{ height: (point.overtime_minutes > 0 ? Math.max(4, point.overtime_minutes / maxDailyOvertime * 100) : 0) + '%' }} /></div>
                <span>{Number(point.work_date.slice(8, 10))}</span>
              </div>)}
            </div> : <div className="monthly-empty-state">No overtime recorded for the selected reporting dates.</div>}
          </div>
        </div>

        <div className="panel report-chart-panel">
          <div className="panel-heading"><div><h2>Department attendance comparison</h2><p>Attendance percentage by department, including employees without a department</p></div><button className="icon-btn" onClick={() => setTab('departments')} title="View department details" aria-label="View department details"><Eye size={16}/></button></div>
          {report.departments.length ? <div className="report-department-bars">
            {report.departments.map(item => <button key={String(item.department_id)} className="report-department-bar" onClick={() => selectDepartment(item.department_id)}>
              <span>{item.department}</span><div className="report-progress-track"><i style={{ width: (item.attendance_percentage / maxDepartmentAttendance * 100) + '%' }} /></div><strong>{percentage(item.attendance_percentage)}</strong>
            </button>)}
          </div> : <div className="monthly-empty-state">No department attendance data is available.</div>}
        </div>
      </>}

      {tab === 'departments' && <div className="panel attendance-panel report-section">
        <div className="panel-heading"><div><h2>Department-wise monthly summary</h2><p>Department performance uses the same attendance, calendar and overtime rules as employee reports.</p></div><span className="event-count">{report.departments.length} departments</span></div>
        <div className="table-wrap"><table className="attendance-table monthly-table monthly-department-table">
          <thead><tr><th>Department</th><th>Employees</th><th>Attended</th><th>Present Days</th><th>Absent Days</th><th>Scheduled Days</th><th>Attendance</th><th>Overtime</th><th>Short-Hours Days</th><th>Average Worked / Employee</th><th>Action</th></tr></thead>
          <tbody>
            {report.departments.map(item => {
              const old = report.previous_month.departments.find(row => row.department_id === item.department_id && row.department === item.department)
              return <tr key={String(item.department_id)}>
                <td><strong>{item.department}</strong></td><td>{item.total_employees}</td><td>{item.employees_attended}</td><td>{item.present_days}</td><td>{item.absent_days}</td><td>{item.scheduled_workdays}</td>
                <td><strong>{percentage(item.attendance_percentage)}</strong><small>{old ? change(item.attendance_percentage, old.attendance_percentage, ' pp') + ' vs prior' : 'No prior data'}</small></td>
                <td>{worked(item.total_overtime_minutes)}</td><td>{item.short_hours_occurrences}</td><td>{worked(item.average_worked_minutes)}</td>
                <td><button className="icon-btn" onClick={() => selectDepartment(item.department_id)} title="View department report" aria-label="View department report"><Eye size={16}/></button></td>
              </tr>
            })}
            {!report.departments.length && <tr><td colSpan={11} className="empty-cell">No department records for this month.</td></tr>}
          </tbody>
        </table></div>
        <div className="report-policy-note"><ShieldCheck size={16} /><div><strong>Department coverage</strong><p>Employees without a department are included under “Unassigned”. Company totals include them as well.</p></div></div>
      </div>}

      {tab === 'employees' && <div className="panel attendance-panel report-section">
        <div className="panel-heading"><div><h2>{selectedEmployee ? 'Individual monthly report' : 'Employee monthly summary'}</h2><p>{selectedEmployee ? selectedEmployee.full_name + ' · ' + selectedEmployee.employee_code : 'Choose an employee in the filters above, or use View report in the table.'}</p></div></div>
        {selectedEmployee ? <>
          <div className="employee-report-summary">
            <div><span>Department</span><strong>{selectedEmployee.department || 'Unassigned'}</strong></div>
            <div><span>Scheduled workdays</span><strong>{selectedEmployee.scheduled_workdays}</strong></div>
            <div><span>Present days</span><strong>{selectedEmployee.present_scheduled_days}</strong></div>
            <div><span>Absent days</span><strong>{selectedEmployee.absent_days}</strong></div>
            <div><span>Attendance</span><strong>{percentage(selectedEmployee.attendance_percentage)}</strong></div>
            <div><span>Working hours</span><strong>{worked(selectedEmployee.total_worked_minutes)}</strong></div>
            <div><span>Overtime</span><strong>{worked(selectedEmployee.total_ot_minutes)}</strong></div>
            <div><span>Short time</span><strong>{worked(selectedEmployee.total_short_minutes)}</strong></div>
            <div><span>Short-hours days</span><strong>{selectedEmployee.short_hours_days}</strong></div>
            <div><span>Days with records</span><strong>{selectedEmployee.days_with_records}</strong></div>
          </div>
          <div className="panel-heading report-subheading"><div><h2>Daily attendance breakdown</h2><p>{report.month_name} {report.year} · scheduled dates and off-days with recorded punches</p></div><span className="event-count">{employeeDailyRows.length} days</span></div>
          {renderDailyTable(employeeDailyRows)}
        </> : <>
          <div className="table-wrap"><table className="attendance-table monthly-table monthly-employee-table">
            <thead><tr><th>Employee ID</th><th>Employee Name</th><th>Department</th><th>Scheduled</th><th>Present</th><th>Absent</th><th>Attendance</th><th>Working Hours</th><th>Overtime</th><th>Short Hours</th><th>Action</th></tr></thead>
            <tbody>
              {report.summary.map(row => <tr key={row.employee_id}>
                <td>{row.employee_code}</td><td><strong>{row.full_name}</strong>{!row.is_active && <small>Inactive</small>}</td><td>{row.department || 'Unassigned'}</td>
                <td>{row.scheduled_workdays}</td><td>{row.present_scheduled_days}</td><td>{row.absent_days}</td><td>{percentage(row.attendance_percentage)}</td>
                <td>{worked(row.total_worked_minutes)}</td><td>{worked(row.total_ot_minutes)}</td><td>{row.short_hours_days}</td>
                <td><button className="icon-btn" onClick={() => setEmployeeFilter(String(row.employee_id))} title="View employee report" aria-label="View employee report"><Eye size={16}/></button></td>
              </tr>)}
              {!report.summary.length && <tr><td colSpan={11} className="empty-cell">No employee reports for this selection.</td></tr>}
            </tbody>
          </table></div>
        </>}
      </div>}

      {tab === 'daily' && <div className="panel attendance-panel report-section">
        <div className="panel-heading"><div><h2>Daily attendance records</h2><p>Scheduled dates are shown even when no punch exists. Future scheduled days are marked upcoming, not absent.</p></div><span className="event-count">{dailyRows.length} rows</span></div>
        <div className="report-filters">
          <input className="date-input report-search" value={dailySearch} onChange={event => { setDailySearch(event.target.value); setDailyPage(1) }} placeholder="Search employee, ID or department" />
          <select className="date-input" value={dailyStatus} onChange={event => { setDailyStatus(event.target.value); setDailyPage(1) }}>
            <option value="all">All statuses</option><option value="completed">Completed</option><option value="in_progress">In progress</option><option value="short_hours">Short hours</option><option value="absent">Absent</option><option value="upcoming">Upcoming</option><option value="worked_on_off_day">Worked on off day</option><option value="holiday">Holiday</option><option value="weekly_off">Weekly off</option><option value="company_closed">Company closed</option>
          </select>
        </div>
        <div className="daily-attendance-meta"><span>Showing {dailyRows.length ? (dailyPage - 1) * dailyPageSize + 1 : 0}–{Math.min(dailyPage * dailyPageSize, dailyRows.length)} of {dailyRows.length} records</span><span>Upcoming dates are hidden unless selected in the status filter.</span></div>
        {renderDailyTable(pagedDailyRows)}
        {dailyRows.length > dailyPageSize && <div className="daily-attendance-pagination">
          <button className="secondary-btn" onClick={() => setDailyPage(page => Math.max(1, page - 1))} disabled={dailyPage <= 1}>Previous</button>
          <span>Page {dailyPage} of {dailyPageCount}</span>
          <button className="secondary-btn" onClick={() => setDailyPage(page => Math.min(dailyPageCount, page + 1))} disabled={dailyPage >= dailyPageCount}>Next</button>
        </div>}
      </div>}

      {tab === 'punches' && <div className="panel attendance-panel report-section">
        <div className="panel-heading"><div><h2>Punch event log</h2><p>All selected-month punch events, grouped by employee, including manually created and voided events.</p></div><div className="monthly-punch-heading-actions"><span className="event-count">{report.punch_log.length} events</span><button className="primary-btn" onClick={openCreateMonthlyPunch}><Plus size={15}/> Add punch</button></div></div>
        <div className="report-filters"><select className="date-input" value={punchEmployee} onChange={event => setPunchEmployee(event.target.value)}><option value="all">All employees</option>{punchEmployees.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}</select></div>
        {punchGroupEntries.map(([group, events]) => <div className="punch-employee-group" key={group}>
          <div className="punch-group-heading"><strong>{group}</strong><span>{events.length} events</span></div>
          <div className="table-wrap"><table className="attendance-table monthly-punch-table"><thead><tr><th>Date</th><th>Time</th><th>Employee ID</th><th>Employee Name</th><th>Event</th><th>Match Score (%)</th><th>Source</th><th>Record Status</th><th>Actions</th></tr></thead><tbody>
            {events.slice().sort((a, b) => b.occurred_at.localeCompare(a.occurred_at)).map(event => <tr key={event.id}>
              <td>{formatAtendeaseDate(event.occurred_at)}</td><td>{formatAtendeaseTime(event.occurred_at)}</td><td>{event.employee_code}</td><td>{event.full_name}</td>
              <td><span className={'punch-pill ' + event.event_type.toLowerCase()}>{event.event_type}</span></td>
              <td>{event.confidence === null ? '—' : (event.confidence * 100).toFixed(1)}</td><td>{event.source}</td><td>{event.is_voided ? 'VOIDED' : 'Valid'}</td>
              <td>{!event.is_voided ? <div className="monthly-punch-actions"><button className="icon-btn" onClick={() => openMonthlyPunchEditor(event)} title="Edit punch" aria-label="Edit punch"><Pencil size={16}/></button><button className="icon-btn employee-action-danger" onClick={() => void deleteMonthlyPunch(event)} title="Delete punch" aria-label="Delete punch"><Trash2 size={16}/></button></div> : '—'}</td>
            </tr>)}
          </tbody></table></div>
        </div>)}
        {!punchGroupEntries.length && <div className="empty-cell">No punch events for this reporting period.</div>}
      </div>}
      {showCreateMonthlyPunch && <div className="monthly-punch-modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !creatingMonthlyPunch) setShowCreateMonthlyPunch(false) }}>
        <form className="panel monthly-punch-modal" onSubmit={createMonthlyPunch}>
          <div className="panel-heading"><div><h2>Add manual punch</h2><p>Create an IN or OUT event for an employee at the selected date and time.</p></div><button type="button" className="icon-btn" onClick={() => setShowCreateMonthlyPunch(false)} aria-label="Close"><X size={18}/></button></div>
          <label>Employee<select className="date-input" value={newPunchEmployee} onChange={event => setNewPunchEmployee(event.target.value)} required><option value="">Select employee</option>{allEmployees.filter(employee => employee.is_active).sort((a,b) => a.employee_code.localeCompare(b.employee_code)).map(employee => <option key={employee.id} value={employee.id}>{employee.employee_code} · {employee.full_name}</option>)}</select></label>
          <label>Punch event<select className="date-input" value={newPunchType} onChange={event => setNewPunchType(event.target.value as 'IN' | 'OUT')}><option value="IN">IN</option><option value="OUT">OUT</option></select></label>
          <label>Date and time<input className="date-input" type="datetime-local" value={newPunchTime} onChange={event => setNewPunchTime(event.target.value)} required/></label>
          <label>Reason<textarea className="date-input" value={newPunchReason} onChange={event => setNewPunchReason(event.target.value)} minLength={5} maxLength={1000} required placeholder="Why is this punch being added?"/></label>
          <div className="monthly-punch-modal-actions"><button type="button" className="secondary-btn" onClick={() => setShowCreateMonthlyPunch(false)} disabled={creatingMonthlyPunch}>Cancel</button><button type="submit" className="primary-btn" disabled={creatingMonthlyPunch || !allEmployees.some(employee => employee.is_active)}>{creatingMonthlyPunch ? 'Creating…' : 'Create punch'}</button></div>
        </form>
      </div>}
      {editingMonthlyPunch && <div className="monthly-punch-modal-backdrop" role="presentation" onMouseDown={event => { if (event.target === event.currentTarget && !savingMonthlyPunch) setEditingMonthlyPunch(null) }}>
        <form className="panel monthly-punch-modal" onSubmit={saveMonthlyPunchCorrection}>
          <div className="panel-heading"><div><h2>Edit punch record</h2><p>{editingMonthlyPunch.employee_code} · {editingMonthlyPunch.full_name}</p></div><button type="button" className="icon-btn" onClick={() => setEditingMonthlyPunch(null)} aria-label="Close"><X size={18}/></button></div>
          <label>Punch type<select className="date-input" value={monthlyPunchType} onChange={event => setMonthlyPunchType(event.target.value as 'IN' | 'OUT')}><option value="IN">IN</option><option value="OUT">OUT</option></select></label>
          <label>Date and time<input className="date-input" type="datetime-local" value={monthlyPunchTime} onChange={event => setMonthlyPunchTime(event.target.value)} required/></label>
          <label>Reason for correction<textarea className="date-input" value={monthlyPunchReason} onChange={event => setMonthlyPunchReason(event.target.value)} minLength={5} maxLength={1000} required placeholder="Explain why this punch is being corrected."/></label>
          <div className="monthly-punch-modal-actions"><button type="button" className="secondary-btn" onClick={() => setEditingMonthlyPunch(null)} disabled={savingMonthlyPunch}>Cancel</button><button type="submit" className="primary-btn" disabled={savingMonthlyPunch}>{savingMonthlyPunch ? 'Saving…' : 'Save correction'}</button></div>
        </form>
      </div>}
      <p className="attendance-disclaimer">Reports use the canonical employee-day calculation and company calendar. Attendance figures are shown through the completed reporting date; scheduled future days are not counted as absences.</p>
    </>}
    {exportWarningCount !== null && <Modal
      title="Unreviewed attendance sessions found"
      subtitle={`This report includes ${exportWarningCount} stale attendance session${exportWarningCount === 1 ? '' : 's'}.`}
      onClose={() => setExportWarningCount(null)}
    >
      <div className="dialog-form">
        <div className="notice warning-notice"><AlertCircle size={17}/><span>Some attendance records have sessions that have not been reviewed. The Excel file may show incorrect working hours, overtime or attendance totals for affected dates.</span></div>
        <p className="dialog-copy">You can review these sessions in Attendance Exceptions before exporting. If you continue now, the workbook will download with the current calculations. This will not change or resolve any attendance records.</p>
        <div className="form-actions">
          <button type="button" className="secondary-btn" onClick={() => setExportWarningCount(null)} disabled={exporting}>Cancel</button>
          <button type="button" className="primary-btn" onClick={() => void download(true)} disabled={exporting}>{exporting ? 'Preparing…' : 'Continue Download'}</button>
        </div>
      </div>
    </Modal>}
  </section>
}

function AttendancePage({onViewEmployee}:{onViewEmployee:(employeeId:number)=>void}) {
  const today = new Date()
  const todayString = String(today.getFullYear())+'-'+String(today.getMonth()+1).padStart(2,'0')+'-'+String(today.getDate()).padStart(2,'0')
  type AttendanceTab = 'daily' | 'punches' | 'analytics'
  const [tab,setTab]=useState<AttendanceTab>('daily')
  const [selectedDate,setSelectedDate]=useState(todayString)
  const [data,setData]=useState<AttendanceDay|null>(null)
  const [dailyEvents,setDailyEvents]=useState<PunchEvent[]>([])
  const [punchEvents,setPunchEvents]=useState<PunchEvent[]>([])
  const [departments,setDepartments]=useState<Department[]>([])
  const [loading,setLoading]=useState(false)
  const [punchLoading,setPunchLoading]=useState(false)
  const [analyticsLoading,setAnalyticsLoading]=useState(false)
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')
  const [search,setSearch]=useState('')
  const [departmentFilter,setDepartmentFilter]=useState('all')
  const [statusFilter,setStatusFilter]=useState('all')
  const [quickFilter,setQuickFilter]=useState('all')
  const [expandedEmployee,setExpandedEmployee]=useState<number|null>(null)
  const [editingEvent,setEditingEvent]=useState<PunchEvent|null>(null)
  const [editEventTime,setEditEventTime]=useState('')
  const [editReason,setEditReason]=useState('')
  const [savingCorrection,setSavingCorrection]=useState(false)
  const [punchStartDate,setPunchStartDate]=useState(todayString)
  const [punchEndDate,setPunchEndDate]=useState(todayString)
  const [punchTimeFrom,setPunchTimeFrom]=useState('')
  const [punchTimeTo,setPunchTimeTo]=useState('')
  const [punchSearch,setPunchSearch]=useState('')
  const [punchDepartment,setPunchDepartment]=useState('all')
  const [punchEventType,setPunchEventType]=useState('all')
  const [punchSource,setPunchSource]=useState('all')
  const [punchStatus,setPunchStatus]=useState('all')
  const [punchSort,setPunchSort]=useState<'desc'|'asc'>('desc')
  const [analyticsStart,setAnalyticsStart]=useState(()=>{
    const d=new Date();d.setDate(d.getDate()-29)
    return String(d.getFullYear())+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0')
  })
  const [analyticsEnd,setAnalyticsEnd]=useState(todayString)
  const [analyticsDepartment,setAnalyticsDepartment]=useState('all')
  const [analytics,setAnalytics]=useState<import('./api').AttendanceAnalytics|null>(null)
  const [historyEventId,setHistoryEventId]=useState<number|null>(null)
  const [correctionHistory,setCorrectionHistory]=useState<{actor:string;created_at:string;reason:string|null;before:{event_type?:string;occurred_at?:string};after:{event_type?:string;occurred_at?:string}}[]>([])
  const [historyLoading,setHistoryLoading]=useState(false)

  const hhmm=(n:number)=>{const value=Math.max(0,Math.round(n||0));return String(Math.floor(value/60)).padStart(2,'0')+':'+String(value%60).padStart(2,'0')}
  const signedMinutes=(n:number)=>n>0?'+'+n+' min':n<0?'−'+Math.abs(n)+' min':'0 min'
  const displayDate=(value:string)=>formatAtendeaseDate(value)
  const statusLabel=(value:string)=>({
    completed:'Completed',
    in_progress:'In progress',
    absent:'Absent',
    short_hours:'Short hours',
    worked_on_off_day:'Worked on weekly off / holiday',
    holiday:'Holiday',
    weekly_off:'Weekly off',
    company_closed:'Company closed',
    upcoming:'Upcoming',
  } as Record<string,string>)[value]||value.replace(/_/g,' ')
  const changeDate=(days:number)=>{
    const next=new Date(selectedDate+'T00:00:00')
    next.setDate(next.getDate()+days)
    const value=String(next.getFullYear())+'-'+String(next.getMonth()+1).padStart(2,'0')+'-'+String(next.getDate()).padStart(2,'0')
    if(value<=todayString)setSelectedDate(value)
  }

  async function loadDaily() {
    setLoading(true);setError('')
    try{
      const [dayRows,eventRows]=await Promise.all([attendanceApi.day(selectedDate),attendanceApi.events(selectedDate)])
      setData(dayRows);setDailyEvents(eventRows)
    }catch(e){setError(e instanceof Error?e.message:'Could not load attendance')}
    finally{setLoading(false)}
  }
  async function loadPunches() {
    setPunchLoading(true);setError('')
    try{
      const rows=await attendanceApi.events(selectedDate,{
        startDate:punchStartDate,endDate:punchEndDate,
        departmentId:punchDepartment==='all'?null:Number(punchDepartment),
        search:punchSearch,eventType:punchEventType as 'IN'|'OUT'|'all',
        source:punchSource,timeFrom:punchTimeFrom,timeTo:punchTimeTo,
        recordStatus:punchStatus as 'all'|'valid'|'voided',sort:punchSort,
      })
      setPunchEvents(rows)
    }catch(e){setError(e instanceof Error?e.message:'Could not load punch records')}
    finally{setPunchLoading(false)}
  }
  async function loadAnalytics() {
    if(analyticsEnd<analyticsStart){setError('Analytics end date must be on or after the start date.');return}
    setAnalyticsLoading(true);setError('')
    try{
      const result=await attendanceApi.analytics(analyticsStart,analyticsEnd,analyticsDepartment==='all'?null:Number(analyticsDepartment))
      setAnalytics(result)
    }catch(e){setError(e instanceof Error?e.message:'Could not load attendance analytics')}
    finally{setAnalyticsLoading(false)}
  }
  useEffect(()=>{loadDaily()},[selectedDate])
  useEffect(()=>{api.departments().then(setDepartments).catch(e=>setError(e instanceof Error?e.message:'Could not load departments'))},[])
  useEffect(()=>{if(tab==='punches')loadPunches()},[tab,punchStartDate,punchEndDate,punchSearch,punchDepartment,punchEventType,punchSource,punchStatus,punchSort])
  useEffect(()=>{if(tab==='analytics')loadAnalytics()},[tab,analyticsStart,analyticsEnd,analyticsDepartment])
  useEffect(()=>{
    const handleRefresh=(event:Event)=>{
      const detail=(event as CustomEvent<{tasks:Promise<unknown>[]}>).detail
      const task=Promise.all([loadDaily(), ...(tab==='punches'?[loadPunches()]:[]), ...(tab==='analytics'?[loadAnalytics()]:[])])
      detail?.tasks?.push(task)
    }
    window.addEventListener('attendease:refresh-page',handleRefresh)
    return ()=>window.removeEventListener('attendease:refresh-page',handleRefresh)
  },[tab,selectedDate,punchStartDate,punchEndDate,punchSearch,punchDepartment,punchEventType,punchSource,punchTimeFrom,punchTimeTo,punchStatus,punchSort,analyticsStart,analyticsEnd,analyticsDepartment])
  useEffect(()=>{setPunchStartDate(selectedDate);setPunchEndDate(selectedDate)},[selectedDate])

  function openCorrection(event:PunchEvent){
    setEditingEvent(event)
    setEditEventTime(event.occurred_at.replace(' ','T').slice(0,16))
    setEditReason('')
    setError('')
  }
  async function saveCorrection(e:FormEvent){
    e.preventDefault()
    if(!editingEvent)return
    if(!editEventTime||editReason.trim().length<5){setError('Enter the corrected time and a reason of at least 5 characters.');return}
    if (!(await appConfirm('Save this punch correction?\n\nOriginal: '+editingEvent.occurred_at+'\nCorrected: '+editEventTime.replace('T',' ')+'\n\nThe change will be added to the audit history.'))) return
    setSavingCorrection(true);setError('')
    try{
      await adminApi.correctEvent(editingEvent.id,{event_type:editingEvent.event_type,occurred_at:editEventTime+':00',reason:editReason.trim()})
      setEditingEvent(null)
      setNotice('Punch timestamp corrected. The original and corrected values are retained in the audit history.')
      await Promise.all([loadDaily(),loadPunches()])
    }catch(e){setError(e instanceof Error?e.message:'Correction failed')}
    finally{setSavingCorrection(false)}
  }
  async function showCorrectionHistory(eventId:number){
    setHistoryEventId(eventId);setHistoryLoading(true);setCorrectionHistory([])
    try{const result=await adminApi.correctionHistory(eventId);setCorrectionHistory(result.history)}
    catch(e){setError(e instanceof Error?e.message:'Could not load correction history')}
    finally{setHistoryLoading(false)}
  }
  async function downloadAttendance(scope:'daily'|'punches',format:'csv'|'xlsx'){
    setError('')
    try{
      const blob=scope==='daily'
        ?await attendanceApi.export('daily',format,{
          workDate:selectedDate,departmentId:departmentFilter==='all'?null:Number(departmentFilter),
          search:search,status:statusFilter!=='all'?statusFilter:(quickFilter==='working'?'in_progress':quickFilter==='short'?'short_hours':quickFilter==='absent'?'absent':'all'),
          overtimeOnly:quickFilter==='overtime',
        })
        :await attendanceApi.export('punches',format,{
          startDate:punchStartDate,endDate:punchEndDate,
          departmentId:punchDepartment==='all'?null:Number(punchDepartment),search:punchSearch,
          eventType:punchEventType as 'IN'|'OUT'|'all',source:punchSource,
          timeFrom:punchTimeFrom,timeTo:punchTimeTo,
          recordStatus:punchStatus as 'all'|'valid'|'voided',sort:punchSort,
        })
      const range=scope==='daily'?selectedDate:punchStartDate+'_'+punchEndDate
      downloadBlob(blob,'attendease_'+scope+'_'+range+'.'+format)
      setNotice((scope==='daily'?'Attendance':'Punch log')+' '+format.toUpperCase()+' export downloaded.')
    }catch(e){setError(e instanceof Error?e.message:'Could not export attendance')}
  }

  const visibleRows=(data?.employees||[]).filter(row=>{
    const term=search.trim().toLowerCase()
    const searchMatch=!term||row.employee_code.toLowerCase().includes(term)||row.full_name.toLowerCase().includes(term)||(row.department||'').toLowerCase().includes(term)
    const departmentMatch=departmentFilter==='all'||String(row.department_id||'')===departmentFilter
    const statusMatch=statusFilter==='all'||row.status===statusFilter
    const quickMatch=quickFilter==='all'||(quickFilter==='working'&&row.open_session)||(quickFilter==='short'&&row.status==='short_hours')||(quickFilter==='overtime'&&row.ot_hours>0)||(quickFilter==='absent'&&row.is_absent)
    return searchMatch&&departmentMatch&&statusMatch&&quickMatch
  })
  const selectedIsFuture=selectedDate>todayString

  return <section className="attendance-management-page">
    <div className="page-heading attendance-page-heading">
      <div><div className="eyebrow">TIME & ATTENDANCE</div><h1>Attendance management</h1><p>Monitor daily attendance, investigate punch events and review workforce trends.</p></div>
      <div className="attendance-heading-actions">
        {tab==='daily'&&<><button className="secondary-btn" onClick={()=>downloadAttendance('daily','csv')}><Download size={14}/> CSV</button><button className="secondary-btn" onClick={()=>downloadAttendance('daily','xlsx')}><FileSpreadsheet size={14}/> Excel</button></>}
        {tab==='punches'&&<><button className="secondary-btn" onClick={()=>downloadAttendance('punches','csv')}><Download size={14}/> CSV</button><button className="secondary-btn" onClick={()=>downloadAttendance('punches','xlsx')}><FileSpreadsheet size={14}/> Excel</button></>}
      </div>
    </div>
    {error&&<div className="inline-error">{error}</div>}
    {notice&&<div className="report-notice">{notice}<button className="icon-btn" onClick={()=>setNotice('')} title="Dismiss notification" aria-label="Dismiss notification"><X size={16}/></button></div>}

    <div className="attendance-tabs" role="tablist" aria-label="Attendance sections">
      <button role="tab" aria-selected={tab==='daily'} className={tab==='daily'?'active':''} onClick={()=>setTab('daily')}><CalendarDays size={15}/> Daily Summary</button>
      <button role="tab" aria-selected={tab==='punches'} className={tab==='punches'?'active':''} onClick={()=>setTab('punches')}><Clock3 size={15}/> Punch Log</button>
      <button role="tab" aria-selected={tab==='analytics'} className={tab==='analytics'?'active':''} onClick={()=>setTab('analytics')}><Activity size={15}/> Attendance Analytics</button>
    </div>

    {tab==='daily'&&<>
      <div className="attendance-date-toolbar panel">
        <div className="attendance-date-navigation">
          <button className="secondary-btn" onClick={()=>changeDate(-1)}>← Previous day</button>
          <button className="secondary-btn" onClick={()=>setSelectedDate(todayString)}>Today</button>
          <button className="secondary-btn" onClick={()=>changeDate(1)} disabled={selectedDate>=todayString}>Next day →</button>
        </div>
        <div className="attendance-selected-date"><CalendarDays size={17}/><span><strong>{displayDate(selectedDate)}</strong><small>{selectedIsFuture?'Upcoming date · not a completed attendance record':selectedDate===todayString?'Current attendance day':'Historical attendance day'}</small></span></div>
        <label className="attendance-date-picker">Select date<input className="date-input" type="date" value={selectedDate} max={todayString} onChange={e=>setSelectedDate(e.target.value)}/></label>
      </div>

      <div className="attendance-kpi-grid">
        <article><span>Active employees</span><strong>{data?.totals.employee_count??'—'}</strong><small>Active workforce</small></article>
        <article><span>Scheduled to work</span><strong>{data?.totals.scheduled_workdays??'—'}</strong><small>Based on company calendar</small></article>
        <article className="positive"><span>Present</span><strong>{data?.totals.present??'—'}</strong><small>Valid attendance recorded</small></article>
        <article className="negative"><span>Absent</span><strong>{data?.totals.absent??'—'}</strong><small>Completed scheduled days only</small></article>
        <article className="info"><span>Currently working</span><strong>{data?.totals.in_progress??'—'}</strong><small>Open sessions</small></article>
        <article className="warning"><span>Short hours</span><strong>{data?.totals.short_hours??'—'}</strong><small>Below required hours</small></article>
        <article className="accent"><span>Total overtime</span><strong>{data?hhmm(Math.round(data.totals.total_ot_hours*60)):'—'}</strong><small>Configured OT rounding</small></article>
      </div>

      <div className="panel attendance-daily-panel">
        <div className="attendance-panel-heading"><div><h2>Daily employee attendance</h2><p>{data?visibleRows.length+' of '+data.employees.length+' active employees':'Attendance records and working-hour details'}</p></div><span className="event-count">{displayDate(selectedDate)}</span></div>
        <div className="attendance-filter-row">
          <label className="attendance-search"><Search size={15}/><input value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search employee ID, name or department"/></label>
          <select value={departmentFilter} onChange={e=>setDepartmentFilter(e.target.value)} aria-label="Filter by department"><option value="all">All departments</option>{departments.map(dept=><option key={dept.id} value={dept.id}>{dept.name}</option>)}</select>
          <select value={statusFilter} onChange={e=>setStatusFilter(e.target.value)} aria-label="Filter by attendance status"><option value="all">All statuses</option><option value="completed">Completed</option><option value="in_progress">In progress</option><option value="absent">Absent</option><option value="short_hours">Short hours</option><option value="worked_on_off_day">Worked on off day</option><option value="holiday">Holiday</option><option value="weekly_off">Weekly off</option><option value="company_closed">Company closed</option><option value="upcoming">Upcoming</option></select>
          <select value={quickFilter} onChange={e=>setQuickFilter(e.target.value)} aria-label="Quick attendance filter"><option value="all">All employees</option><option value="working">Currently working</option><option value="short">Short working hours</option><option value="overtime">Has overtime</option><option value="absent">Absent employees</option></select>
          <button className="icon-btn" onClick={()=>{setSearch('');setDepartmentFilter('all');setStatusFilter('all');setQuickFilter('all')}} title="Reset filters" aria-label="Reset filters"><RotateCcw size={16}/></button>
        </div>
        <div className="table-wrap attendance-table-wrap">
          <table className="attendance-table attendance-management-table">
            <thead><tr><th>EMPLOYEE ID</th><th>EMPLOYEE NAME</th><th>DEPARTMENT</th><th>FIRST IN</th><th>LAST OUT</th><th>WORKED</th><th>REQUIRED</th><th>EXTRA</th><th>OVERTIME</th><th>STATUS</th><th>ACTIONS</th></tr></thead>
            {visibleRows.map(row=><tbody key={row.employee_id} className="attendance-row-group">
              <tr className={row.status==='short_hours'?'short-hours-row':''}>
                <td className="attendance-code">{row.employee_code}</td>
                <td><button className="attendance-employee-link" onClick={()=>onViewEmployee(row.employee_id)}>{row.full_name}</button></td>
                <td>{row.department||'Unassigned'}</td><td>{row.first_in?formatAtendeaseTime(row.first_in):'—'}</td>
                <td>{row.last_out?formatAtendeaseTime(row.last_out):(row.open_session?<span className="working-now">Working</span>:'—')}</td>
                <td className="numeric-cell">{hhmm(row.total_minutes)}</td><td className="numeric-cell">{hhmm(row.required_minutes)}</td>
                <td className={row.extra_minutes<0?'short-hours-value numeric-cell':'numeric-cell'}>{row.open_session?'00:00':signedMinutes(row.extra_minutes)}</td>
                <td className="numeric-cell">{hhmm(Math.round(row.ot_hours*60))}</td>
                <td><span className={'attendance-status '+row.status}>{statusLabel(row.status)}</span></td>
                <td><button className="icon-btn" onClick={()=>setExpandedEmployee(expandedEmployee===row.employee_id?null:row.employee_id)} title={expandedEmployee===row.employee_id?'Hide attendance details':'View attendance details'} aria-label={expandedEmployee===row.employee_id?'Hide attendance details':'View attendance details'}><Eye size={16}/></button></td>
              </tr>
              {expandedEmployee===row.employee_id&&<tr className="attendance-detail-row"><td colSpan={11}>
                <div className="attendance-detail-grid">
                  <section><h3>Working sessions</h3>
                    {!row.sessions.length&&<p className="attendance-muted">No valid attendance sessions for this date.</p>}
                    {row.sessions.map((session,index)=><div className="attendance-session-card" key={row.employee_id+'-'+index}>
                      <div><strong>Session {index+1}</strong><small>{session.out_at?'Completed session':'Open session · OUT punch pending'}</small></div>
                      <span>{formatAtendeaseTime(session.in_at)} → {session.out_at?formatAtendeaseTime(session.out_at):'Not punched OUT'}</span><b>{session.out_at?hhmm(session.minutes):'In progress'}</b>
                    </div>)}
                  </section>
                  <section><h3>Day calculation</h3>
                    <div className="attendance-detail-facts">
                      <div><small>First IN</small><strong>{row.first_in?formatAtendeaseTime(row.first_in):'—'}</strong></div>
                      <div><small>Last OUT</small><strong>{row.last_out?formatAtendeaseTime(row.last_out):(row.open_session?'Pending':'—')}</strong></div>
                      <div><small>Working / required</small><strong>{hhmm(row.total_minutes)} / {hhmm(row.required_minutes)}</strong></div>
                      <div><small>Extra / shortage</small><strong className={row.extra_minutes<0?'short-hours-value':''}>{signedMinutes(row.extra_minutes)}</strong></div>
                      <div><small>Overtime</small><strong>{hhmm(Math.round(row.ot_hours*60))}</strong></div>
                      <div><small>Calendar</small><strong>{row.calendar_title||statusLabel(row.calendar_day_type)}</strong></div>
                    </div>
                  </section>
                  <section className="attendance-related-events"><h3>Related punch events</h3>
                    {dailyEvents.filter(event=>event.employee_id===row.employee_id).map(event=><div key={event.id}><span className={'punch-pill '+event.event_type.toLowerCase()}>{event.event_type}</span><strong>{formatAtendeaseTime(event.occurred_at)}</strong><small>{event.source}{event.is_voided?' · Voided':''}</small></div>)}
                    {!dailyEvents.some(event=>event.employee_id===row.employee_id)&&<p className="attendance-muted">No punch events recorded for this date.</p>}
                  </section>
                </div>
              </td></tr>}
            </tbody>)}
            {!data&&<tbody><tr><td colSpan={11} className="empty-cell">{loading?<LoadingSpinner label="Loading attendance…"/>:'Attendance data is not available.'}</td></tr></tbody>}
            {data&&visibleRows.length===0&&<tbody><tr><td colSpan={11} className="empty-cell">No employees match the selected filters.</td></tr></tbody>}
          </table>
        </div>
        <div className="attendance-mobile-list">
          {visibleRows.map(row=><article className={'attendance-mobile-card '+(row.status==='short_hours'?'short-hours-row':'')} key={'mobile-'+row.employee_id}>
            <div className="attendance-mobile-card-head">
              <div className="attendance-mobile-identity"><button className="attendance-employee-link" onClick={()=>onViewEmployee(row.employee_id)}>{row.full_name}</button><small>{row.employee_code} · {row.department||'Unassigned'}</small></div>
              <span className={'attendance-status '+row.status}>{statusLabel(row.status)}</span>
            </div>
            <div className="attendance-mobile-metrics">
              <div><small>First IN</small><strong>{row.first_in?formatAtendeaseTime(row.first_in):'—'}</strong></div>
              <div><small>Last OUT</small><strong>{row.last_out?formatAtendeaseTime(row.last_out):(row.open_session?'Working':'—')}</strong></div>
              <div><small>Worked</small><strong>{hhmm(row.total_minutes)}</strong></div>
              <div><small>Required</small><strong>{hhmm(row.required_minutes)}</strong></div>
              <div><small>Extra / short</small><strong className={row.extra_minutes<0?'short-hours-value':''}>{row.open_session?'00:00':signedMinutes(row.extra_minutes)}</strong></div>
              <div><small>Overtime</small><strong>{hhmm(Math.round(row.ot_hours*60))}</strong></div>
            </div>
            <button className="icon-btn" onClick={()=>setExpandedEmployee(expandedEmployee===row.employee_id?null:row.employee_id)} title={expandedEmployee===row.employee_id?'Hide attendance details':'View attendance details'} aria-label={expandedEmployee===row.employee_id?'Hide attendance details':'View attendance details'}><Eye size={16}/></button>
            {expandedEmployee===row.employee_id&&<div className="attendance-mobile-expanded">
              <section><h3>Working sessions</h3>
                {!row.sessions.length&&<p className="attendance-muted">No valid attendance sessions for this date.</p>}
                {row.sessions.map((session,index)=><div className="attendance-session-card" key={'mobile-session-'+row.employee_id+'-'+index}>
                  <div><strong>Session {index+1}</strong><small>{session.out_at?'Completed session':'Open session · OUT punch pending'}</small></div>
                  <span>{formatAtendeaseTime(session.in_at)} → {session.out_at?formatAtendeaseTime(session.out_at):'Not punched OUT'}</span><b>{session.out_at?hhmm(session.minutes):'In progress'}</b>
                </div>)}
              </section>
              <section><h3>Day calculation</h3><div className="attendance-detail-facts">
                <div><small>Working / required</small><strong>{hhmm(row.total_minutes)} / {hhmm(row.required_minutes)}</strong></div>
                <div><small>Extra / shortage</small><strong className={row.extra_minutes<0?'short-hours-value':''}>{row.open_session?'00:00':signedMinutes(row.extra_minutes)}</strong></div>
                <div><small>Overtime</small><strong>{hhmm(Math.round(row.ot_hours*60))}</strong></div>
                <div><small>Calendar</small><strong>{row.calendar_title||statusLabel(row.calendar_day_type)}</strong></div>
              </div></section>
              <section className="attendance-related-events"><h3>Related punch events</h3>
                {dailyEvents.filter(event=>event.employee_id===row.employee_id).map(event=><div key={'mobile-event-'+event.id}><span className={'punch-pill '+event.event_type.toLowerCase()}>{event.event_type}</span><strong>{formatAtendeaseTime(event.occurred_at)}</strong><small>{event.source}{event.is_voided?' · Voided':''}</small></div>)}
                {!dailyEvents.some(event=>event.employee_id===row.employee_id)&&<p className="attendance-muted">No punch events recorded for this date.</p>}
              </section>
            </div>}
          </article>)}
          {!data&&<div className="attendance-mobile-empty">{loading?'Loading attendance…':'Attendance data is not available.'}</div>}
          {data&&visibleRows.length===0&&<div className="attendance-mobile-empty">No employees match the selected filters.</div>}
        </div>
        <div className="attendance-table-footnote">Working time is displayed as HH:MM. An open session does not generate negative extra minutes until an OUT punch is recorded. Short hours display signed negative minutes.</div>
      </div>
    </>}

    {tab==='punches'&&<div className="panel attendance-punch-panel">
      <div className="attendance-panel-heading"><div><h2>Punch event management</h2><p>Search, inspect and correct recorded attendance events. Voided records remain available for audit.</p></div><span className="event-count">{punchEvents.length} events</span></div>
      <div className="punch-filter-grid">
        <label>From date<input className="date-input" type="date" value={punchStartDate} onChange={e=>setPunchStartDate(e.target.value)}/></label>
        <label>To date<input className="date-input" type="date" value={punchEndDate} onChange={e=>setPunchEndDate(e.target.value)}/></label>
        <label>From time<input className="date-input" type="time" value={punchTimeFrom} onChange={e=>setPunchTimeFrom(e.target.value)}/></label>
        <label>To time<input className="date-input" type="time" value={punchTimeTo} onChange={e=>setPunchTimeTo(e.target.value)}/></label>
        <label className="punch-search-label">Employee search<input value={punchSearch} onChange={e=>setPunchSearch(e.target.value)} placeholder="Employee ID or name"/></label>
        <label>Department<select value={punchDepartment} onChange={e=>setPunchDepartment(e.target.value)}><option value="all">All departments</option>{departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        <label>Event type<select value={punchEventType} onChange={e=>setPunchEventType(e.target.value)}><option value="all">IN and OUT</option><option value="IN">IN only</option><option value="OUT">OUT only</option></select></label>
        <label>Source<select value={punchSource} onChange={e=>setPunchSource(e.target.value)}><option value="all">All sources</option><option value="auto_face">Face terminal</option><option value="mobile_camera">Mobile camera</option><option value="admin_correction">Admin correction</option><option value="testing">Testing</option></select></label>
        <label>Record status<select value={punchStatus} onChange={e=>setPunchStatus(e.target.value)}><option value="all">Valid and voided</option><option value="valid">Valid only</option><option value="voided">Voided only</option></select></label>
        <label>Sort by time<select value={punchSort} onChange={e=>setPunchSort(e.target.value as 'asc'|'desc')}><option value="desc">Newest first</option><option value="asc">Oldest first</option></select></label>
        <button className="icon-btn punch-reset" onClick={()=>{setPunchStartDate(selectedDate);setPunchEndDate(selectedDate);setPunchTimeFrom('');setPunchTimeTo('');setPunchSearch('');setPunchDepartment('all');setPunchEventType('all');setPunchSource('all');setPunchStatus('all');setPunchSort('desc')}} title="Reset filters" aria-label="Reset filters"><RotateCcw size={16}/></button>
      </div>
      <div className="table-wrap attendance-table-wrap"><table className="attendance-table punch-management-table">
        <thead><tr><th>DATE & TIME</th><th>EMPLOYEE</th><th>DEPARTMENT</th><th>EVENT</th><th>SOURCE</th><th>MATCH SCORE</th><th>RECORD STATUS</th><th>ADMIN ACTIONS</th></tr></thead>
        {punchEvents.map(event=><tbody key={event.id}>
          <tr className={event.is_voided?'voided-event-row':''}>
            <td><strong>{formatAtendeaseDate(event.occurred_at)}</strong><small>{formatAtendeaseTime(event.occurred_at)}</small></td>
            <td><strong>{event.full_name}</strong><small>{event.employee_code}</small></td><td>{event.department||'Unassigned'}</td>
            <td><span className={'punch-pill '+event.event_type.toLowerCase()}>{event.event_type}</span></td>
            <td>{event.source.replace(/_/g,' ')}</td><td>{event.confidence===null?'—':(event.confidence*100).toFixed(1)+'%'}</td>
            <td><span className={'punch-record-status '+(event.is_voided?'voided':'valid')}>{event.is_voided?'Voided':'Valid'}</span></td>
            <td className="punch-admin-actions">{!event.is_voided&&<button className="icon-btn" onClick={()=>openCorrection(event)} title="Correct punch time" aria-label="Correct punch time"><Pencil size={16}/></button>}{event.source==='admin_correction'&&<button className="icon-btn" onClick={()=>showCorrectionHistory(event.id)} title="View audit history" aria-label="View audit history"><History size={16}/></button>}</td>
          </tr>
          {historyEventId===event.id&&<tr className="punch-audit-row"><td colSpan={8}>
            <div className="punch-audit-panel"><div><strong>Correction audit history</strong><button className="icon-btn" onClick={()=>setHistoryEventId(null)} title="Close audit history" aria-label="Close audit history"><X size={16}/></button></div>
              {historyLoading?<p>Loading audit history…</p>:!correctionHistory.length?<p>No correction audit entries were found.</p>:correctionHistory.map((entry,index)=><article key={index}>
                <span>Corrected by {entry.actor} · {formatAtendeaseDateTime(entry.created_at)}</span><p><b>Original:</b> {entry.before.occurred_at?formatAtendeaseDateTime(entry.before.occurred_at):'—'} <b>Corrected:</b> {entry.after.occurred_at?formatAtendeaseDateTime(entry.after.occurred_at):'—'}</p><small>Reason: {entry.reason||'Not recorded'}</small>
              </article>)}
            </div>
          </td></tr>}
        </tbody>)}
        {punchLoading&&<tbody><tr><td colSpan={8} className="empty-cell"><LoadingSpinner label="Loading punch records…"/></td></tr></tbody>}
        {!punchLoading&&punchEvents.length===0&&<tbody><tr><td colSpan={8} className="empty-cell">No punch events match these filters.</td></tr></tbody>}
      </table></div>
      <div className="punch-mobile-list">
        {punchEvents.map(event=><article className={'punch-mobile-card '+(event.is_voided?'voided-event-row':'')} key={'mobile-punch-'+event.id}>
          <div className="punch-mobile-card-top"><div><strong>{event.full_name}</strong><small>{event.employee_code} · {event.department||'Unassigned'}</small></div><span className={'punch-record-status '+(event.is_voided?'voided':'valid')}>{event.is_voided?'Voided':'Valid'}</span></div>
          <div className="punch-mobile-card-meta"><div><small>Date & time</small><strong>{formatAtendeaseDateTime(event.occurred_at)}</strong></div><div><small>Event</small><strong><span className={'punch-pill '+event.event_type.toLowerCase()}>{event.event_type}</span></strong></div><div><small>Source</small><strong>{event.source.replace(/_/g,' ')}</strong></div><div><small>Match score</small><strong>{event.confidence===null?'—':(event.confidence*100).toFixed(1)+'%'}</strong></div></div>
          <div className="punch-mobile-actions">{!event.is_voided&&<button className="icon-btn" onClick={()=>openCorrection(event)} title="Correct punch time" aria-label="Correct punch time"><Pencil size={16}/></button>}{event.source==='admin_correction'&&<button className="icon-btn" onClick={()=>showCorrectionHistory(event.id)} title={historyEventId===event.id?'Hide audit history':'View audit history'} aria-label={historyEventId===event.id?'Hide audit history':'View audit history'}><History size={16}/></button>}</div>
          {historyEventId===event.id&&<div className="punch-audit-panel"><div><strong>Correction audit history</strong><button className="icon-btn" onClick={()=>setHistoryEventId(null)} title="Close audit history" aria-label="Close audit history"><X size={16}/></button></div>
            {historyLoading?<p>Loading audit history…</p>:!correctionHistory.length?<p>No correction audit entries were found.</p>:correctionHistory.map((entry,index)=><article key={index}><span>Corrected by {entry.actor} · {formatAtendeaseDateTime(entry.created_at)}</span><p><b>Original:</b> {entry.before.occurred_at?formatAtendeaseDateTime(entry.before.occurred_at):'—'} <b>Corrected:</b> {entry.after.occurred_at?formatAtendeaseDateTime(entry.after.occurred_at):'—'}</p><small>Reason: {entry.reason||'Not recorded'}</small></article>)}
          </div>}
        </article>)}
        {punchLoading&&<div className="attendance-mobile-empty">Loading punch records…</div>}
        {!punchLoading&&punchEvents.length===0&&<div className="attendance-mobile-empty">No punch events match these filters.</div>}
      </div>
      <p className="attendance-table-footnote">Punch events are retained. Voided events are read-only, and administrator corrections require a reason and are recorded with the original value, corrected value, actor and timestamp.</p>
    </div>}

    {tab==='analytics'&&<div className="attendance-analytics-page">
      <div className="panel analytics-controls">
        <div><h2>Attendance analytics</h2><p>Trends and comparisons use the same daily attendance calculations as the attendance table.</p></div>
        <label>From<input className="date-input" type="date" max={todayString} value={analyticsStart} onChange={e=>setAnalyticsStart(e.target.value)}/></label>
        <label>To<input className="date-input" type="date" max={todayString} value={analyticsEnd} onChange={e=>setAnalyticsEnd(e.target.value)}/></label>
        <label>Department<select value={analyticsDepartment} onChange={e=>setAnalyticsDepartment(e.target.value)}><option value="all">All departments</option>{departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
      </div>
      {analyticsLoading&&!analytics?<div className="panel empty-cell"><LoadingState label="Calculating attendance trends…"/></div>:analytics&&<>
        <div className="analytics-kpi-grid">
          <article><span>Overall attendance</span><strong>{analytics.summary.attendance_percentage.toFixed(1)}%</strong><small>{analytics.summary.present_employee_days} present employee-days</small></article>
          <article><span>Scheduled employee-days</span><strong>{analytics.summary.scheduled_employee_days}</strong><small>{analytics.summary.active_employees} active employees</small></article>
          <article><span>Absences</span><strong>{analytics.summary.absent_employee_days}</strong><small>Scheduled days without a valid punch</small></article>
          <article><span>Short-hours days</span><strong>{analytics.summary.short_hours_employee_days}</strong><small>Below required working time</small></article>
          <article><span>Total overtime</span><strong>{hhmm(Math.round(analytics.summary.total_overtime_hours*60))}</strong><small>After company OT rounding</small></article>
        </div>
        <div className="analytics-chart-grid">
          <section className="panel analytics-chart-panel"><div className="attendance-panel-heading"><div><h2>Daily attendance trend</h2><p>Attendance percentage and absence count by day</p></div></div>
            {!analytics.daily.length?<p className="attendance-muted">No completed attendance days in this date range.</p>:<div className="daily-trend-list">{analytics.daily.slice().sort((a,b)=>b.work_date.localeCompare(a.work_date)).map(day=><div className="daily-trend-row" key={day.work_date}>
              <span>{formatAtendeaseDate(day.work_date)}</span>
              <div className="trend-track"><i style={{width:Math.max(0,Math.min(100,day.attendance_percentage))+'%'}}/></div>
              <strong>{day.attendance_percentage.toFixed(0)}%</strong><small>{day.present}/{day.scheduled} present · {day.absent} absent · {day.short_hours} short · {hhmm(Math.round(day.overtime_hours*60))} OT</small>
            </div>)}</div>}
          </section>
          <section className="panel analytics-chart-panel"><div className="attendance-panel-heading"><div><h2>Department comparison</h2><p>Attendance percentage by department</p></div></div>
            {!analytics.departments.length?<p className="attendance-muted">No department data for this range.</p>:<div className="department-trend-list">{analytics.departments.map(dept=><div key={dept.department_id??'unassigned'} className="department-trend-row">
              <div><strong>{dept.department}</strong><small>{dept.present}/{dept.scheduled} present · {dept.absent} absent · {dept.short_hours} short · {hhmm(Math.round(dept.overtime_hours*60))} OT</small></div>
              <div className="trend-track"><i style={{width:Math.max(0,Math.min(100,dept.attendance_percentage))+'%'}}/></div><b>{dept.attendance_percentage.toFixed(1)}%</b>
            </div>)}</div>}
          </section>
        </div>
        <section className="panel analytics-employee-panel"><div className="attendance-panel-heading"><div><h2>Employee attendance summary</h2><p>Present days, absences, short hours and overtime within the selected range</p></div><span className="event-count">{analytics.employees.length} employees</span></div>
          <div className="analytics-employee-mobile-list">
            {analytics.employees.map(employee=><article className="analytics-employee-mobile-card" key={'analytics-mobile-'+employee.employee_id}>
              <div><strong>{employee.full_name}</strong><small>{employee.employee_code} · {employee.department||'Unassigned'}</small></div>
              <span>{employee.attendance_percentage.toFixed(1)}% attendance</span>
              <div className="analytics-employee-mobile-metrics">
                <div><small>Scheduled</small><strong>{employee.scheduled_days}</strong></div><div><small>Present</small><strong>{employee.present_days}</strong></div>
                <div><small>Absent</small><strong>{employee.absent_days}</strong></div><div><small>Short hours</small><strong>{employee.short_hours_days}</strong></div>
                <div><small>Worked</small><strong>{hhmm(employee.worked_minutes)}</strong></div><div><small>Overtime</small><strong>{hhmm(Math.round(employee.overtime_hours*60))}</strong></div>
              </div>
            </article>)}
            {!analytics.employees.length&&<div className="attendance-mobile-empty">No employee attendance data is available for this period.</div>}
          </div>
          <div className="table-wrap"><table className="attendance-table"><thead><tr><th>EMPLOYEE</th><th>DEPARTMENT</th><th>SCHEDULED</th><th>PRESENT</th><th>ABSENT</th><th>SHORT HOURS</th><th>WORKED</th><th>OVERTIME</th><th>ATTENDANCE</th></tr></thead>
            <tbody>{analytics.employees.map(employee=><tr key={employee.employee_id}><td><strong>{employee.full_name}</strong><small>{employee.employee_code}</small></td><td>{employee.department}</td><td>{employee.scheduled_days}</td><td>{employee.present_days}</td><td>{employee.absent_days}</td><td>{employee.short_hours_days}</td><td>{hhmm(employee.worked_minutes)}</td><td>{hhmm(Math.round(employee.overtime_hours*60))}</td><td>{employee.attendance_percentage.toFixed(1)}%</td></tr>)}
            {!analytics.employees.length&&<tr><td colSpan={9} className="empty-cell">No employee attendance data is available for this period.</td></tr>}</tbody>
          </table></div>
        </section>
      </>}
      <p className="attendance-table-footnote">Future dates are not counted as absences. Non-scheduled calendar days do not contribute to attendance percentage. Department and employee metrics use the same daily summary calculations as the attendance table.</p>
    </div>}

    {editingEvent&&<Modal title="Correct punch timestamp" subtitle={editingEvent.full_name+' · '+editingEvent.event_type+' · '+editingEvent.employee_code} onClose={()=>!savingCorrection&&setEditingEvent(null)}>
      <form className="dialog-form" onSubmit={saveCorrection}>
        <div className="dialog-info"><span>Original timestamp · retained in audit history</span><strong>{formatAtendeaseDateTime(editingEvent.occurred_at)}</strong></div>
        <label>Corrected local date and time<input type="datetime-local" value={editEventTime} onChange={e=>setEditEventTime(e.target.value)} required/></label>
        <div className="dialog-info"><span>New timestamp</span><strong>{editEventTime?formatAtendeaseDateTime(editEventTime):'Choose a corrected timestamp'}</strong></div>
        <label>Reason for correction<textarea value={editReason} onChange={e=>setEditReason(e.target.value)} minLength={5} rows={3} required placeholder="Explain why this timestamp needs correction."/></label>
        <p className="field-hint">The IN/OUT event type cannot be changed when linked to a managed session. Saving requires confirmation and writes the original timestamp, corrected timestamp, administrator and correction time to the audit trail.</p>
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>setEditingEvent(null)} disabled={savingCorrection}>Cancel</button><button className="primary-btn" disabled={savingCorrection||editReason.trim().length<5}>{savingCorrection?'Saving…':'Review and save correction'}</button></div>
      </form>
    </Modal>}
  </section>
}

function FaceTerminal({ onLogout, autoFullscreen = false }: { onLogout?: () => void; autoFullscreen?: boolean } = {}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream|null>(null)
  const terminalRootRef = useRef<HTMLElement|null>(null)
  const scanRequestedRef = useRef(false)
  const scanDeadlineRef = useRef(0)
  const companyName = sessionStorage.getItem('attendease_company_name') || 'Company workspace'
  const [cameraError,setCameraError] = useState('')
  const [cameraStatus,setCameraStatus] = useState<'starting'|'ready'|'permission'|'unavailable'>('starting')
  const [backendStatus,setBackendStatus] = useState<'checking'|'connected'|'offline'|'auth'|'blocked'|'error'>('checking')
  const backendOnlineRef = useRef(false)
  const backendFailureMessageRef = useRef('')
  const authLogoutTriggeredRef = useRef(false)
  const [cameraRetryKey,setCameraRetryKey] = useState(0)
  const [serviceState,setServiceState] = useState<'starting'|'ready'|'recognizing'|'locked'|'offline'>('starting')
  const [message,setMessage] = useState('Starting camera and connecting to the attendance service…')
  const [employee,setEmployee] = useState<{name:string;code:string}|null>(null)
  const [lastPunch,setLastPunch] = useState<{type:'IN'|'OUT';time:string}|null>(null)
  const [feedback,setFeedback] = useState<{kind:'success'|'pending'|'error';title:string;detail:string;type?:'IN'|'OUT';time?:string}|null>(null)
  const [recentPunch,setRecentPunch] = useState<{name:string;code:string;type:'IN'|'OUT';time:string}|null>(null)
  const [recognitionStep,setRecognitionStep] = useState<'waiting'|'face_detected'|'recognizing'|'multiple'|'unknown'>('waiting')
  const [currentTime,setCurrentTime] = useState(()=>new Date())
  const [manualScanButtonEnabled,setManualScanButtonEnabled] = useState(true)
  const [scanInProgress,setScanInProgress] = useState(false)
  const [scanArmed,setScanArmed] = useState(true)
  const [fullscreenMode,setFullscreenMode] = useState(()=>autoFullscreen || Boolean(document.fullscreenElement))

  useEffect(()=>{
    const timer=window.setInterval(()=>setCurrentTime(new Date()),1000)
    return ()=>window.clearInterval(timer)
  },[])

  useEffect(()=>{
    let active=true
    const checkBackend=async()=>{
      try{
        await settingsApi.terminalConfig()
        if(!active)return
        backendOnlineRef.current=true
        if(backendFailureMessageRef.current){
          backendFailureMessageRef.current=''
          setMessage('The attendance service has reconnected. You can continue.')
        }
        setBackendStatus('connected')
      }catch(error){
        if(!active)return
        backendOnlineRef.current=false
        const failure=describeBackendFailure(error)
        backendFailureMessageRef.current=failure.message
        if(failure.kind==='auth'){
          setBackendStatus('auth')
          setMessage(failure.message)
          if(onLogout && !authLogoutTriggeredRef.current){
            authLogoutTriggeredRef.current=true
            onLogout()
          }
        }else if(failure.kind==='blocked'){
          setBackendStatus('blocked')
          setMessage(failure.message)
        }else if(failure.kind==='connection'||failure.kind==='service'){
          setBackendStatus('offline')
          setMessage(failure.message)
        }else{
          setBackendStatus('error')
          setMessage(failure.message)
        }
      }
    }
    void checkBackend()
    const timer=window.setInterval(()=>void checkBackend(),15000)
    return ()=>{
      active=false
      window.clearInterval(timer)
    }
  },[])

  useEffect(() => {
    let active = true
    let wakeLock: any = null
    let lockEmployeeId: number | null = null
    let absenceSince: number | null = null
    let stableEmployeeId: number | null = null
    let stableFrames = 0
    let stableSince = 0
    let config = {face_stability_seconds:2,recognition_consistent_frames:3,face_rearm_seconds:3,punch_cooldown_minutes:2,manual_scan_button_enabled:true}
    let configLoaded = false
    let previousPreviewPixels: Uint8ClampedArray | null = null
    let lastPresenceCheckAt = 0
    let previewCanvas: HTMLCanvasElement | null = null
    const sleep = (ms:number) => new Promise(resolve => window.setTimeout(resolve,ms))

    // Local low-resolution motion gate: no image is uploaded while the view is
    // idle. Re-check every 5 seconds in case someone approaches very slowly.
    function shouldCheckPresence(): boolean {
      const video = videoRef.current
      if (!video || !video.videoWidth || !video.videoHeight) return false
      if (!previewCanvas) {
        previewCanvas = document.createElement('canvas')
        previewCanvas.width = 96
        previewCanvas.height = 72
      }
      const context = previewCanvas.getContext('2d', {willReadFrequently:true})
      if (!context) return true
      context.drawImage(video,0,0,previewCanvas.width,previewCanvas.height)
      const current = context.getImageData(0,0,previewCanvas.width,previewCanvas.height).data
      const now = Date.now()
      if (!previousPreviewPixels) {
        previousPreviewPixels = new Uint8ClampedArray(current)
        lastPresenceCheckAt = now
        return true
      }
      let changedPixels = 0
      const pixels = previewCanvas.width * previewCanvas.height
      for (let index=0; index<current.length; index+=4) {
        const difference = Math.abs(current[index]-previousPreviewPixels[index])
          + Math.abs(current[index+1]-previousPreviewPixels[index+1])
          + Math.abs(current[index+2]-previousPreviewPixels[index+2])
        if (difference > 72) changedPixels += 1
      }
      previousPreviewPixels = new Uint8ClampedArray(current)
      const motionRatio = changedPixels / pixels
      if (motionRatio >= 0.012 || now-lastPresenceCheckAt >= 5000) {
        lastPresenceCheckAt = now
        return true
      }
      return false
    }

    function captureFrame():Promise<Blob|null> {
      const video = videoRef.current
      if (!video || !video.videoWidth || !video.videoHeight) return Promise.resolve(null)
      const width = Math.min(640,video.videoWidth)
      const height = Math.max(160,Math.round(video.videoHeight * width / video.videoWidth))
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) return Promise.resolve(null)
      context.drawImage(video,0,0,width,height)
      return new Promise(resolve => canvas.toBlob(blob => resolve(blob),'image/jpeg',0.78))
    }

    function speak(text:string) {
      try {
        if ('speechSynthesis' in window) {
          window.speechSynthesis.cancel()
          const utterance = new SpeechSynthesisUtterance(text)
          utterance.lang = 'en-IN'
          utterance.rate = 0.95
          window.speechSynthesis.speak(utterance)
        }
      } catch {
        // On-screen confirmation remains available if browser speech is blocked.
      }
    }

    async function requestWakeLock() {
      try {
        const nav = navigator as any
        if (active && nav.wakeLock?.request) wakeLock = await nav.wakeLock.request('screen')
      } catch {
        // Device or browser may not support the Screen Wake Lock API.
      }
    }

    async function runLoop() {
      while (active) {
        try {
          const cameraTrack = streamRef.current?.getVideoTracks()[0]
          if (configLoaded && !backendOnlineRef.current) {
            setServiceState('offline')
            setMessage(backendFailureMessageRef.current || 'The attendance server is unavailable. Please wait and try again.')
            await sleep(900)
            continue
          }
          if (!cameraTrack || cameraTrack.readyState === 'ended') {
            setCameraStatus('unavailable')
            setServiceState('starting')
            setMessage('Camera disconnected. Attempting to reconnect…')
            try {
              streamRef.current?.getTracks().forEach(track=>track.stop())
              const replacement = await navigator.mediaDevices.getUserMedia({
                video:{facingMode:'user',width:{ideal:640},height:{ideal:480}},audio:false,
              })
              if (!active) {
                replacement.getTracks().forEach(track=>track.stop())
                return
              }
              streamRef.current = replacement
              if (videoRef.current) {
                videoRef.current.srcObject = replacement
                await videoRef.current.play().catch(()=>{})
              }
              setCameraStatus('ready')
              setCameraError('')
              setServiceState('ready')
              setMessage('Camera reconnected. Please approach the terminal.')
            } catch (cameraReconnectError) {
              const failure = classifyCameraError(cameraReconnectError)
              setCameraStatus(failure.kind)
              setCameraError(failure.message)
              setMessage(failure.message)
              await sleep(1800)
            }
            continue
          }
          if (!configLoaded) {
            // Camera startup is independent of API availability. Keep the camera
            // running and retry tenant settings until the backend becomes reachable.
            config = await settingsApi.terminalConfig()
            configLoaded = true
            backendOnlineRef.current = true
            setBackendStatus('connected')
            setManualScanButtonEnabled(config.manual_scan_button_enabled)
            setScanArmed(true)
            setCameraError('')
            setMessage(config.manual_scan_button_enabled
              ? 'Camera ready. Press Scan employee to begin.'
              : 'Camera active. Please approach the terminal.')
          }
          if (config.manual_scan_button_enabled && lockEmployeeId === null && !scanRequestedRef.current) {
            await sleep(220)
            continue
          }
          if (config.manual_scan_button_enabled && scanRequestedRef.current && Date.now() >= scanDeadlineRef.current) {
            scanRequestedRef.current = false
            setScanInProgress(false)
            setScanArmed(true)
            stableEmployeeId = null
            stableFrames = 0
            stableSince = 0
            setEmployee(null)
            setServiceState('ready')
            setMessage('No employee was verified. Press Scan employee to try again.')
            continue
          }

          if (lockEmployeeId === null && stableEmployeeId === null && !scanRequestedRef.current && !shouldCheckPresence()) {
            await sleep(250)
            continue
          }
          const frame = await captureFrame()
          if (!frame) {
            setServiceState('starting')
            setMessage('Waiting for the camera image…')
            await sleep(500)
            continue
          }

          if (lockEmployeeId !== null) {
            const presence = await faceApi.detectFaceCount(frame)
            if (presence.face_count === 0) {
              if (absenceSince === null) absenceSince = Date.now()
              const emptyFor = Date.now() - absenceSince
              if (emptyFor >= config.face_rearm_seconds * 1000) {
                lockEmployeeId = null
                absenceSince = null
                stableEmployeeId = null
                stableFrames = 0
                stableSince = 0
                setEmployee(null)
                setLastPunch(null)
                setFeedback(null)
                setRecognitionStep('waiting')
                setScanArmed(true)
                setScanInProgress(false)
                setServiceState('ready')
                setMessage(config.manual_scan_button_enabled ? 'Ready. Press Scan employee to scan.' : 'Ready. Please approach the camera.')
              } else {
                setServiceState('locked')
                setMessage('Please move away from the camera so the next employee can scan.')
              }
            } else {
              absenceSince = null
              setServiceState('locked')
              setMessage('Please move away from the camera so the next employee can scan.')
            }
            await sleep(650)
            continue
          }

          // Run the lighter YuNet presence detector first. Full SFace matching
          // is requested only when exactly one face is present.
          const presence = await faceApi.detectFaceCount(frame)
          if (presence.face_count === 0) {
            stableEmployeeId = null
            stableFrames = 0
            stableSince = 0
            setEmployee(null)
            setRecognitionStep('waiting')
            setServiceState('ready')
            setMessage('Ready. Please approach the camera.')
            await sleep(750)
            continue
          }
          if (presence.face_count > 1) {
            stableEmployeeId = null
            stableFrames = 0
            stableSince = 0
            setEmployee(null)
            setLastPunch(null)
            setRecognitionStep('multiple')
            setServiceState('ready')
            setMessage('Multiple faces detected. Please ensure only one person is in front of the camera.')
            await sleep(750)
            continue
          }

          const candidate = await faceApi.recognize(frame,false)
          if (!candidate.matched || candidate.employee_id === null) {
            stableEmployeeId = null
            stableFrames = 0
            stableSince = 0
            setEmployee(null)
            setLastPunch(null)
            const recognitionFeedback = describeRecognitionStatus(candidate.status)
            setRecognitionStep(recognitionFeedback.step)
            setServiceState('ready')
            setMessage(recognitionFeedback.message)
            await sleep(750)
            continue
          }

          const detectedAt = Date.now()
          setRecognitionStep('face_detected')
          if (stableEmployeeId !== candidate.employee_id) {
            stableEmployeeId = candidate.employee_id
            stableFrames = 1
            stableSince = detectedAt
          } else {
            stableFrames += 1
          }
          setRecognitionStep('recognizing')
          setServiceState('recognizing')
          setMessage('Verifying your identity. Please keep looking at the camera…')

          const stableLongEnough = detectedAt - stableSince >= config.face_stability_seconds * 1000
          const enoughFrames = stableFrames >= config.recognition_consistent_frames
          if (stableLongEnough && enoughFrames) {
            const finalFrame = await captureFrame()
            if (!finalFrame) {
              await sleep(500)
              continue
            }
            const verified = await faceApi.recognize(finalFrame,true)
            if (!verified.matched || verified.employee_id !== stableEmployeeId || !verified.punch_token) {
              stableEmployeeId = null
              stableFrames = 0
              stableSince = 0
              setRecognitionStep('face_detected')
              setServiceState('ready')
              setMessage('Identity could not be confirmed consistently. Please face the camera again.')
              await sleep(650)
              continue
            }

            setEmployee({name:verified.full_name || 'Employee',code:verified.employee_code || ''})
            setFeedback(null)
            try {
              const result = await attendanceApi.autoPunch({
                employee_id:verified.employee_id!,
                confidence:verified.similarity,
                punch_token:verified.punch_token,
              })
              lockEmployeeId = verified.employee_id
              absenceSince = null
              scanRequestedRef.current = false
              setScanInProgress(false)
              setScanArmed(false)
              setEmployee({name:result.full_name,code:result.employee_code})
              setServiceState('locked')
              if(result.status === 'pending_admin_review') {
                setLastPunch(null)
                const capturedAt = result.observed_at ? formatAtendeaseDateTime(result.observed_at) : ''
                setFeedback({
                  kind:'pending',
                  title:'Administrator review required',
                  detail:capturedAt
                    ? `Your scan was captured at ${capturedAt}. An administrator must review it before attendance is finalized.`
                    : 'Your scan was captured and is waiting for an administrator. Attendance is not yet finalized.',
                })
                setMessage('Your scan was captured and is waiting for administrator review.')
                speak('Your punch was captured and sent for administrator approval')
              } else if(result.event_type && result.occurred_at) {
                const punchTime = formatAtendeaseTime(result.occurred_at)
                const punchDateTime = formatAtendeaseDateTime(result.occurred_at)
                setLastPunch({type:result.event_type,time:punchDateTime})
                setRecentPunch({
                  name:result.full_name,
                  code:result.employee_code,
                  type:result.event_type,
                  time:punchTime || punchDateTime,
                })
                setFeedback({
                  kind:'success',
                  type:result.event_type,
                  title:result.event_type==='IN'?'Checked In Successfully':'Checked Out Successfully',
                  detail:`${punchDateTime}. Your attendance has been recorded.`,
                  time:punchTime,
                })
                setMessage(`${result.event_type} successfully recorded.`)
                speak(`${result.event_type} successfully recorded`)
              } else {
                setLastPunch(null)
                setFeedback({
                  kind:'error',
                  title:'Attendance could not be confirmed',
                  detail:'The attendance service did not return a completed punch confirmation. Please ask an administrator to verify the record before trying again.',
                })
                setMessage('Attendance could not be confirmed. Please ask an administrator to verify the record.')
              }
            } catch (error) {
              lockEmployeeId = verified.employee_id
              absenceSince = null
              scanRequestedRef.current = false
              setScanInProgress(false)
              setScanArmed(false)
              const failure = describePunchFailure(error)
              if(failure.connectionLost) {
                backendOnlineRef.current = false
                setBackendStatus('offline')
              }
              setFeedback({kind:'error',title:failure.title,detail:failure.message})
              setServiceState(failure.connectionLost?'offline':'locked')
              setMessage(failure.message)
              if (failure.kind==='review') speak('Attendance requires administrator review')
              else if (failure.kind==='cooldown') speak('Please wait before punching again')
            }
            stableEmployeeId = null
            stableFrames = 0
            stableSince = 0
          }
          await sleep(650)
        } catch (error) {
          const failure = describeBackendFailure(error)
          backendFailureMessageRef.current = failure.message
          if (failure.kind === 'auth') {
            backendOnlineRef.current = false
            setBackendStatus('auth')
            if (onLogout && !authLogoutTriggeredRef.current) {
              authLogoutTriggeredRef.current = true
              onLogout()
            }
          } else if (failure.kind === 'blocked') {
            backendOnlineRef.current = false
            setBackendStatus('blocked')
          } else if (failure.kind === 'connection' || failure.kind === 'service') {
            backendOnlineRef.current = false
            setBackendStatus('offline')
          } else {
            setBackendStatus('error')
          }
          setServiceState('offline')
          setMessage(failure.message)
          await sleep(1800)
        }
      }
    }

    async function start() {
      try {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error('This browser does not support camera access. Use Android Chrome over HTTPS.')
        }
        const stream = await navigator.mediaDevices.getUserMedia({
          video:{facingMode:'user',width:{ideal:640},height:{ideal:480}},
          audio:false,
        })
        if (!active) {
          stream.getTracks().forEach(track=>track.stop())
          return
        }
        streamRef.current = stream
        if (videoRef.current) {
          videoRef.current.srcObject = stream
          await videoRef.current.play().catch(()=>{})
        }
        await requestWakeLock()
        setCameraStatus('ready')
        setCameraError('')
        setServiceState('ready')
        setMessage('Camera is ready. Please approach the terminal.')
        void runLoop()
      } catch (error) {
        const failure = classifyCameraError(error)
        setCameraStatus(failure.kind)
        setCameraError(failure.message)
        setServiceState('offline')
        setMessage(failure.message)
      }
    }

    const visibilityHandler = () => {
      if (document.visibilityState === 'visible') void requestWakeLock()
      else {
        try { wakeLock?.release?.(); wakeLock = null } catch {}
      }
    }
    document.addEventListener('visibilitychange',visibilityHandler)
    void start()
    return () => {
      active = false
      document.removeEventListener('visibilitychange',visibilityHandler)
      try { wakeLock?.release?.() } catch {}
      streamRef.current?.getTracks().forEach(track=>track.stop())
      streamRef.current = null
      try { window.speechSynthesis?.cancel() } catch {}
    }
  },[cameraRetryKey])

  function startManualScan(){
    if(!manualScanButtonEnabled||!scanArmed||scanInProgress||serviceState==='offline')return
    scanRequestedRef.current = true
    scanDeadlineRef.current = Date.now() + 20000
    setScanArmed(false)
    setScanInProgress(true)
    setEmployee(null)
    setLastPunch(null)
    setFeedback(null)
    setRecognitionStep('waiting')
    setServiceState('recognizing')
    setMessage('Scanning started. Please face the camera.')
    try{window.speechSynthesis?.cancel()}catch{}
  }

  function retryCamera(){
    if(cameraStatus!=='permission' && cameraStatus!=='unavailable')return
    setCameraError('')
    setCameraStatus('starting')
    setServiceState('starting')
    setMessage('Restarting camera…')
    setCameraRetryKey(value=>value+1)
  }

  async function toggleFullscreen(){
    if(fullscreenMode){
      setFullscreenMode(false)
      try{if(document.fullscreenElement)await document.exitFullscreen()}catch{}
      return
    }
    setFullscreenMode(true)
    try{
      const root=terminalRootRef.current as (HTMLElement & {requestFullscreen?:()=>Promise<void>})|null
      if(root?.requestFullscreen)await root.requestFullscreen()
    }catch{
      // CSS full-window mode is retained as a fallback for browsers without Fullscreen API support.
    }
  }

  useEffect(()=>{
    const onFullscreenChange=()=>{
      if(document.fullscreenElement===terminalRootRef.current)setFullscreenMode(true)
      else if(document.fullscreenElement===null)setFullscreenMode(false)
    }
    document.addEventListener('fullscreenchange',onFullscreenChange)
    return ()=>document.removeEventListener('fullscreenchange',onFullscreenChange)
  },[])

  const stateLabel = backendStatus==='auth' ? 'SIGN-IN REQUIRED'
    : backendStatus==='blocked' ? 'ACCESS NEEDS ATTENTION'
    : backendStatus==='error' ? 'SERVICE ERROR'
    : backendStatus==='offline' ? 'CONNECTION PROBLEM'
    : cameraStatus==='permission' ? 'CAMERA PERMISSION NEEDED'
    : cameraStatus==='unavailable' ? 'CAMERA UNAVAILABLE'
    : serviceState==='recognizing' ? 'VERIFYING EMPLOYEE'
    : serviceState==='locked' ? 'PUNCH COMPLETE · WAITING TO REARM'
    : serviceState==='ready' ? 'READY FOR EMPLOYEE' : 'STARTING'
  const cameraLabel = cameraStatus==='ready' ? 'Camera ready'
    : cameraStatus==='permission' ? 'Permission needed'
    : cameraStatus==='unavailable' ? 'Camera unavailable' : 'Starting camera'
  const backendLabel = backendStatus==='connected' ? 'Attendance service connected'
    : backendStatus==='auth' ? 'Sign-in required'
    : backendStatus==='blocked' ? 'Access restricted'
    : backendStatus==='error' ? 'Service error'
    : backendStatus==='offline' ? 'Connection problem' : backendStatus==='checking' ? 'Checking service' : 'Needs attention'
  const dateLabel = formatAtendeaseDate(currentTime)
  const timeLabel = formatAtendeaseTime(currentTime)
  const isCameraReady = cameraStatus==='ready'
  const terminalUnavailable = !isCameraReady || backendStatus!=='connected'

  return <section ref={terminalRootRef} className={fullscreenMode?'terminal-page terminal-fullscreen-mode':'terminal-page'}>
    <header className="terminal-header">
      <div className="terminal-brand">
        <div className="terminal-brand-mark"><img src="/brand/fingerprint-a.svg" alt="AtendEase" /></div>
        <div><strong>AtendEase</strong><span>FACE ATTENDANCE TERMINAL</span></div>
      </div>
      <div className="terminal-header-actions">
        <div className="terminal-clock"><strong>{timeLabel}</strong><span>{dateLabel}</span></div>
        {onLogout&&<button className="secondary-btn terminal-signout-toggle" onClick={onLogout}>Sign out</button>}
        {!fullscreenMode&&<button className="secondary-btn terminal-fullscreen-toggle" onClick={toggleFullscreen}>
          <Maximize2 size={16}/> Full screen
        </button>}
      </div>
    </header>

    <div className="terminal-company-bar">
      <div><Building2 size={17}/><span>{companyName}</span></div>
      <div className="terminal-connection-list">
        <span className={`terminal-indicator ${cameraStatus==='ready'?'online':cameraStatus==='starting'?'checking':'offline'}`}>
          <Camera size={14}/>{cameraLabel}
        </span>
        <span className={`terminal-indicator ${backendStatus==='connected'?'online':backendStatus==='checking'?'checking':'offline'}`}>
          {backendStatus==='connected'?<Wifi size={14}/>:<WifiOff size={14}/>} {backendLabel}
        </span>
      </div>
      <a className="secondary-btn terminal-install-toggle terminal-android-download" href="https://www.atendease.com/download" target="_blank" rel="noreferrer">
        <Download size={15}/> Get the Android app
      </a>
    </div>

    <div className="terminal-intro">
      <div><div className="eyebrow">EMPLOYEE SELF-SERVICE</div><h1>Welcome</h1><p>Look at the camera to record your attendance.</p></div>
      <span className="terminal-live-pill"><i/> Terminal active</span>
    </div>

    <div className="terminal-layout">
      <div className="panel terminal-camera">
        <div className="terminal-section-heading">
          <div><h2>Face scanner</h2><p>Stand in front of the camera and look straight ahead</p></div>
          <span className="terminal-camera-live"><i/> LIVE</span>
        </div>
        <div className={`camera-frame terminal-video ${isCameraReady?'camera-is-ready':'camera-is-unavailable'}`}>
          <video ref={videoRef} autoPlay playsInline muted/>
          {isCameraReady
            ? <div className="terminal-camera-guide" aria-hidden="true"><div/><span>{recognitionStep==='multiple'?'ONE FACE AT A TIME':recognitionStep==='unknown'?'NOT RECOGNIZED':recognitionStep==='recognizing'?'VERIFYING…':recognitionStep==='face_detected'?'FACE DETECTED':'POSITION YOUR FACE HERE'}</span></div>
            : <div className="terminal-camera-cover">
                {cameraStatus==='permission'?<ShieldCheck size={42}/>:<Camera size={42}/>}
                <strong>{cameraStatus==='permission'?'Camera permission needed':cameraStatus==='unavailable'?'Camera unavailable':'Starting camera…'}</strong>
                <span>{cameraStatus==='permission'?'Allow camera access in your browser settings, then retry.':cameraStatus==='unavailable'?'Check that the camera is available and not being used by another app.':'Connecting to the device camera.'}</span>
              </div>}
        </div>

        <div className={`terminal-state terminal-state-${backendStatus==='offline'||cameraStatus==='permission'||cameraStatus==='unavailable'?'offline':serviceState}`} role="status" aria-live="polite">
          <span className="terminal-state-dot"/>
          <strong>{stateLabel}</strong>
          <span>{message}</span>
        </div>
        {(cameraError||cameraStatus==='permission'||cameraStatus==='unavailable')&&
          <div className="terminal-recovery">
            <span>{cameraError || 'The camera is not ready yet.'}</span>
            <button className="icon-btn" onClick={retryCamera} disabled={cameraStatus==='starting'} title="Retry camera connection" aria-label="Retry camera connection"><RefreshCw size={16}/></button>
          </div>}
        {backendStatus==='offline'&&<div className="terminal-offline-note"><WifiOff size={15}/> Attendance is paused until the backend reconnects. No automatic punch retry is being sent.</div>}
        {backendStatus==='auth'&&<div className="terminal-offline-note"><ShieldCheck size={15}/> Your sign-in is no longer valid. Sign in again to continue. {onLogout&&<button className="secondary-btn" onClick={onLogout}>Sign in again</button>}</div>}
        <p className="attendance-disclaimer">Keep this page open in the foreground and keep the phone powered. Android may suspend camera access when the screen sleeps or the browser is sent to the background.</p>
      </div>

      <div className="panel result-panel terminal-result-panel">
        <div className="terminal-section-heading"><div><h2>Attendance confirmation</h2><p>IN or OUT is selected automatically from the employee’s current session</p></div><ShieldCheck size={20}/></div>

        {employee
          ? <div className={`terminal-result-card ${feedback?'terminal-result-'+feedback.kind:'terminal-result-processing'}`}>
              <div className="terminal-result-icon">
                {feedback?.kind==='success'?<CheckCircle2 size={32}/>:feedback?.kind==='pending'?<Clock3 size={32}/>:feedback?.kind==='error'?<AlertCircle size={32}/>:<ScanFace size={32}/>}
              </div>
              <span className="terminal-result-eyebrow">{feedback?.kind==='success'?'ATTENDANCE CONFIRMED':feedback?.kind==='pending'?'PENDING ADMIN REVIEW':feedback?.kind==='error'?'ATTENDANCE NOT CONFIRMED':'IDENTITY VERIFIED'}</span>
              <h2>{feedback?.title || 'Processing attendance…'}</h2>
              <div className="terminal-employee-identity"><strong>{employee.name}</strong><span>Employee ID · {employee.code}</span></div>
              {feedback?.detail&&<p>{feedback.detail}</p>}
              {feedback?.type&&<div className={`terminal-punch-type ${feedback.type.toLowerCase()}`}>{feedback.type==='IN'?'CHECKED IN':'CHECKED OUT'} <span>{feedback.time || ''}</span></div>}
            </div>
          : <div className="terminal-idle-state">
              <div className="terminal-idle-icon"><ScanFace size={42}/></div>
              <strong>{backendStatus==='auth'?'Sign-in required':backendStatus==='blocked'?'Attendance access unavailable':backendStatus==='error'?'Attendance service needs attention':backendStatus==='offline'?'Attendance service unavailable':!isCameraReady?'Camera is not ready':recognitionStep==='multiple'?'Please scan one person at a time':recognitionStep==='unknown'?'Employee not recognized':recognitionStep==='recognizing'?'Verifying your identity':recognitionStep==='face_detected'?'Face detected':'Ready when you are'}</strong>
              <p>{backendStatus==='auth'?'Your sign-in is no longer valid. Please sign in again to continue.':backendStatus==='blocked'||backendStatus==='error'?message:backendStatus==='offline'?message:!isCameraReady?'Use the camera recovery option to restore the preview.':recognitionStep==='multiple'?'Only one employee should stand in front of the camera.':recognitionStep==='unknown'?'Please try again with your face clearly visible. Contact an administrator if recognition keeps failing.':recognitionStep==='recognizing'?'Keep your face visible while the terminal verifies your identity.':recognitionStep==='face_detected'?'Keep looking straight at the camera.':'Step in front of the camera to begin your attendance scan.'}</p>
            </div>}

        {manualScanButtonEnabled&&<button className="primary-btn terminal-scan-button" disabled={!scanArmed||scanInProgress||terminalUnavailable} onClick={startManualScan}>
          <ScanFace size={19}/>{scanInProgress?'Scanning employee…':scanArmed?'Scan employee':'Waiting for camera area to clear'}
        </button>}


        {!employee&&recentPunch&&<div className="terminal-recent-punch">
          <div><span>LATEST CONFIRMED PUNCH</span><small>{recentPunch.time}</small></div>
          <strong>{recentPunch.name}</strong>
          <div className="terminal-recent-meta"><span>{recentPunch.code}</span><b className={recentPunch.type.toLowerCase()}>{recentPunch.type}</b></div>
        </div>}
        <div className="system-foot"><ShieldCheck size={16}/><span>Face verification and session validation are handled by the attendance server. Voice feedback is optional and may not be supported by every browser.</span></div>
      </div>
    </div>
  </section>
}
function AdminLogin({onLogin,developerOnly=false}:{onLogin:(token:string)=>void;developerOnly?:boolean}) {
  const [username,setUsername]=useState('')
  const [password,setPassword]=useState('')
  const [confirmPassword,setConfirmPassword]=useState('')
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const [loginStatus,setLoginStatus]=useState('')
  const [registering,setRegistering]=useState(!developerOnly && new URLSearchParams(window.location.search).get('register') === '1')
  const [developerMode]=useState(developerOnly)
  const [company,setCompany]=useState('')
  const [googleEmail,setGoogleEmail]=useState('')
  const [googleIdToken,setGoogleIdToken]=useState('')
  const [usernameAvailability,setUsernameAvailability]=useState<{status:'idle'|'checking'|'available'|'taken'|'error';message:string}>({status:'idle',message:''})
  const [emailAvailability,setEmailAvailability]=useState<{status:'idle'|'checking'|'available'|'taken'|'error';message:string}>({status:'idle',message:''})
  const [registrationStep,setRegistrationStep]=useState(0)
  const googleButtonRef=useRef<HTMLDivElement|null>(null)

  useEffect(()=>{
    if(!registering||registrationStep!==2)return
    const clientId=import.meta.env.VITE_GOOGLE_CLIENT_ID
    const googleWindow=window as typeof window & {google?:any}
    if(!clientId||!googleButtonRef.current)return
    const renderGoogleButton=()=>{
      if(!googleWindow.google?.accounts?.id||!googleButtonRef.current)return
      googleWindow.google.accounts.id.initialize({client_id:clientId,callback:(response:{credential:string})=>{
        setGoogleIdToken(response.credential)
        setEmailAvailability({status:'checking',message:'Checking whether this email is already registered…'})
        try{
          const payload=response.credential.split('.')[1].replace(/-/g,'+').replace(/_/g,'/')
          const decoded=JSON.parse(atob(payload))
          const email=String(decoded.email||'')
          setGoogleEmail(email)
          setError('')
          void authApi.checkCompanyEmail(response.credential).then(result=>{
            setEmailAvailability({status:result.available?'available':'taken',message:result.message})
          }).catch(err=>{
            setEmailAvailability({status:'error',message:err instanceof Error?err.message:'Could not check this email. Please try again.'})
          })
        }catch{
          setEmailAvailability({status:'error',message:'Google sign-in succeeded, but the email could not be read. Please try again.'})
        }
      }})
      googleButtonRef.current.innerHTML=''
      googleWindow.google.accounts.id.renderButton(googleButtonRef.current,{theme:'outline',size:'large',shape:'rectangular',text:'signup_with',width:320})
    }
    if(googleWindow.google?.accounts?.id)renderGoogleButton()
    else {
      const script=document.querySelector('script[src="https://accounts.google.com/gsi/client"]')
      script?.addEventListener('load',renderGoogleButton)
      return ()=>script?.removeEventListener('load',renderGoogleButton)
    }
  },[registering,registrationStep])

  useEffect(()=>{
    if(!registering||registrationStep!==1)return
    const candidate=username.trim()
    if(candidate.length<3){setUsernameAvailability({status:'idle',message:candidate?'Enter at least 3 characters.':''});return}
    setUsernameAvailability({status:'checking',message:'Checking username availability…'})
    let active=true
    const timer=window.setTimeout(()=>{
      void authApi.checkCompanyUsername(candidate).then(result=>{
        if(active)setUsernameAvailability({status:result.available?'available':'taken',message:result.message})
      }).catch(err=>{
        if(active)setUsernameAvailability({status:'error',message:err instanceof Error?err.message:'Could not check username availability.'})
      })
    },350)
    return ()=>{active=false;window.clearTimeout(timer)}
  },[registering,registrationStep,username])

  function startRegistration(){
    setError('');setCompany('');setUsername('');setPassword('');setConfirmPassword('')
    setGoogleEmail('');setGoogleIdToken('');setUsernameAvailability({status:'idle',message:''});setEmailAvailability({status:'idle',message:''});setRegistrationStep(0);setRegistering(true)
  }
  function goBack(){
    if(registrationStep===0){setRegistering(false);setError('');return}
    setError('')
    setRegistrationStep(step=>step-1)
  }
  async function submit(e:FormEvent) {
    e.preventDefault()
    setError('')
    setLoginStatus('')
    if(developerMode){
      setBusy(true)
      try{
        const data=await developerApi.login(username,password,setLoginStatus)
        sessionStorage.setItem('attendease_admin_token',data.access_token)
        sessionStorage.setItem('attendease_admin_username',data.username)
        sessionStorage.setItem('attendease_admin_role','developer')
        onLogin(data.access_token)
      }catch(err){setError(err instanceof Error?err.message:'Login failed')}
      finally{setBusy(false)}
      return
    }
    if(registering){
      if(registrationStep===0){
        if(company.trim().length<2){setError('Please enter a company name with at least 2 characters.');return}
        setRegistrationStep(1);return
      }
      if(registrationStep===1){
        if(username.trim().length<3){setError('Your username must contain at least 3 characters.');return}
        if(usernameAvailability.status!=='available'){setError('Please choose a username that is available.');return}
        setRegistrationStep(2);return
      }
      if(registrationStep===2){
        if(!googleIdToken){setError('Please sign up with Google to verify your company email.');return}
        if(emailAvailability.status!=='available'){setError('Please use a Google email address that is available.');return}
        setRegistrationStep(3);return
      }
      if(registrationStep===3){
        if(password.length<8){setError('Your password must contain at least 8 characters.');return}
        setRegistrationStep(4);return
      }
      if(password!==confirmPassword){setError('Passwords do not match.');return}
      setBusy(true)
      try{
        await authApi.registerCompany({company_name:company.trim(),username:username.trim(),google_id_token:googleIdToken,password})
        window.history.replaceState({},'',window.location.pathname);setRegistering(false);setRegistrationStep(0);setGoogleEmail('');setGoogleIdToken('')
        setPassword('');setConfirmPassword('')
        setError('Company account created. Please sign in with your company username and password.')
      }catch(err){setError(err instanceof Error?err.message:'Could not create company account')}
      finally{setBusy(false)}
      return
    }
    setBusy(true)
    try{
      const fullscreenRoot=document.documentElement as HTMLElement & {requestFullscreen?:()=>Promise<void>}
      if(!document.fullscreenElement&&fullscreenRoot.requestFullscreen)fullscreenRoot.requestFullscreen().catch(()=>{})
      const result=await adminApi.login(username,password,setLoginStatus)
      if(result.role!=='terminal'&&document.fullscreenElement){try{await document.exitFullscreen()}catch{}}
      sessionStorage.setItem('attendease_admin_token',result.access_token);sessionStorage.setItem('attendease_admin_username',result.username)
      sessionStorage.setItem('attendease_admin_role',result.role);sessionStorage.setItem('attendease_company_name',result.company_name||'')
      sessionStorage.setItem('attendease_company_id',String(result.company_id||''))
      sessionStorage.setItem('attendease_subscription_status',result.subscription_status||'active')
      sessionStorage.setItem('attendease_grace_days_remaining',String(result.grace_days_remaining||0))
      sessionStorage.setItem('attendease_grace_ends_at',result.grace_ends_at||'')
      setSubscriptionStatus(result.subscription_status||'active');setGraceDaysRemaining(result.grace_days_remaining||0);setGraceEndsAt(result.grace_ends_at||'')
      if(result.role==='terminal'){for(const key of ['attendease_admin_token','attendease_admin_username','attendease_admin_role','attendease_company_name','attendease_company_id']){const value=sessionStorage.getItem(key);if(value!==null)localStorage.setItem(key,value)}}
      else{for(const key of ['attendease_admin_token','attendease_admin_username','attendease_admin_role','attendease_company_name','attendease_company_id','attendease_force_password_reset'])localStorage.removeItem(key)}
      if(result.force_password_reset)sessionStorage.setItem('attendease_force_password_reset','true');else sessionStorage.removeItem('attendease_force_password_reset')
      onLogin(result.access_token)
    }catch(err){setError(err instanceof Error?err.message:'Login failed')}
    finally{setBusy(false)}
  }

  const stepContent=[
    {eyebrow:'YOUR COMPANY',title:"Let's get to know your company.",question:'First, what is your company called?',hint:'Use the name your employees and customers know.'},
    {eyebrow:'YOUR SIGN-IN',title:'Choose your company username.',question:'What username would you like to use?',hint:'You will use this username whenever you sign in to AtendEase.'},
    {eyebrow:'EMAIL VERIFICATION',title:'Which email should we connect?',question:'Verify your company email with Google.',hint:'This confirms that you own or can access this email address.'},
    {eyebrow:'SECURE YOUR ACCOUNT',title:'Create a password.',question:'Choose a strong password for your company account.',hint:'Use at least 8 characters.'},
    {eyebrow:'ALMOST THERE',title:'One last check.',question:'Please enter your password again.',hint:'This makes sure there are no typing mistakes.'},
  ][registrationStep]

  return <div className="auth-screen"><form className="auth-card guided-registration-card" onSubmit={submit}>
    <div className="brand-mark auth-mark"><img src="/brand/fingerprint-a.svg" alt="AtendEase" /></div>
    <div className="eyebrow">ATENDEASE</div>
    {registering?<>
      <div className="guided-progress" aria-label={`Step ${registrationStep+1} of 5`}>
        <div className="guided-progress-track"><span style={{width:`${(registrationStep+1)*20}%`}}/></div>
        <small>STEP {registrationStep+1} OF 5</small>
      </div>
      <div className="guided-step-copy">
        <div className="eyebrow">{stepContent.eyebrow}</div>
        <h1>{stepContent.title}</h1>
        <p>{stepContent.question}</p>
      </div>
      {registrationStep===0&&<label>Company name<input autoFocus value={company} onChange={e=>setCompany(e.target.value)} minLength={2} maxLength={160} placeholder="e.g. Acme Engineering" required/></label>}
      {registrationStep===1&&<label>Company username<input autoFocus autoComplete="username" value={username} onChange={e=>setUsername(e.target.value)} minLength={3} maxLength={80} placeholder="Choose a unique username" required/><small className="field-hint">This username must be unique across AtendEase.</small>{usernameAvailability.message&&<span className={'availability-message '+usernameAvailability.status}>{usernameAvailability.message}</span>}</label>}
      {registrationStep===2&&<div className="google-signup-field"><label>Company email</label>{googleEmail?<div className="google-email-confirmed">{googleEmail} <span>Verified with Google</span></div>:<div className="google-button-area" ref={googleButtonRef}/>}<small>{stepContent.hint}</small>{emailAvailability.message&&<span className={'availability-message '+emailAvailability.status}>{emailAvailability.message}</span>}{googleEmail&&<button type="button" className="text-action" onClick={()=>{setGoogleEmail('');setGoogleIdToken('');setEmailAvailability({status:'idle',message:''})}}>Use another Google account</button>}</div>}
      {registrationStep===3&&<label>Password<input autoFocus type="password" autoComplete="new-password" value={password} onChange={e=>setPassword(e.target.value)} minLength={8} maxLength={200} placeholder="At least 8 characters" required/><small className="field-hint">{stepContent.hint}</small></label>}
      {registrationStep===4&&<><label>Confirm password<input autoFocus type="password" autoComplete="new-password" value={confirmPassword} onChange={e=>setConfirmPassword(e.target.value)} minLength={8} maxLength={200} placeholder="Enter your password again" required/></label><div className="guided-summary"><strong>Company setup summary</strong><span>{company}</span><span>@{username}</span><span>{googleEmail}</span></div></>}
      {error&&<div className="inline-error">{error}</div>}
      <div className="guided-actions">
        <button type="button" className="secondary-btn" onClick={goBack} disabled={busy}>{registrationStep===0?'Back to sign in':'Back'}</button>
        <button className="primary-btn auth-submit" disabled={busy||(registrationStep===1&&usernameAvailability.status!=='available')||(registrationStep===2&&(!googleIdToken||emailAvailability.status!=='available'))} aria-busy={busy}>{busy?<><LoadingSpinner size={16}/> Creating company…</>:registrationStep===4?'Create company account':'Continue'}</button>
      </div>
      <p className="guided-footer">Your information is saved as you move through each step.</p>
    </>:<>
      <h1>{developerMode?'Developer sign in':'Sign in'}</h1>
      <p>{developerMode?'Authorized developer access.':'Sign in with your company username and password.'}</p>
      <label>Username<input autoComplete="username" value={username} onChange={e=>setUsername(e.target.value)} required/></label>
      <label>Password<input type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} required/></label>
      {busy&&<div className="auth-wake-status" role="status" aria-live="polite"><LoadingSpinner size={20}/><div className="auth-wake-copy"><strong>{loginStatus||'Connecting to AtendEase…'}</strong><span>The server may need a little time to wake up. Keep this page open; sign-in will continue automatically.</span></div></div>}
      {error&&<div className={error.startsWith('Company account created')?'inline-success':'inline-error'}>{error}</div>}
      <button className="primary-btn auth-submit" disabled={busy} aria-busy={busy}>{busy?<><LoadingSpinner size={16}/> Connecting and signing in…</>:'Sign in securely'}</button>
      {!developerMode&&!developerOnly&&<button type="button" className="secondary-btn" onClick={startRegistration}>Register a new company</button>}
    </>}
  </form></div>
}
function LegacyDeveloperConsole({onLogout}:{onLogout:()=>void}) {
  const [tab,setTab]=useState<'Overview'|'Companies'|'User Management'|'Terminal sessions'|'Plans'|'Audit'|'System'|'Platform Monitoring'|'Testing'|'Settings'>('Overview')
  const [companyDirectory,setCompanyDirectory]=useState<any[]>([])
  const [companyDirectorySearch,setCompanyDirectorySearch]=useState('')
  const [companyDirectoryStatus,setCompanyDirectoryStatus]=useState('all')
  const [companyDirectorySort,setCompanyDirectorySort]=useState('created_desc')
  const [companyDirectoryPage,setCompanyDirectoryPage]=useState(1)
  const [companyDirectoryPages,setCompanyDirectoryPages]=useState(1)
  const [companyDirectoryTotal,setCompanyDirectoryTotal]=useState(0)
  const [companyDirectoryLoading,setCompanyDirectoryLoading]=useState(false)
  const [selectedCompanyProfile,setSelectedCompanyProfile]=useState<any>(null)
  const [selectedCompanyProfileLoading,setSelectedCompanyProfileLoading]=useState(false)
  const [platformUsers,setPlatformUsers]=useState<any[]>([])
  const [userSearch,setUserSearch]=useState('')
  const [userRoleFilter,setUserRoleFilter]=useState('all')
  const [userStatusFilter,setUserStatusFilter]=useState('all')
  const [userSort,setUserSort]=useState('created_desc')
  const [userPage,setUserPage]=useState(1)
  const [userPages,setUserPages]=useState(1)
  const [userTotal,setUserTotal]=useState(0)
  const [usersLoading,setUsersLoading]=useState(false)
  const [selectedUser,setSelectedUser]=useState<any>(null)
  const [selectedUserLoading,setSelectedUserLoading]=useState(false)
  const [userActionLoading,setUserActionLoading]=useState(false)
  const [userLockDuration,setUserLockDuration]=useState('60')
  const [userActionReason,setUserActionReason]=useState('Developer account administration')
  const [testingCompanyId,setTestingCompanyId]=useState('')
  const [sandboxLoading,setSandboxLoading]=useState(false)
  const [sandboxInfo,setSandboxInfo]=useState<any>(null)
  const [data,setData]=useState<DeveloperOverviewData|null>(null)
  const [plans,setPlans]=useState<SubscriptionPlan[]>([])
  const [audit,setAudit]=useState<any[]>([])
  const [auditEvents,setAuditEvents]=useState<any[]>([])
  const [auditSearch,setAuditSearch]=useState('')
  const [auditActionFilter,setAuditActionFilter]=useState('all')
  const [auditEntityFilter,setAuditEntityFilter]=useState('all')
  const [auditStartDate,setAuditStartDate]=useState('')
  const [auditEndDate,setAuditEndDate]=useState('')
  const [auditPage,setAuditPage]=useState(1)
  const [auditPages,setAuditPages]=useState(1)
  const [auditTotal,setAuditTotal]=useState(0)
  const [auditLoading,setAuditLoading]=useState(false)
  const [developerProfile,setDeveloperProfile]=useState<any>(null)
  const [developerSessions,setDeveloperSessions]=useState<any[]>([])
  const [settingsLoading,setSettingsLoading]=useState(false)
  const [settingsSaving,setSettingsSaving]=useState(false)
  const [profileUsername,setProfileUsername]=useState('')
  const [profileCurrentPassword,setProfileCurrentPassword]=useState('')
  const [passwordCurrent,setPasswordCurrent]=useState('')
  const [passwordNew,setPasswordNew]=useState('')
  const [securityCurrentPassword,setSecurityCurrentPassword]=useState('')
  const [sessionTtlHours,setSessionTtlHours]=useState('8')
  const [system,setSystem]=useState<any>(null)
  const [monitoring,setMonitoring]=useState<any>(null)
  const [monitoringLoading,setMonitoringLoading]=useState(false)
  const [frontendOnline,setFrontendOnline]=useState(typeof navigator==='undefined'?true:navigator.onLine)
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')
  const [loading,setLoading]=useState(false)
  const [search,setSearch]=useState('')
  const [planName,setPlanName]=useState('')
  const [monthly,setMonthly]=useState('499')
  const [annual,setAnnual]=useState('4990')
  const [maxEmployees,setMaxEmployees]=useState('25')
  const [maxAdmins,setMaxAdmins]=useState('2')
  const [storage,setStorage]=useState('250')
  const [companyDialog,setCompanyDialog]=useState<{company:DeveloperCompany;kind:'rename'|'start'|'expiry'|'capacity'}|null>(null)
  const [companyDialogValue,setCompanyDialogValue]=useState('')
  const [companyDialogError,setCompanyDialogError]=useState('')
  const [companyConfirm,setCompanyConfirm]=useState<DeveloperCompany|null>(null)
  const [companyDeleteTarget,setCompanyDeleteTarget]=useState<DeveloperCompany|null>(null)
  const [companyDeletePreview,setCompanyDeletePreview]=useState<Awaited<ReturnType<typeof developerApi.companyDeletePreview>>|null>(null)
  const [companyDeleteConfirmName,setCompanyDeleteConfirmName]=useState('')
  const [companyDeleteFinalStep,setCompanyDeleteFinalStep]=useState(false)
  const [loadingCompanyDeletePreview,setLoadingCompanyDeletePreview]=useState(false)
  const [savingCompanyDelete,setSavingCompanyDelete]=useState(false)
  const [suspensionReason,setSuspensionReason]=useState('')
  const [savingCompany,setSavingCompany]=useState(false)
  const [employeeCompanyId,setEmployeeCompanyId]=useState('')
  const [employeeDirectorySearch,setEmployeeDirectorySearch]=useState('')
  const [employeeDirectoryRows,setEmployeeDirectoryRows]=useState<import('./api').DeveloperEmployeeRow[]>([])
  const [employeeDirectoryPage,setEmployeeDirectoryPage]=useState(1)
  const [employeeDirectoryPages,setEmployeeDirectoryPages]=useState(1)
  const [employeeDirectoryTotal,setEmployeeDirectoryTotal]=useState(0)
  const [loadingEmployees,setLoadingEmployees]=useState(false)
  const [employeeDeleteTarget,setEmployeeDeleteTarget]=useState<import('./api').DeveloperEmployeeRow|null>(null)
  const [employeeDeletePreview,setEmployeeDeletePreview]=useState<import('./api').DeveloperEmployeeDeletePreview|null>(null)
  const [loadingEmployeePreview,setLoadingEmployeePreview]=useState(false)
  const [employeeDeleteConfirmCode,setEmployeeDeleteConfirmCode]=useState('')
  const [employeeDeleteReason,setEmployeeDeleteReason]=useState('Permanent deletion requested by Developer to release this employee code for reuse.')
  const [savingEmployeeDelete,setSavingEmployeeDelete]=useState(false)
  const [terminalRows,setTerminalRows]=useState<import('./api').TerminalSessionRow[]>([])
  const [terminalSearch,setTerminalSearch]=useState('')
  const [terminalCompanyFilter,setTerminalCompanyFilter]=useState('')
  const [terminalLoading,setTerminalLoading]=useState(false)
  const [terminalRenewingId,setTerminalRenewingId]=useState('')
  const [terminalRenewingAll,setTerminalRenewingAll]=useState(false)
  const tabs:('Overview'|'Companies'|'User Management'|'Terminal sessions'|'Plans'|'Audit'|'System'|'Platform Monitoring'|'Testing'|'Settings')[]=['Overview','Companies','User Management','Terminal sessions','Plans','Audit','System','Platform Monitoring','Testing','Settings']
  async function loadAll(){
    setLoading(true);setError('')
    try{const [o,p,a,s]=await Promise.all([developerApi.overview(),developerApi.plans(),developerApi.audit(),developerApi.system()]);setData(o);setPlans(p);setAudit(a);setSystem(s)}
    catch(e){setError(e instanceof Error?e.message:'Could not load platform data')}finally{setLoading(false)}
  }
  useEffect(()=>{loadAll()},[])
  useEffect(()=>{if(tab==='Audit')void loadAuditEvents(1)},[tab,auditActionFilter,auditEntityFilter,auditStartDate,auditEndDate])
  useEffect(()=>{if(tab==='Settings'&&!developerProfile)void loadDeveloperSettings()},[tab])
  async function loadAuditEvents(page= auditPage,searchValue=auditSearch){setAuditLoading(true);setError('');try{const result=await developerApi.auditEvents({search:searchValue.trim()||undefined,action:auditActionFilter,entity_type:auditEntityFilter,start_date:auditStartDate||undefined,end_date:auditEndDate||undefined,page,page_size:25});setAuditEvents(result.events||[]);setAuditPage(result.page||page);setAuditPages(Math.max(1,result.pages||1));setAuditTotal(result.total||0)}catch(e){setError(e instanceof Error?e.message:'Could not load activity history')}finally{setAuditLoading(false)}}
  async function loadDeveloperSettings(){setSettingsLoading(true);setError('');try{const [profile,sessions]=await Promise.all([developerApi.developerProfile(),developerApi.developerSessions()]);setDeveloperProfile(profile);setProfileUsername(profile.username||'');setSessionTtlHours(String(profile.session_ttl_hours||8));setDeveloperSessions(sessions.sessions||[])}catch(e){setError(e instanceof Error?e.message:'Could not load Developer settings')}finally{setSettingsLoading(false)}}
  async function saveDeveloperProfile(e:React.FormEvent){e.preventDefault();setSettingsSaving(true);setError('');try{const result=await developerApi.updateDeveloperProfile({current_password:profileCurrentPassword,username:profileUsername.trim()});setNotice(result.message||'Profile updated.');setProfileCurrentPassword('');onLogout()}catch(err){setError(err instanceof Error?err.message:'Could not update Developer profile')}finally{setSettingsSaving(false)}}
  async function saveDeveloperPassword(e:React.FormEvent){e.preventDefault();setSettingsSaving(true);setError('');try{const result=await developerApi.changeDeveloperPassword({current_password:passwordCurrent,new_password:passwordNew});setNotice(result.message||'Password changed.');setPasswordCurrent('');setPasswordNew('');onLogout()}catch(err){setError(err instanceof Error?err.message:'Could not change Developer password')}finally{setSettingsSaving(false)}}
  async function saveDeveloperSecurity(e:React.FormEvent){e.preventDefault();setSettingsSaving(true);setError('');setNotice('');try{const result=await developerApi.updateDeveloperSecurity({current_password:securityCurrentPassword,session_ttl_hours:Number(sessionTtlHours)});setNotice(result.message||'Security settings updated.');setSecurityCurrentPassword('');await loadDeveloperSettings()}catch(err){setError(err instanceof Error?err.message:'Could not update security settings')}finally{setSettingsSaving(false)}}
  async function logoutAllDeveloperDevices(){if(!(await appConfirm('Sign out every Developer Console session, including this device? You will need to sign in again.')))return;setSettingsSaving(true);setError('');try{await developerApi.logoutAllDeveloperSessions();onLogout()}catch(err){setError(err instanceof Error?err.message:'Could not revoke Developer sessions')}finally{setSettingsSaving(false)}}
  useEffect(()=>{if(tab==='Testing'&&!sandboxInfo&&!sandboxLoading)void loadDeveloperSandbox()},[tab])
  async function loadDeveloperSandbox(){setSandboxLoading(true);setError('');try{const result=await developerApi.sandbox();setSandboxInfo(result);setTestingCompanyId(String(result.company_id))}catch(e){setError(e instanceof Error?e.message:'Could not open Developer Sandbox')}finally{setSandboxLoading(false)}}
  useEffect(()=>{if(tab==='Companies')void loadCompanyDirectory(1)},[tab,companyDirectoryStatus,companyDirectorySort])
  async function loadCompanyDirectory(page=companyDirectoryPage,query=companyDirectorySearch){
    setCompanyDirectoryLoading(true);setError('')
    try{
      const result=await developerApi.companyList({search:query.trim()||undefined,status:companyDirectoryStatus,sort:companyDirectorySort,page,page_size:20})
      setCompanyDirectory(result.companies||[]);setCompanyDirectoryPage(result.page||page);setCompanyDirectoryPages(Math.max(1,result.pages||1));setCompanyDirectoryTotal(result.total||0)
    }catch(e){setError(e instanceof Error?e.message:'Could not load the complete company directory')}
    finally{setCompanyDirectoryLoading(false)}
  }
  async function openCompanyProfile(companyId:number){
    setSelectedCompanyProfileLoading(true);setSelectedCompanyProfile(null);setError('')
    try{setSelectedCompanyProfile(await developerApi.companyProfile(companyId))}
    catch(e){setError(e instanceof Error?e.message:'Could not load company details')}
    finally{setSelectedCompanyProfileLoading(false)}
  }

  useEffect(()=>{if(tab==='User Management')void loadPlatformUsers(1)},[tab,userRoleFilter,userStatusFilter,userSort])
  async function loadPlatformUsers(page= userPage,query=userSearch){
    setUsersLoading(true);setError('')
    try{const result=await developerApi.users({search:query.trim()||undefined,role:userRoleFilter,status:userStatusFilter,sort:userSort,page,page_size:20});setPlatformUsers(result.users||[]);setUserPage(result.page||page);setUserPages(Math.max(1,result.pages||1));setUserTotal(result.total||0)}
    catch(e){setError(e instanceof Error?e.message:'Could not load company user accounts')}
    finally{setUsersLoading(false)}
  }
  async function openPlatformUser(userId:number){
    setSelectedUserLoading(true);setSelectedUser(null);setError('')
    try{setSelectedUser(await developerApi.userProfile(userId))}
    catch(e){setError(e instanceof Error?e.message:'Could not load user profile')}
    finally{setSelectedUserLoading(false)}
  }
  async function runUserAction(user:any,action:'deactivate'|'reactivate'|'lock'|'unlock'|'reset'|'revoke'){
    const labels={deactivate:'deactivate this account and revoke its sessions',reactivate:'reactivate this account',lock:'temporarily lock this account and revoke its sessions',unlock:'unlock this account',reset:'require a password change at next login and revoke sessions',revoke:'revoke all active sessions'}
    if(!(await appConfirm('Are you sure you want to '+labels[action]+' for '+user.username+'?')))return
    setUserActionLoading(true);setError('');setNotice('')
    try{
      let result:any
      if(action==='deactivate')result=await developerApi.deactivateUser(user.id,userActionReason)
      else if(action==='reactivate')result=await developerApi.reactivateUser(user.id,userActionReason)
      else if(action==='lock')result=await developerApi.lockUser(user.id,{duration_minutes:Number(userLockDuration),reason:userActionReason})
      else if(action==='unlock')result=await developerApi.unlockUser(user.id,userActionReason)
      else if(action==='reset')result=await developerApi.forcePasswordReset(user.id,userActionReason)
      else result=await developerApi.revokeUserSessions(user.id,userActionReason)
      setNotice(result?.message||'User account updated.')
      await loadPlatformUsers(userPage)
      if(selectedUser?.user?.id===user.id)await openPlatformUser(user.id)
    }catch(e){setError(e instanceof Error?e.message:'Could not update user account')}
    finally{setUserActionLoading(false)}
  }
  useEffect(()=>{if(tab==='Platform Monitoring')void loadMonitoring()},[tab])
  useEffect(()=>{const online=()=>setFrontendOnline(true),offline=()=>setFrontendOnline(false);window.addEventListener('online',online);window.addEventListener('offline',offline);return()=>{window.removeEventListener('online',online);window.removeEventListener('offline',offline)}},[])
  async function loadMonitoring(){setMonitoringLoading(true);setError('');try{const [snapshot,health]=await Promise.all([developerApi.monitoring(),developerApi.system()]);setMonitoring(snapshot);setSystem(health)}catch(e){setError(e instanceof Error?e.message:'Could not load platform monitoring data')}finally{setMonitoringLoading(false)}}
  useEffect(()=>{if(tab==='Terminal sessions')void loadTerminalRows()},[tab])
  async function loadTerminalRows(){
    setTerminalLoading(true);setError('')
    try{
      const result=await developerApi.terminalSessions({
        company_id:terminalCompanyFilter?Number(terminalCompanyFilter):undefined,
        search:terminalSearch.trim()||undefined,
      })
      setTerminalRows(result.sessions)
    }catch(e){setError(e instanceof Error?e.message:'Could not load platform terminal sessions')}
    finally{setTerminalLoading(false)}
  }
  async function renewOneTerminal(sessionId:string){
    setTerminalRenewingId(sessionId);setError('');setNotice('')
    try{const result=await developerApi.renewTerminalSession(sessionId);setNotice(result.message);await loadTerminalRows()}
    catch(e){setError(e instanceof Error?e.message:'Could not renew terminal session')}
    finally{setTerminalRenewingId('')}
  }
  async function renewPlatformTerminals(){
    const companyId=terminalCompanyFilter?Number(terminalCompanyFilter):undefined
    const scope=companyId?'the selected company':'all active companies'
    if (!(await appConfirm('Renew all non-revoked terminal sessions in '+scope+' for 30 days?'))) return
    setTerminalRenewingAll(true);setError('');setNotice('')
    try{const result=await developerApi.renewAllTerminalSessions(companyId);setNotice(result.message);await loadTerminalRows()}
    catch(e){setError(e instanceof Error?e.message:'Could not renew terminal sessions')}
    finally{setTerminalRenewingAll(false)}
  }
  async function revokePlatformTerminal(sessionId:string){
    if (!(await appConfirm('Revoke this terminal session immediately? Its device will need to sign in again.'))) return
    setTerminalRenewingId(sessionId);setError('');setNotice('')
    try{const result=await developerApi.revokeTerminalSession(sessionId);setNotice(result.message);await loadTerminalRows()}
    catch(e){setError(e instanceof Error?e.message:'Could not revoke terminal session')}
    finally{setTerminalRenewingId('')}
  }
  const companies=(data?.companies||[]).filter(c=>(c.company_name+' '+c.company_id).toLowerCase().includes(search.toLowerCase()))

  async function loadCompanyEmployees(companyId=Number(employeeCompanyId),page=1,query=employeeDirectorySearch){
    if(!companyId)return
    setLoadingEmployees(true)
    setError('')
    try{
      const result=await developerApi.companyEmployees(companyId,query.trim(),page,100)
      setEmployeeDirectoryRows(result.employees)
      setEmployeeDirectoryPage(result.page)
      setEmployeeDirectoryPages(Math.max(1,result.pages))
      setEmployeeDirectoryTotal(result.total)
    }catch(e){
      setError(e instanceof Error?e.message:'Could not load company employees')
      setEmployeeDirectoryRows([])
    }finally{setLoadingEmployees(false)}
  }

  async function refreshDeveloperPage(){
    const tasks:Promise<unknown>[]=[]
    window.dispatchEvent(new CustomEvent('attendease:refresh-page',{detail:{tasks}}))
    const pageTasks:Promise<unknown>[]=[loadAll(),...tasks]
    if(tab==='Companies'&&employeeCompanyId){
      pageTasks.push(loadCompanyEmployees(Number(employeeCompanyId),employeeDirectoryPage,employeeDirectorySearch))
    }
    if(tab==='Terminal sessions')pageTasks.push(loadTerminalRows())
    await Promise.allSettled(pageTasks)
  }

  async function openEmployeePermanentDelete(employee:import('./api').DeveloperEmployeeRow){
    if(!employeeCompanyId)return
    setEmployeeDeleteTarget(employee)
    setEmployeeDeletePreview(null)
    setEmployeeDeleteConfirmCode('')
    setEmployeeDeleteReason('Permanent deletion requested by Developer to release this employee code for reuse.')
    setLoadingEmployeePreview(true)
    setError('')
    try{
      const preview=await developerApi.employeeDeletePreview(Number(employeeCompanyId),employee.id)
      setEmployeeDeletePreview(preview)
    }catch(e){
      setError(e instanceof Error?e.message:'Could not preview employee deletion')
      setEmployeeDeleteTarget(null)
    }finally{setLoadingEmployeePreview(false)}
  }

  async function confirmPermanentEmployeeDelete(){
    if(!employeeDeleteTarget || !employeeDeletePreview || savingEmployeeDelete)return
    const expected=employeeDeleteTarget.employee_code.trim().toUpperCase()
    if(employeeDeleteConfirmCode.trim().toUpperCase()!==expected){
      setError('Enter the exact employee code to confirm permanent deletion.')
      return
    }
    if(employeeDeleteReason.trim().length<5){
      setError('Enter a deletion reason of at least 5 characters.')
      return
    }
    setSavingEmployeeDelete(true)
    setError('')
    try{
      const result=await developerApi.permanentlyDeleteEmployee(
        Number(employeeCompanyId),
        employeeDeleteTarget.id,
        {confirm_employee_code:employeeDeleteConfirmCode.trim(),reason:employeeDeleteReason.trim()}
      )
      setEmployeeDeleteTarget(null)
      setEmployeeDeletePreview(null)
      setEmployeeDeleteConfirmCode('')
      setNotice(result.message)
      if(!result.biometric_files_removed){
        setError('The employee record was deleted, but the private face-enrollment folder could not be removed. Check backend storage logs.')
      }
      await Promise.all([loadCompanyEmployees(Number(employeeCompanyId),employeeDirectoryPage),loadAll()])
    }catch(e){
      setError(e instanceof Error?e.message:'Could not permanently delete employee')
    }finally{setSavingEmployeeDelete(false)}
  }
  const bytes=(n:number)=>n<1048576?`${(n/1024).toFixed(1)} KB`:`${(n/1048576).toFixed(1)} MB`
  async function openCompanyPermanentDelete(company:DeveloperCompany){
    setError('');setNotice('')
    setCompanyDeleteTarget(company)
    setCompanyDeletePreview(null)
    setCompanyDeleteConfirmName('')
    setCompanyDeleteFinalStep(false)
    setLoadingCompanyDeletePreview(true)
    try{
      const preview=await developerApi.companyDeletePreview(company.company_id)
      setCompanyDeletePreview(preview)
    }catch(e){
      setError(e instanceof Error?e.message:'Could not load company deletion preview')
      setCompanyDeleteTarget(null)
    }finally{setLoadingCompanyDeletePreview(false)}
  }
  async function confirmPermanentCompanyDelete(){
    if(!companyDeleteTarget||!companyDeletePreview||savingCompanyDelete)return
    if(companyDeleteConfirmName.trim()!==companyDeletePreview.company_name){
      setError('Type the exact company name to confirm permanent deletion.')
      return
    }
    setSavingCompanyDelete(true);setError('')
    try{
      const result=await developerApi.permanentlyDeleteCompany(companyDeleteTarget.company_id,companyDeleteConfirmName.trim())
      const deletedId=companyDeleteTarget.company_id
      setCompanyDeleteTarget(null);setCompanyDeletePreview(null);setCompanyDeleteConfirmName('');setCompanyDeleteFinalStep(false)
      setNotice(result.message)
      if(!result.biometric_files_removed){
        setError('Company database records were deleted, but some face-enrollment files could not be removed. Check backend storage logs.')
      }
      if(Number(employeeCompanyId)===deletedId){
        setEmployeeCompanyId('');setEmployeeDirectoryRows([]);setEmployeeDirectoryTotal(0)
      }
      await loadAll()
    }catch(e){setError(e instanceof Error?e.message:'Could not permanently delete company')}
    finally{setSavingCompanyDelete(false)}
  }

  async function status(c:DeveloperCompany){
    setError('')
    setSuspensionReason('')
    setCompanyConfirm(c)
  }
  async function confirmCompanyStatus(){
    if(!companyConfirm || savingCompany)return
    const c=companyConfirm
    const active=!c.is_active
    const reason=suspensionReason.trim()
    if(!active && reason.length<5){
      setError('Enter a suspension reason of at least 5 characters.')
      return
    }
    setSavingCompany(true)
    setError('')
    try{
      await developerApi.updateCompany(c.company_id,{
        is_active:active,
        reason:reason || 'Access restored by Developer.',
      })
      setCompanyConfirm(null)
      setSuspensionReason('')
      setNotice(`Company ${active?'activated':'suspended'}.`)
      await loadAll()
    }catch(e){setError(e instanceof Error?e.message:'Could not update company')}
    finally{setSavingCompany(false)}
  }
  function rename(c:DeveloperCompany){
    setCompanyDialog({company:c,kind:'rename'})
    setCompanyDialogValue(c.company_name)
  }
  async function assignPlan(c:DeveloperCompany,value:string){
    try{await developerApi.updateCompany(c.company_id,{plan_id:value?Number(value):null});setNotice('Subscription limits updated.');await loadAll()}
    catch(e){setError(e instanceof Error?e.message:'Could not assign plan')}
  }
  function setSubscriptionDate(c:DeveloperCompany,kind:'start'|'expiry'){
    const raw=kind==='start'?c.subscription_starts_at:c.subscription_expires_at
    const current=raw?new Date(raw).toISOString().slice(0,10):''
    setCompanyDialogError('')
    setCompanyDialog({company:c,kind})
    setCompanyDialogValue(current)
  }
  function setCustomCapacity(c:DeveloperCompany){
    setCompanyDialog({company:c,kind:'capacity'})
    setCompanyDialogValue(String(c.max_employees))
  }
  async function saveCompanyDialog(e:FormEvent){
    e.preventDefault()
    if(!companyDialog)return
    const {company,kind}=companyDialog
    if(kind==='rename'&&!companyDialogValue.trim()){setCompanyDialogError('Company name is required.');return}
    if(kind==='capacity'&&(!/^\d+$/.test(companyDialogValue)||Number(companyDialogValue)<1)){setCompanyDialogError('Employee capacity must be a whole number greater than zero.');return}
    if((kind==='expiry'||kind==='start')&&companyDialogValue&&!/^\d{4}-\d{2}-\d{2}$/.test(companyDialogValue)){setCompanyDialogError('Enter a valid date.');return}
    setSavingCompany(true);setError('');setCompanyDialogError('')
    try{
      const payload=kind==='rename'
        ? {name:companyDialogValue.trim()}
        : kind==='capacity'
          ? {plan_id:null,max_employees:Number(companyDialogValue)}
          : kind==='start'
            ? {subscription_starts_at:companyDialogValue?companyDialogValue+'T00:00:00':null}
            : {subscription_expires_at:companyDialogValue?companyDialogValue+'T23:59:59':null}
      await developerApi.updateCompany(company.company_id,payload)
      setCompanyDialog(null)
      setNotice(kind==='rename'?'Company name updated.':kind==='capacity'?'Custom employee capacity updated.':kind==='start'?'Subscription start date updated.':'Subscription expiry updated.')
      await loadAll()
    }catch(e){const message=e instanceof Error?e.message:'Could not update company';setError(message);setCompanyDialogError(message)}
    finally{setSavingCompany(false)}
  }
  async function savePlan(e:FormEvent){
    e.preventDefault();setError('');setNotice('')
    try{
      await developerApi.createPlan({name:planName.trim(),monthly_price:Number(monthly),annual_price:Number(annual),max_employees:Number(maxEmployees),max_admins:Number(maxAdmins),storage_limit_mb:Number(storage),features:['Face attendance','Monthly reports','Excel export'],is_active:true})
      setPlanName('');setNotice('Plan created.');await loadAll()
    }catch(e){setError(e instanceof Error?e.message:'Could not create plan')}
  }
  async function togglePlan(p:SubscriptionPlan){
    try{await developerApi.updatePlan(p.id,{...p,is_active:!p.is_active});setNotice('Plan status updated.');await loadAll()}
    catch(e){setError(e instanceof Error?e.message:'Could not update plan')}
  }
  return <div className="dev-shell">
    <aside className="dev-sidebar"><div className="dev-brand"><img src="/brand/fingerprint-a.svg" alt="" />AtendEase<small>Legacy developer tools</small></div>{tabs.map(t=><button key={t} className={`dev-nav ${tab===t?'active':''}`} onClick={()=>setTab(t)}>{t}</button>)}<div style={{marginTop:'auto'}}><button className="logout-btn" onClick={onLogout}>Sign out</button></div></aside>
    <main className="dev-main">
      <header className="dev-top"><span>Platform administration / {tab}</span><button className="icon-btn" onClick={()=>void refreshDeveloperPage()} disabled={loading||loadingEmployees||terminalLoading} title="Refresh developer overview" aria-label="Refresh developer overview"><RefreshCw size={16}/></button></header>
      <div className="dev-title"><div className="eyebrow">ATENDEASE PLATFORM OPERATIONS</div><h1>Developer console</h1><p>Manage company accounts, subscription plans, platform activity and developer testing.</p></div>
      {error&&<div className="dev-alert">{error}</div>}{notice&&<div className="report-notice">{notice}</div>}
      {tab==='Overview'&&<>
        <div className="dev-panel">
          <div className="eyebrow">PLATFORM SNAPSHOT</div>
          <h2>Platform at a glance</h2>
          <p className="dev-muted">A consolidated view of company adoption, workforce activity and platform operations.</p>
          <div className="dev-dashboard-actions">
            <button className="secondary-btn" onClick={()=>setTab('Companies')}>Manage companies</button>
            <button className="secondary-btn" onClick={()=>setTab('Terminal sessions')}>Terminal sessions</button>
            <button className="secondary-btn" onClick={()=>setTab('Audit')}>View activity log</button>
          </div>
        </div>
        <div className="dev-kpis">
          {[{label:'Total companies',value:data?.company_count},{label:'Active companies',value:data?.active_company_count},{label:'Suspended companies',value:data?.suspended_company_count},{label:'User accounts',value:data?.account_count},{label:'Total employees',value:data?.employee_count},{label:'Active employees',value:data?.active_employee_count},{label:'Punch events',value:data?.punch_event_count},{label:'Enrollment storage',value:bytes(data?.storage_bytes||0)}].map(x=><div className="dev-kpi" key={x.label}><span>{x.label}</span><strong>{x.value??'—'}</strong></div>)}
        </div>
        <div className="dev-grid">
          <div className="dev-panel">
            <h2>Company status</h2>
            <p className="dev-muted">Current access status across all registered workspaces.</p>
            <div className="dev-kpis">
              <div className="dev-kpi"><span>Active workspaces</span><strong>{data?.active_company_count??'—'}</strong></div>
              <div className="dev-kpi"><span>Suspended workspaces</span><strong>{data?.suspended_company_count??'—'}</strong></div>
            </div>
            <button className="secondary-btn" onClick={()=>setTab('Companies')}>Open company management</button>
          </div>
          <div className="dev-panel">
            <h2>Platform services</h2>
            <p className="dev-muted">Latest health information returned by the backend.</p>
            <div className="system-line"><span>API</span><strong>{system?.api??'—'}</strong></div>
            <div className="system-line"><span>Database</span><strong>{system?.database??'—'}</strong></div>
            <div className="system-line"><span>Application version</span><strong>{system?.app_version??'—'}</strong></div>
            <button className="secondary-btn" onClick={()=>setTab('System')}>View system details</button>
          </div>
        </div>
        <div className="dev-panel">
          <h2>Company usage</h2>
          <p className="dev-muted">Cross-company totals. Biometric images and face templates are never displayed in the dashboard.</p>
          <div className="dev-table"><table><thead><tr><th>Company</th><th>Status</th><th>Plan</th><th>Employees</th><th>Accounts</th><th>Punch events</th></tr></thead><tbody>{(data?.companies||[]).slice(0,10).map(c=><tr key={c.company_id}><td><strong>{c.company_name}</strong><small>ID {c.company_id}</small></td><td><span className={`dev-pill ${c.is_active?'':'off'}`}>{c.is_active?'Active':'Suspended'}</span></td><td>{c.plan_name}</td><td>{c.active_employees}/{c.max_employees}</td><td>{c.accounts}</td><td>{c.punch_events}</td></tr>)}{!data?.companies?.length&&<tr><td colSpan={6} className="empty-cell">{loading?'Loading company usage…':'No company data available.'}</td></tr>}</tbody></table></div>
          <button className="secondary-btn" onClick={()=>setTab('Companies')}>View all companies</button>
        </div>
        <div className="dev-panel">
          <h2>Recent developer activity</h2>
          <p className="dev-muted">Latest recorded platform administration events.</p>
          <div className="dev-table"><table><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Entity</th></tr></thead><tbody>{audit.slice(0,5).map(x=><tr key={x.id}><td>{x.created_at?new Date(x.created_at).toLocaleString():'—'}</td><td>{x.actor_username||'—'}</td><td>{x.action||'—'}</td><td>{x.entity_type||'—'} · {x.entity_id||'—'}</td></tr>)}{!audit.length&&<tr><td colSpan={4} className="empty-cell">{loading?'Loading activity…':'No recent activity recorded.'}</td></tr>}</tbody></table></div>
          <button className="secondary-btn" onClick={()=>setTab('Audit')}>Open full activity log</button>
        </div>
      </>}
      {tab==='Companies'&&<div className='dev-panel'>
  <h2>Registered companies</h2>
  <p className='dev-muted'>Complete company directory. Search, filter and open individual company profiles. Existing company controls remain available below.</p>
  <form className='dev-employee-cleanup-toolbar' onSubmit={e=>{e.preventDefault();void loadCompanyDirectory(1,companyDirectorySearch)}}>
    <input className='date-input dev-search' value={companyDirectorySearch} onChange={e=>setCompanyDirectorySearch(e.target.value)} placeholder='Search company name or ID'/>
    <select className='date-input' value={companyDirectoryStatus} onChange={e=>{setCompanyDirectoryStatus(e.target.value);setCompanyDirectoryPage(1)}}><option value='all'>All statuses</option><option value='active'>Active</option><option value='suspended'>Suspended</option></select>
    <select className='date-input' value={companyDirectorySort} onChange={e=>setCompanyDirectorySort(e.target.value)}><option value='created_desc'>Newest registrations</option><option value='created_asc'>Oldest registrations</option><option value='name_asc'>Company name A–Z</option><option value='name_desc'>Company name Z–A</option><option value='employees_desc'>Most employees</option><option value='employees_asc'>Fewest employees</option><option value='last_activity_desc'>Recent activity</option><option value='last_activity_asc'>Oldest activity</option></select>
    <button className='secondary-btn' type='submit' disabled={companyDirectoryLoading}><Search size={14}/> Search</button>
  </form>
  <div className='dev-employee-cleanup-meta'><span>{companyDirectoryTotal} registered companies</span><span>Showing {companyDirectory.length} on this page</span></div>
  <div className='dev-table'><table><thead><tr><th>Company</th><th>Status</th><th>Employees</th><th>Admins / Accounts</th><th>Registered</th><th>Last activity</th><th>Details</th></tr></thead><tbody>
    {companyDirectory.map(c=><tr key={c.company_id}><td><strong>{c.name}</strong><small>ID {c.company_id}</small></td><td><span className={'dev-pill '+(c.is_active?'':'off')}>{c.is_active?'Active':'Suspended'}</span></td><td>{c.active_employees??c.employees??0} / {c.employees??0}</td><td>{c.admins??c.accounts??0}</td><td>{c.created_at?formatAtendeaseDate(c.created_at):'—'}</td><td>{c.last_activity?formatAtendeaseDateTime(c.last_activity):'—'}</td><td><button className='secondary-btn' type='button' onClick={()=>void openCompanyProfile(c.company_id)}>View details</button></td></tr>)}
    {!companyDirectory.length&&<tr><td colSpan={7} className='empty-cell'>{companyDirectoryLoading?'Loading companies…':'No companies match the selected filters.'}</td></tr>}
  </tbody></table></div>
  <div className='dev-employee-cleanup-pagination'><button className='secondary-btn' disabled={companyDirectoryPage<=1||companyDirectoryLoading} onClick={()=>void loadCompanyDirectory(companyDirectoryPage-1)}>Previous</button><span>Page {companyDirectoryPage} of {companyDirectoryPages}</span><button className='secondary-btn' disabled={companyDirectoryPage>=companyDirectoryPages||companyDirectoryLoading} onClick={()=>void loadCompanyDirectory(companyDirectoryPage+1)}>Next</button></div>
  {(selectedCompanyProfileLoading||selectedCompanyProfile)&&<div className='dev-panel' style={{marginTop:18}}><div className='dev-employee-cleanup-toolbar'><div><h2>Company details</h2><p className='dev-muted'>Read-only company profile and access history.</p></div><button className='secondary-btn' type='button' onClick={()=>setSelectedCompanyProfile(null)}>Close details</button></div>
    {selectedCompanyProfileLoading?<p className='dev-muted'>Loading company profile…</p>:<><div className='dev-kpis'>{[{label:'Employees',value:selectedCompanyProfile.employees?.total??'—'},{label:'Active employees',value:selectedCompanyProfile.employees?.active??'—'},{label:'Admin accounts',value:selectedCompanyProfile.accounts?.admins??'—'},{label:'Punch events',value:selectedCompanyProfile.attendance?.punch_events??'—'}].map(x=><div className='dev-kpi' key={x.label}><span>{x.label}</span><strong>{x.value}</strong></div>)}</div>
    <div className='system-line'><span>Company</span><strong>{selectedCompanyProfile.company?.name||'—'}</strong></div><div className='system-line'><span>Registration date</span><strong>{selectedCompanyProfile.company?.created_at?formatAtendeaseDate(selectedCompanyProfile.company.created_at):'—'}</strong></div><div className='system-line'><span>Plan</span><strong>{selectedCompanyProfile.company?.plan_name||'—'}</strong></div><div className='system-line'><span>Access status</span><strong>{selectedCompanyProfile.company?.is_active?'Active':'Suspended'}</strong></div>
    {selectedCompanyProfile.company?.suspension_reason&&<div className='system-line'><span>Suspension reason</span><strong>{selectedCompanyProfile.company.suspension_reason}</strong></div>}<h3>Employee directory preview</h3><div className='dev-table'><table><thead><tr><th>Employee ID</th><th>Name</th><th>Status</th><th>Created</th></tr></thead><tbody>{(selectedCompanyProfile.employees?.items||[]).slice(0,10).map((x:any)=><tr key={x.id}><td>{x.employee_code}</td><td>{x.full_name}</td><td>{x.is_active?'Active':'Inactive'}</td><td>{x.created_at?formatAtendeaseDate(x.created_at):'—'}</td></tr>)}{!selectedCompanyProfile.employees?.items?.length&&<tr><td colSpan={4} className='empty-cell'>No employee records.</td></tr>}</tbody></table></div><h3>Company accounts</h3><div className='dev-table'><table><thead><tr><th>Username</th><th>Role</th><th>Status</th><th>Created</th></tr></thead><tbody>{(selectedCompanyProfile.accounts?.items||[]).map((x:any)=><tr key={x.id}><td>{x.username}</td><td>{x.role}</td><td>{x.is_active?'Active':'Inactive'}</td><td>{x.created_at?formatAtendeaseDate(x.created_at):'—'}</td></tr>)}{!selectedCompanyProfile.accounts?.items?.length&&<tr><td colSpan={4} className='empty-cell'>No company accounts.</td></tr>}</tbody></table></div><h3>Recent access history</h3><div className='dev-table'><table><thead><tr><th>Time</th><th>Action</th><th>Previous</th><th>New status</th><th>Reason</th><th>Actor</th></tr></thead><tbody>{(selectedCompanyProfile.access_history||[]).slice(0,10).map((x:any)=><tr key={x.id}><td>{x.created_at?formatAtendeaseDateTime(x.created_at):'—'}</td><td>{x.action||'—'}</td><td>{x.previous_status||'—'}</td><td>{x.new_status||'—'}</td><td>{x.reason||'—'}</td><td>{x.actor||'—'}</td></tr>)}{!selectedCompanyProfile.access_history?.length&&<tr><td colSpan={6} className='empty-cell'>No access history recorded.</td></tr>}</tbody></table></div></>}</div>}
</div>}
{tab==='Companies'&&<div className="dev-panel"><h2>Company management</h2><p className="dev-muted">Rename workspaces, activate or suspend access, and assign subscription plans. Plan limits are enforced by the API.</p><input className="date-input dev-search" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search company name or ID"/><div className="dev-table"><table><thead><tr><th>Company</th><th>Status</th><th>Plan</th><th>Employees</th><th>Admins</th><th>Storage</th><th>Subscription status</th><th>Subscription dates</th><th>Actions</th></tr></thead><tbody>{companies.map(c=><tr key={c.company_id}><td><strong>{c.company_name}</strong><small>Created {c.created_at?formatAtendeaseDate(c.created_at):'—'}</small></td><td><span className={`dev-pill ${c.is_active?'':'off'}`}>{c.is_active?'Active':'Suspended'}</span></td><td><select value={c.plan_id??''} onChange={e=>assignPlan(c,e.target.value)}><option value="">Custom</option>{plans.filter(p=>p.is_active).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></td><td>{c.active_employees}/{c.max_employees}</td><td>{c.admins}/{c.max_admins}</td><td>{c.storage_mb.toFixed(1)}/{c.storage_limit_mb} MB</td><td><span className={`dev-pill ${c.subscription_status==='Active'?'':'off'}`}>{c.subscription_status}</span></td><td><small>Starts: {c.subscription_starts_at?formatAtendeaseDate(c.subscription_starts_at):'Immediately'}</small><small>Expires: {c.subscription_expires_at?formatAtendeaseDate(c.subscription_expires_at):'No expiry'}</small></td><td><div className="dev-actions"><button className="secondary-btn" onClick={()=>setCustomCapacity(c)} title="Set custom employee capacity">Capacity</button><button className="secondary-btn" onClick={()=>setSubscriptionDate(c,'start')} title="Set subscription start date">Start</button><button className="secondary-btn" onClick={()=>setSubscriptionDate(c,'expiry')} title="Set subscription expiry">Expiry</button><button className="icon-btn" onClick={()=>rename(c)} title="Rename company" aria-label="Rename company"><Pencil size={16}/></button><button className="icon-btn" onClick={()=>status(c)} title={c.is_active?'Suspend company':'Activate company'} aria-label={c.is_active?'Suspend company':'Activate company'}>{c.is_active?<Power size={16}/>:<RotateCcw size={16}/>}</button><button className="icon-btn employee-action-danger" onClick={()=>void openCompanyPermanentDelete(c)} disabled={savingCompanyDelete} title="Delete company permanently" aria-label="Delete company permanently"><Trash2 size={16}/></button></div></td></tr>)}</tbody></table></div></div>}
      {tab==='Companies'&&<div className="dev-panel dev-employee-cleanup-panel">
        <h2>Permanent employee cleanup</h2>
        <p className="dev-muted">Developer-only tool to permanently remove an employee and free their employee code for reuse. Choose a company to inspect its employees.</p>
        <div className="dev-employee-cleanup-toolbar">
          <label>Company workspace
            <select className="date-input" value={employeeCompanyId} onChange={e=>{
              const next=e.target.value
              setEmployeeCompanyId(next)
              setEmployeeDirectorySearch('')
              setEmployeeDirectoryRows([])
              setEmployeeDirectoryPage(1)
              if(next)void loadCompanyEmployees(Number(next),1,'')
            }}>
              <option value="">Select company</option>
              {(data?.companies||[]).map(company=><option key={company.company_id} value={company.company_id}>{company.company_name} · ID {company.company_id}</option>)}
            </select>
          </label>
          <form onSubmit={e=>{e.preventDefault();void loadCompanyEmployees(Number(employeeCompanyId),1,employeeDirectorySearch)}} className="dev-employee-search">
            <input className="date-input" value={employeeDirectorySearch} onChange={e=>setEmployeeDirectorySearch(e.target.value)} placeholder="Search employee ID or name"/>
            <button className="secondary-btn" type="submit" disabled={!employeeCompanyId||loadingEmployees}><Search size={14}/> Search</button>
          </form>
        </div>
        {employeeCompanyId&&<div className="dev-employee-cleanup-meta"><span>{employeeDirectoryTotal} employees in selected company</span><span>Permanent deletion releases the employee code for reuse only in this company.</span></div>}
        <div className="dev-table">
          <table className="dev-employee-cleanup-table">
            <thead><tr><th>Employee ID</th><th>Employee</th><th>Department</th><th>Status</th><th>Created</th><th>Action</th></tr></thead>
            <tbody>
              {employeeDirectoryRows.map(employee=><tr key={employee.id}>
                <td><strong>{employee.employee_code}</strong></td>
                <td>{employee.full_name}<small>Record #{employee.id}</small></td>
                <td>{employee.department_name||'Unassigned'}</td>
                <td><span className={`dev-pill ${employee.is_active?'':'off'}`}>{employee.is_active?'Active':'Inactive'}</span></td>
                <td>{employee.created_at?formatAtendeaseDate(employee.created_at):'—'}</td>
                <td><button className="icon-btn employee-action-danger" onClick={()=>void openEmployeePermanentDelete(employee)} disabled={savingEmployeeDelete} title="Delete employee permanently" aria-label="Delete employee permanently"><Trash2 size={16}/></button></td>
              </tr>)}
              {!employeeDirectoryRows.length&&<tr><td colSpan={6} className="empty-cell">{loadingEmployees?'Loading employees…':employeeCompanyId?'No employees found for this company and search.':'Select a company to load employees.'}</td></tr>}
            </tbody>
          </table>
        </div>
        {employeeCompanyId&&employeeDirectoryPages>1&&<div className="dev-employee-cleanup-pagination">
          <button className="secondary-btn" disabled={employeeDirectoryPage<=1||loadingEmployees} onClick={()=>void loadCompanyEmployees(Number(employeeCompanyId),employeeDirectoryPage-1)}>Previous</button>
          <span>Page {employeeDirectoryPage} of {employeeDirectoryPages}</span>
          <button className="secondary-btn" disabled={employeeDirectoryPage>=employeeDirectoryPages||loadingEmployees} onClick={()=>void loadCompanyEmployees(Number(employeeCompanyId),employeeDirectoryPage+1)}>Next</button>
        </div>}
      </div>}
      {tab==='Plans'&&<><div className="dev-panel"><h2>Create subscription plan</h2><p className="dev-muted">Prices and entitlements are metadata only; billing and payment collection are not connected in this phase.</p><form className="dev-form" onSubmit={savePlan}>
        <label>Plan name<input value={planName} onChange={e=>setPlanName(e.target.value)} required minLength={2}/></label><label>Monthly price (₹)<input type="number" min="0" value={monthly} onChange={e=>setMonthly(e.target.value)} required/></label><label>Annual price (₹)<input type="number" min="0" value={annual} onChange={e=>setAnnual(e.target.value)} required/></label><label>Max employees<input type="number" min="1" value={maxEmployees} onChange={e=>setMaxEmployees(e.target.value)} required/></label><label>Max admins<input type="number" min="1" value={maxAdmins} onChange={e=>setMaxAdmins(e.target.value)} required/></label><label>Storage limit (MB)<input type="number" min="1" value={storage} onChange={e=>setStorage(e.target.value)} required/></label><button className="primary-btn">Create plan</button>
      </form></div><div className="dev-panel"><h2>Subscription plans</h2><div className="dev-table"><table><thead><tr><th>Plan</th><th>Monthly</th><th>Annual</th><th>Employees</th><th>Admins</th><th>Storage</th><th>Status</th><th></th></tr></thead><tbody>{plans.map(p=><tr key={p.id}><td><strong>{p.name}</strong></td><td>₹{p.monthly_price.toLocaleString('en-IN')}</td><td>₹{p.annual_price.toLocaleString('en-IN')}</td><td>{p.max_employees}</td><td>{p.max_admins}</td><td>{p.storage_limit_mb} MB</td><td><span className={`dev-pill ${p.is_active?'':'off'}`}>{p.is_active?'Active':'Disabled'}</span></td><td><button className="icon-btn" onClick={()=>togglePlan(p)} title={p.is_active?'Disable plan':'Enable plan'} aria-label={p.is_active?'Disable plan':'Enable plan'}>{p.is_active?<Power size={16}/>:<RotateCcw size={16}/>}</button></td></tr>)}</tbody></table></div></div></>}
      {tab==='Audit'&&<div className="dev-panel">
  <div className="dev-employee-cleanup-toolbar"><div><h2>Activity &amp; audit logs</h2><p className="dev-muted">Developer sign-ins, company registrations and access changes, account administration, and other recorded platform actions.</p></div><button className="secondary-btn" type="button" disabled={auditLoading} onClick={()=>void loadAuditEvents(1)}>{auditLoading?'Refreshing…':'Refresh logs'}</button></div>
  <form className="dev-employee-cleanup-toolbar" onSubmit={e=>{e.preventDefault();void loadAuditEvents(1,auditSearch)}}>
    <input className="date-input dev-search" value={auditSearch} onChange={e=>setAuditSearch(e.target.value)} placeholder="Search actor, action, company ID or details"/>
    <select className="date-input" value={auditActionFilter} onChange={e=>{setAuditActionFilter(e.target.value);setAuditPage(1)}}><option value="all">All activities</option><option value="developer.login_succeeded">Successful developer logins</option><option value="developer.login_failed">Failed developer logins</option><option value="company.registered">Company registrations</option><option value="company_suspended">Company suspensions</option><option value="company_reactivated">Company reactivations</option><option value="developer.company_permanently_deleted">Company deletions</option><option value="user.account_deactivated">User deactivated</option><option value="user.account_reactivated">User reactivated</option><option value="user.account_locked">User locked</option><option value="user.account_unlocked">User unlocked</option><option value="user.force_password_reset_enabled">Password reset required</option><option value="user.sessions_revoked">User sessions revoked</option><option value="system.error">Important system errors</option></select>
    <select className="date-input" value={auditEntityFilter} onChange={e=>setAuditEntityFilter(e.target.value)}><option value="all">All record types</option><option value="company">Companies</option><option value="admin_user">User accounts</option><option value="session">Developer sessions</option><option value="developer_account">Developer account</option><option value="system_error">System errors</option></select>
    <label className="dev-muted">From <input className="date-input" type="date" value={auditStartDate} onChange={e=>setAuditStartDate(e.target.value)}/></label>
    <label className="dev-muted">To <input className="date-input" type="date" value={auditEndDate} onChange={e=>setAuditEndDate(e.target.value)}/></label>
    <button className="secondary-btn" type="submit" disabled={auditLoading}>Search</button>
  </form>
  <div className="dev-employee-cleanup-meta"><span>{auditTotal} recorded events</span><span>Page {auditPage} of {auditPages}</span></div>
  <div className="dev-table"><table><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Entity</th><th>Details</th></tr></thead><tbody>{auditEvents.map(x=><tr key={x.id}><td>{formatAtendeaseDateTime(x.created_at)}</td><td>{x.actor_username}</td><td>{x.action}</td><td>{x.entity_type} · {x.entity_id||'—'}</td><td><small>{x.details||'—'}</small></td></tr>)}{!auditEvents.length&&<tr><td colSpan={5} className="empty-cell">{auditLoading?'Loading activity…':'No audit events match these filters.'}</td></tr>}</tbody></table></div>
  <div className="dev-employee-cleanup-pagination"><button className="secondary-btn" disabled={auditPage<=1||auditLoading} onClick={()=>void loadAuditEvents(auditPage-1)}>Previous</button><span>Page {auditPage} of {auditPages}</span><button className="secondary-btn" disabled={auditPage>=auditPages||auditLoading} onClick={()=>void loadAuditEvents(auditPage+1)}>Next</button></div>
  <p className="dev-muted">Persistent backend exception history is not yet collected. Investigate runtime exceptions in the hosting provider logs; this page shows actions recorded by AtendEase.</p>
</div>}
      {tab==='Testing'&&<div className="dev-panel">
  <div className="dev-employee-cleanup-toolbar"><div><h2>Developer Sandbox</h2><p className="dev-muted">A dedicated internal workspace for testing attendance behaviour. Customer company records are not available here.</p></div><button className="secondary-btn" type="button" disabled={sandboxLoading} onClick={()=>void loadDeveloperSandbox()}>{sandboxLoading?'Opening…':'Refresh sandbox'}</button></div>
  <div className="dev-kpis"><div className="dev-kpi"><span>Workspace</span><strong>Developer Sandbox</strong></div><div className="dev-kpi"><span>Sandbox employees</span><strong>{sandboxInfo?.employee_count??'—'}</strong></div><div className="dev-kpi"><span>Isolation</span><strong>Enabled</strong></div></div>
  <p className="dev-muted">Test punches created here are stored under the internal sandbox company and excluded from customer company listings and platform company metrics.</p>
  {sandboxLoading&&!sandboxInfo?<p className="dev-muted">Provisioning isolated sandbox…</p>:testingCompanyId?<TestingPage employees={[]} developerCompanyId={Number(testingCompanyId)}/>:<p className="dev-muted">Sandbox is not available yet.</p>}
</div>}
      {tab==='User Management'&&<div className='dev-panel'>
  <h2>Company user accounts</h2>
  <p className='dev-muted'>View and manage company Admin and Terminal accounts across registered workspaces. Account actions are recorded in the platform activity logs.</p>
  <form className='dev-employee-cleanup-toolbar' onSubmit={e=>{e.preventDefault();void loadPlatformUsers(1,userSearch)}}>
    <input className='date-input dev-search' value={userSearch} onChange={e=>setUserSearch(e.target.value)} placeholder='Search username or company'/>
    <select className='date-input' value={userRoleFilter} onChange={e=>{setUserRoleFilter(e.target.value);setUserPage(1)}}><option value='all'>All company roles</option><option value='admin'>Admin</option><option value='terminal'>Terminal</option></select>
    <select className='date-input' value={userStatusFilter} onChange={e=>{setUserStatusFilter(e.target.value);setUserPage(1)}}><option value='all'>All account statuses</option><option value='active'>Active</option><option value='deactivated'>Deactivated</option><option value='locked'>Locked</option><option value='password_reset_required'>Password reset required</option><option value='never_logged_in'>Never logged in</option><option value='login_unknown'>Login status unknown</option><option value='inactive_7d'>Inactive 7+ days</option><option value='inactive_30d'>Inactive 30+ days</option><option value='inactive_90d'>Inactive 90+ days</option></select>
    <select className='date-input' value={userSort} onChange={e=>setUserSort(e.target.value)}><option value='created_desc'>Newest accounts</option><option value='created_asc'>Oldest accounts</option><option value='username'>Username A–Z</option><option value='last_login_desc'>Latest login</option><option value='last_login_asc'>Oldest login</option><option value='role'>Role</option><option value='company'>Company</option></select>
    <button className='secondary-btn' type='submit' disabled={usersLoading}><Search size={14}/> Search</button>
  </form>
  <div className='dev-employee-cleanup-meta'><span>{userTotal} user accounts</span><span>Showing {platformUsers.length} on this page</span></div>
  <div className='dev-table'><table><thead><tr><th>Username</th><th>Company</th><th>Role</th><th>Status</th><th>Last login</th><th>Created</th><th>Details</th></tr></thead><tbody>
    {platformUsers.map(u=><tr key={u.id}><td><strong>{u.username}</strong><small>Account #{u.id}</small></td><td>{u.company_name}<small>ID {u.company_id}</small></td><td>{u.role}</td><td><span className={'dev-pill '+(u.status==='Active'?'': 'off')}>{u.status}</span></td><td>{u.last_login_at?formatAtendeaseDateTime(u.last_login_at):'Never / unknown'}</td><td>{u.created_at?formatAtendeaseDate(u.created_at):'—'}</td><td><button className='secondary-btn' type='button' onClick={()=>void openPlatformUser(u.id)}>View details</button></td></tr>)}
    {!platformUsers.length&&<tr><td colSpan={7} className='empty-cell'>{usersLoading?'Loading user accounts…':'No user accounts match the selected filters.'}</td></tr>}
  </tbody></table></div>
  <div className='dev-employee-cleanup-pagination'><button className='secondary-btn' disabled={userPage<=1||usersLoading} onClick={()=>void loadPlatformUsers(userPage-1)}>Previous</button><span>Page {userPage} of {userPages}</span><button className='secondary-btn' disabled={userPage>=userPages||usersLoading} onClick={()=>void loadPlatformUsers(userPage+1)}>Next</button></div>
  {(selectedUserLoading||selectedUser)&&<div className='dev-panel' style={{marginTop:18}}><div className='dev-employee-cleanup-toolbar'><div><h2>User account details</h2><p className='dev-muted'>Account security, active sessions and recent authentication events.</p></div><button className='secondary-btn' type='button' onClick={()=>setSelectedUser(null)}>Close details</button></div>
    {selectedUserLoading?<p className='dev-muted'>Loading user profile…</p>:<><div className='dev-kpis'>{[{label:'Active sessions',value:selectedUser.security?.active_sessions??0},{label:'Session records',value:selectedUser.security?.session_records??0},{label:'Failed login attempts',value:selectedUser.security?.failed_login_attempts??0}].map(x=><div className='dev-kpi' key={x.label}><span>{x.label}</span><strong>{x.value}</strong></div>)}</div>
    <div className='system-line'><span>Username</span><strong>{selectedUser.user?.username||'—'}</strong></div><div className='system-line'><span>Company</span><strong>{selectedUser.user?.company_name||'—'}</strong></div><div className='system-line'><span>Role</span><strong>{selectedUser.user?.role||'—'}</strong></div><div className='system-line'><span>Status</span><strong>{selectedUser.user?.status||'—'}</strong></div><div className='system-line'><span>Last login</span><strong>{selectedUser.user?.last_login_at?formatAtendeaseDateTime(selectedUser.user.last_login_at):'Never / unknown'}</strong></div><div className='system-line'><span>Lock expiry</span><strong>{selectedUser.security?.locked_until?formatAtendeaseDateTime(selectedUser.security.locked_until):'—'}</strong></div><div className='system-line'><span>Password reset required</span><strong>{selectedUser.security?.force_password_reset?'Yes':'No'}</strong></div>
    <label>Reason for account action<input className='date-input' value={userActionReason} onChange={e=>setUserActionReason(e.target.value)} /></label><label>Temporary lock duration<select className='date-input' value={userLockDuration} onChange={e=>setUserLockDuration(e.target.value)}><option value='15'>15 minutes</option><option value='60'>1 hour</option><option value='240'>4 hours</option><option value='1440'>24 hours</option><option value='10080'>7 days</option></select></label>
    <div className='dev-dashboard-actions'>{selectedUser.user?.is_active?<><button className='secondary-btn' disabled={userActionLoading} onClick={()=>void runUserAction(selectedUser.user,'deactivate')}>Deactivate</button>{selectedUser.security?.is_locked?<button className='secondary-btn' disabled={userActionLoading} onClick={()=>void runUserAction(selectedUser.user,'unlock')}>Unlock</button>:<button className='secondary-btn' disabled={userActionLoading} onClick={()=>void runUserAction(selectedUser.user,'lock')}>Lock account</button>}</>:<button className='secondary-btn' disabled={userActionLoading} onClick={()=>void runUserAction(selectedUser.user,'reactivate')}>Reactivate</button>}<button className='secondary-btn' disabled={userActionLoading} onClick={()=>void runUserAction(selectedUser.user,'reset')}>Force password reset</button><button className='secondary-btn' disabled={userActionLoading} onClick={()=>void runUserAction(selectedUser.user,'revoke')}>Revoke sessions</button></div>
    <h3>Recent sessions</h3><div className='dev-table'><table><thead><tr><th>Status</th><th>Created</th><th>Last activity</th><th>Expires</th><th>IP address</th></tr></thead><tbody>{(selectedUser.sessions||[]).slice(0,10).map((x:any)=><tr key={x.session_id}><td>{x.status}</td><td>{x.created_at?formatAtendeaseDateTime(x.created_at):'—'}</td><td>{x.last_activity_at?formatAtendeaseDateTime(x.last_activity_at):'—'}</td><td>{x.expires_at?formatAtendeaseDateTime(x.expires_at):'—'}</td><td>{x.ip_address||'—'}</td></tr>)}{!selectedUser.sessions?.length&&<tr><td colSpan={5} className='empty-cell'>No session records.</td></tr>}</tbody></table></div>
    <h3>Recent account events</h3><div className='dev-table'><table><thead><tr><th>Time</th><th>Event</th><th>Result</th><th>Reason</th><th>Actor</th></tr></thead><tbody>{(selectedUser.events||[]).slice(0,10).map((x:any)=><tr key={x.id}><td>{x.created_at?formatAtendeaseDateTime(x.created_at):'—'}</td><td>{x.event_type}</td><td>{x.result}</td><td>{x.reason||'—'}</td><td>{x.actor||'—'}</td></tr>)}{!selectedUser.events?.length&&<tr><td colSpan={5} className='empty-cell'>No account events recorded.</td></tr>}</tbody></table></div></>}</div>}
</div>}
      {tab==='Terminal sessions'&&<div className="dev-panel">
        <h2>Platform terminal session management</h2>
        <p className="dev-muted">View terminal login sessions across companies. Renewing extends the server-side access window for 30 days without requiring the terminal device to log in again. Revoked sessions cannot be restored.</p>
        <div className="dev-employee-cleanup-toolbar">
          <label>Company workspace
            <select className="date-input" value={terminalCompanyFilter} onChange={e=>setTerminalCompanyFilter(e.target.value)}>
              <option value="">All active companies</option>
              {(data?.companies||[]).map(company=><option key={company.company_id} value={company.company_id}>{company.company_name} · ID {company.company_id}</option>)}
            </select>
          </label>
          <input className="date-input" value={terminalSearch} onChange={e=>setTerminalSearch(e.target.value)} placeholder="Search terminal username or company"/>
          <button className="icon-btn" onClick={()=>void loadTerminalRows()} disabled={terminalLoading} title="Refresh terminal sessions" aria-label="Refresh terminal sessions"><RefreshCw size={16}/></button>
          <button className="primary-btn" onClick={()=>void renewPlatformTerminals()} disabled={terminalRenewingAll}>{terminalRenewingAll?'Renewing…':terminalCompanyFilter?'Authenticate company terminals · 30 days':'Authenticate all terminals · 30 days'}</button>
        </div>
        <div className="dev-kpis">
          {[{label:'Listed sessions',value:terminalRows.length},{label:'Active',value:terminalRows.filter(x=>x.status==='Active').length},{label:'Expired',value:terminalRows.filter(x=>x.status==='Expired').length},{label:'Revoked',value:terminalRows.filter(x=>x.status==='Revoked').length}].map(x=><div className="dev-kpi" key={x.label}><span>{x.label}</span><strong>{x.value}</strong></div>)}
        </div>
        <div className="dev-table"><table><thead><tr><th>Company / Terminal</th><th>Status</th><th>Last activity</th><th>Valid until</th><th>IP address</th><th>Action</th></tr></thead><tbody>
          {terminalRows.map(row=><tr key={row.session_id}><td><strong>{row.company_name}</strong><small>{row.username} · Company ID {row.company_id}</small></td><td><span className={'dev-pill '+(row.status==='Active'?'':'off')}>{row.status}</span></td><td>{row.last_activity_at?formatAtendeaseDateTime(row.last_activity_at):'—'}</td><td>{row.expires_at?formatAtendeaseDateTime(row.expires_at):'—'}</td><td>{row.ip_address||'—'}</td><td><div className="dev-actions"><button className="icon-btn" disabled={terminalRenewingId===row.session_id||row.status==='Revoked'||!row.user_active||!row.company_active} onClick={()=>void renewOneTerminal(row.session_id)} title="Renew terminal session for 30 days" aria-label="Renew terminal session for 30 days"><RotateCcw size={16}/></button><button className="icon-btn employee-action-danger" disabled={terminalRenewingId===row.session_id||row.status==='Revoked'} onClick={()=>void revokePlatformTerminal(row.session_id)} title="Revoke terminal session" aria-label="Revoke terminal session"><ShieldCheck size={16}/></button></div></td></tr>)}
          {!terminalRows.length&&<tr><td colSpan={6} className="empty-cell">{terminalLoading?'Loading terminal sessions…':'No terminal login sessions match this filter.'}</td></tr>}
        </tbody></table></div>
        <p className="dev-muted">Security: renewal is restricted to non-revoked sessions for active terminal accounts in active companies. All renewal actions are recorded in the developer audit log. For a revoked session, sign in on the terminal device again.</p>
      </div>}
      {tab==='Platform Monitoring'&&<div className="dev-panel">
        <div className="dev-employee-cleanup-toolbar"><div><h2>Platform monitoring</h2><p className="dev-muted">Operational health and offline attendance reconciliation across company workspaces.</p></div><button className="secondary-btn" type="button" onClick={()=>void loadMonitoring()} disabled={monitoringLoading}>{monitoringLoading?'Refreshing…':'Refresh status'}</button></div>
        <div className="dev-kpis">
          {[{label:'Backend API',value:system?.api||'Unknown'},{label:'Database',value:system?.database||'Unknown'},{label:'Browser network',value:frontendOnline?'Online':'Offline'},{label:'Sync events accepted · 7 days',value:monitoring?.sync?.accepted_events??'—'},{label:'Sync events needing review · 7 days',value:monitoring?.sync?.pending_review_events??'—'}].map(item=><div className="dev-kpi" key={item.label}><span>{item.label}</span><strong>{item.value}</strong></div>)}
        </div>
        <h3>Service availability</h3>
        <div className="system-line"><span>Backend API</span><strong>{system?.api||'Not checked'}</strong></div>
        <div className="system-line"><span>Database connection</span><strong>{system?.database||'Not checked'}</strong></div>
        <div className="system-line"><span>Browser network connection</span><strong>{frontendOnline?'Online':'Offline'}</strong></div>
        <div className="system-line"><span>Last attendance sync receipt</span><strong>{monitoring?.sync?.last_receipt_at?formatAtendeaseDateTime(monitoring.sync.last_receipt_at):'No sync receipts recorded'}</strong></div>
        <h3>Failed / review-required attendance synchronization</h3>
        <p className="dev-muted">Shows offline attendance events that the server placed in pending review during the last 7 days. These are not necessarily transport failures; they require administrator review.</p>
        <div className="dev-table"><table><thead><tr><th>Received</th><th>Company</th><th>Device</th><th>Employee ID</th><th>Event</th><th>Reason</th></tr></thead><tbody>{(monitoring?.recent_sync_reviews||[]).map((item:any)=><tr key={item.id}><td>{item.received_at?formatAtendeaseDateTime(item.received_at):'—'}</td><td>{item.company_name}</td><td>{item.device_id}</td><td>{item.employee_id}</td><td>{item.event_type}</td><td>{item.reason||'Administrator review required'}</td></tr>)}{!monitoring?.recent_sync_reviews?.length&&<tr><td colSpan={6} className="empty-cell">{monitoringLoading?'Loading synchronization records…':'No review-required offline sync events in the last 7 days.'}</td></tr>}</tbody></table></div>
        <h3>Deployment information</h3>
        <div className="system-line"><span>Backend deployment provider</span><strong>{system?.deployment?.provider||'Unknown'}</strong></div>
        <div className="system-line"><span>Service</span><strong>{system?.deployment?.service_name||'Not exposed by hosting environment'}</strong></div>
        <div className="system-line"><span>Running deployment ID</span><strong>{system?.deployment?.deployment_id||'Not exposed by hosting environment'}</strong></div>
        <div className="system-line"><span>Running commit</span><strong>{system?.deployment?.commit||'Not exposed by hosting environment'}</strong></div>
        <p className="dev-muted">This identifies the deployment currently serving the API. A historical last-successful-deployment timeline is not available from the current backend configuration.</p>
        <h3>Recent backend errors</h3>
        <p className="dev-muted">{monitoring?.backend_error_history?.message||'Persistent backend error history is not currently collected by AtendEase. Use the hosting provider runtime logs to investigate server exceptions.'}</p>
      </div>}
      {tab==='Settings'&&<div className="dev-panel">
  <div className="dev-employee-cleanup-toolbar"><div><h2>Developer settings</h2><p className="dev-muted">Manage your Developer Console identity, password, active sessions and sign-in security.</p></div><button className="secondary-btn" type="button" disabled={settingsLoading} onClick={()=>void loadDeveloperSettings()}>{settingsLoading?'Loading…':'Refresh settings'}</button></div>
  {settingsLoading&&!developerProfile?<p className="dev-muted">Loading account settings…</p>:<>
    <div className="dev-panel"><h3>Developer profile</h3><p className="dev-muted">Change the username used for future Developer Console sign-ins. Updating it signs out existing sessions.</p><form className="dialog-form" onSubmit={saveDeveloperProfile}><label>Developer username<input className="date-input" minLength={3} maxLength={80} pattern="[A-Za-z0-9_.-]+" value={profileUsername} onChange={e=>setProfileUsername(e.target.value)} required/></label><label>Current password<input className="date-input" type="password" autoComplete="current-password" value={profileCurrentPassword} onChange={e=>setProfileCurrentPassword(e.target.value)} required/></label><button className="primary-btn" disabled={settingsSaving}>{settingsSaving?'Saving…':'Update profile'}</button></form></div>
    <div className="dev-panel"><h3>Change password</h3><p className="dev-muted">Use at least 12 characters. All active sessions will be revoked after the password changes.</p><form className="dialog-form" onSubmit={saveDeveloperPassword}><label>Current password<input className="date-input" type="password" autoComplete="current-password" value={passwordCurrent} onChange={e=>setPasswordCurrent(e.target.value)} required/></label><label>New password<input className="date-input" type="password" autoComplete="new-password" minLength={12} value={passwordNew} onChange={e=>setPasswordNew(e.target.value)} required/></label><button className="primary-btn" disabled={settingsSaving||passwordNew.length<12}>{settingsSaving?'Saving…':'Change password'}</button></form></div>
    <div className="dev-panel"><h3>Active sessions</h3><p className="dev-muted">Review recent sign-ins and revoke every device when you suspect an account has been exposed.</p><div className="dev-table"><table><thead><tr><th>Created</th><th>Last activity</th><th>IP address</th><th>Expires</th><th>Status</th></tr></thead><tbody>{developerSessions.map(x=><tr key={x.session_id}><td>{formatAtendeaseDateTime(x.created_at)} {x.is_current?'(This device)':''}</td><td>{x.last_activity_at?formatAtendeaseDateTime(x.last_activity_at):'—'}</td><td>{x.ip_address||'Not available'}</td><td>{formatAtendeaseDateTime(x.expires_at)}</td><td>{x.status}</td></tr>)}{!developerSessions.length&&<tr><td colSpan={5} className="empty-cell">No session history available.</td></tr>}</tbody></table></div><button className="danger-btn" type="button" disabled={settingsSaving||!developerSessions.some(x=>x.status==='Active')} onClick={()=>void logoutAllDeveloperDevices()}>Log out from all devices</button></div>
    <div className="dev-panel"><h3>Security settings</h3><p className="dev-muted">Choose the maximum lifetime for new Developer Console sessions. Existing sessions keep their current expiry.</p><form className="dialog-form" onSubmit={saveDeveloperSecurity}><label>Session duration<select className="date-input" value={sessionTtlHours} onChange={e=>setSessionTtlHours(e.target.value)}><option value="1">1 hour</option><option value="2">2 hours</option><option value="4">4 hours</option><option value="8">8 hours</option><option value="12">12 hours</option><option value="24">24 hours</option></select></label><label>Current password<input className="date-input" type="password" autoComplete="current-password" value={securityCurrentPassword} onChange={e=>setSecurityCurrentPassword(e.target.value)} required/></label><button className="primary-btn" disabled={settingsSaving}>{settingsSaving?'Saving…':'Save security settings'}</button></form></div>
  </>}
</div>}
      {tab==='System'&&<div className="dev-grid"><div className="dev-panel"><h2>Service health</h2>{[['API',system?.api],['Database',system?.database],['Version',system?.app_version],['Database engine',system?.database_dialect],['Python',system?.python_version],['Private storage path',system?.private_storage_path_exists?'Available':'Missing'],['YuNet model',system?.face_models?.yunet?'Available':'Missing'],['SFace model',system?.face_models?.sface?'Available':'Missing']].map(([k,v])=><div className="system-line" key={String(k)}><span>{k}</span><strong>{v??'—'}</strong></div>)}</div><div className="dev-panel"><h2>Disk usage</h2><p className="dev-muted">Filesystem metrics for private data volume or app directory.</p><strong>{system?.disk?.free_bytes?bytes(system.disk.free_bytes)+' free':'—'}</strong><div className="dev-pre">{system?.disk?JSON.stringify(system.disk,null,2):'No disk data available'}</div></div></div>}
      <div className="dev-footer">AtendEase · Developer console</div>
    </main>
    {companyDialog&&<Modal title={companyDialog.kind==='rename'?'Rename company':companyDialog.kind==='capacity'?'Set custom employee capacity':companyDialog.kind==='start'?'Set subscription start date':'Set subscription expiry'} subtitle={companyDialog.company.company_name} onClose={()=>!savingCompany&&setCompanyDialog(null)}>
      <form className="dialog-form" onSubmit={saveCompanyDialog}>
        <label>{companyDialog.kind==='rename'?'Company name':companyDialog.kind==='capacity'?'Maximum active employees':companyDialog.kind==='start'?'Start date':'Expiry date'}
          <input
            type={companyDialog.kind==='rename'?'text':companyDialog.kind==='capacity'?'number':'date'}
            value={companyDialogValue}
            onChange={e=>setCompanyDialogValue(e.target.value)}
            min={companyDialog.kind==='capacity'?1:undefined}
            required={companyDialog.kind==='rename'||companyDialog.kind==='capacity'}
          />
        </label>
        {companyDialog.kind==='expiry'&&<p className="field-hint">Leave the date empty to remove the expiry. Otherwise, access remains valid through the selected local date.</p>}
        {companyDialog.kind==='start'&&<p className="field-hint">Leave empty to make the subscription active immediately. A future date marks it as Scheduled.</p>}
        {companyDialog.kind==='capacity'&&<p className="field-hint">Custom capacity applies when no named plan is assigned. Existing employees are retained; employee additions above this limit are blocked.</p>}
        {companyDialogError&&<p className="field-error" role="alert">{companyDialogError}</p>}
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>setCompanyDialog(null)} disabled={savingCompany}>Cancel</button><button type="submit" className="primary-btn" disabled={savingCompany}>{savingCompany?'Saving…':'Save changes'}</button></div>
      </form>
    </Modal>}
    {employeeDeleteTarget&&<Modal title="Permanently delete employee?" subtitle={employeeDeleteTarget.full_name+' · '+employeeDeleteTarget.employee_code} onClose={()=>{if(!savingEmployeeDelete){setEmployeeDeleteTarget(null);setEmployeeDeletePreview(null)}}}>
      <div className="dev-delete-warning">
        <strong>This action cannot be undone.</strong>
        <p>The employee record and all linked attendance history, punch events, attendance sessions, department assignment history, face templates, face-enrollment records and recognition grants will be permanently deleted. Their department and company will remain.</p>
      </div>
      {loadingEmployeePreview?<p className="dev-muted">Loading deletion preview…</p>:employeeDeletePreview&&<>
        <div className="dev-delete-summary">
          <div><span>Employee code</span><strong>{employeeDeletePreview.employee.employee_code}</strong></div>
          <div><span>Department</span><strong>{employeeDeletePreview.employee.department_name||'Unassigned'}</strong></div>
          {Object.entries(employeeDeletePreview.related_record_counts).map(([key,count])=><div key={key}><span>{key.replace(/_/g,' ')}</span><strong>{count}</strong></div>)}
          <div><span>Face-enrollment folder</span><strong>{employeeDeletePreview.enrollment_folder_exists?'Present':'Not found'}</strong></div>
        </div>
        <label>Type {employeeDeleteTarget.employee_code} to confirm
          <input autoComplete="off" value={employeeDeleteConfirmCode} onChange={e=>setEmployeeDeleteConfirmCode(e.target.value)} placeholder={employeeDeleteTarget.employee_code}/>
        </label>
        <label>Deletion reason
          <textarea rows={3} minLength={5} maxLength={500} value={employeeDeleteReason} onChange={e=>setEmployeeDeleteReason(e.target.value)} required/>
        </label>
      </>}
      <div className="form-actions">
        <button className="secondary-btn" disabled={savingEmployeeDelete} onClick={()=>{setEmployeeDeleteTarget(null);setEmployeeDeletePreview(null)}}>Cancel</button>
        <button className="primary-btn danger-btn" disabled={loadingEmployeePreview||!employeeDeletePreview||savingEmployeeDelete||employeeDeleteConfirmCode.trim().toUpperCase()!==employeeDeleteTarget.employee_code.trim().toUpperCase()||employeeDeleteReason.trim().length<5} onClick={()=>void confirmPermanentEmployeeDelete()}>{savingEmployeeDelete?'Deleting employee…':'Permanently delete employee'}</button>
      </div>
    </Modal>}
    {companyDeleteTarget&&companyDeletePreview&&!companyDeleteFinalStep&&<Modal title="Permanently delete company?" subtitle={companyDeletePreview.company_name+' · Company ID '+companyDeletePreview.company_id} onClose={()=>{if(!savingCompanyDelete){setCompanyDeleteTarget(null);setCompanyDeletePreview(null)}}}>
      <div className="dev-delete-warning">
        <strong>This is a permanent, irreversible action.</strong>
        <p>All data belonging to this company will be removed, including employee records, face templates and enrollment records, punch events, attendance sessions and summaries, user accounts, terminal sessions/devices, departments, shifts, calendars, settings, and company audit history. The global Developer audit log and other companies will remain.</p>
      </div>
      {loadingCompanyDeletePreview?<p className="dev-muted">Loading deletion preview…</p>:<>
        <div className="dev-delete-summary">
          <div><span>Company ID</span><strong>{companyDeletePreview.company_id}</strong></div>
          <div><span>Company name</span><strong>{companyDeletePreview.company_name}</strong></div>
          <div><span>Registered Google email</span><strong>{companyDeletePreview.company_email||'—'}</strong></div>
          <div><span>Employees</span><strong>{companyDeletePreview.employee_count}</strong></div>
          <div><span>Database records (estimated)</span><strong>{companyDeletePreview.total_database_records}</strong></div>
          <div><span>Face-enrollment files</span><strong>{companyDeletePreview.biometric_file_count} · {(companyDeletePreview.biometric_storage_bytes/1024).toFixed(1)} KB</strong></div>
          {Object.entries(companyDeletePreview.counts_by_table).map(([key,count])=><div key={key}><span>{key.replace(/_/g,' ')}</span><strong>{count}</strong></div>)}
        </div>
        <p className="dialog-copy">First confirmation: review the company identity and the data that will be permanently removed. The next step will require typing the exact company name.</p>
      </>}
      <div className="form-actions">
        <button className="secondary-btn" disabled={savingCompanyDelete} onClick={()=>{setCompanyDeleteTarget(null);setCompanyDeletePreview(null)}}>Cancel</button>
        <button className="primary-btn danger-btn" disabled={loadingCompanyDeletePreview||!companyDeletePreview||savingCompanyDelete} onClick={()=>{setCompanyDeleteFinalStep(true);setError('')}}>I understand — continue</button>
      </div>
    </Modal>}
    {companyDeleteTarget&&companyDeletePreview&&companyDeleteFinalStep&&<Modal title="Final confirmation" subtitle={companyDeletePreview.company_name+' · ID '+companyDeletePreview.company_id} onClose={()=>{if(!savingCompanyDelete){setCompanyDeleteTarget(null);setCompanyDeletePreview(null);setCompanyDeleteFinalStep(false)}}}>
      <div className="dev-delete-warning">
        <strong>Last chance: this cannot be undone.</strong>
        <p>Every company-owned database record and its server-side face-enrollment files will be deleted. This action cannot be reversed or recovered from the app.</p>
      </div>
      <label>Type the exact company name: {companyDeletePreview.company_name}
        <input autoComplete="off" value={companyDeleteConfirmName} onChange={e=>setCompanyDeleteConfirmName(e.target.value)} placeholder={companyDeletePreview.company_name}/>
      </label>
      <div className="form-actions">
        <button className="secondary-btn" disabled={savingCompanyDelete} onClick={()=>{setCompanyDeleteFinalStep(false);setCompanyDeleteConfirmName('');setError('')}}>Back</button>
        <button className="primary-btn danger-btn" disabled={savingCompanyDelete||companyDeleteConfirmName.trim()!==companyDeletePreview.company_name} onClick={()=>void confirmPermanentCompanyDelete()}>{savingCompanyDelete?'Deleting company…':'Permanently delete company'}</button>
      </div>
    </Modal>}
    {companyConfirm&&<Modal title={companyConfirm.is_active?'Suspend company?':'Activate company?'} subtitle={companyConfirm.company_name} onClose={()=>{if(!savingCompany){setCompanyConfirm(null);setSuspensionReason('')}}}>
      <p className="dialog-copy">{companyConfirm.is_active?'All company users will be blocked from signing in until the workspace is reactivated. Existing attendance history will be retained.':'Company users will be allowed to sign in again, subject to subscription expiry and limits.'}</p>
      {companyConfirm.is_active&&<label>Required suspension reason<textarea rows={3} maxLength={1000} minLength={5} value={suspensionReason} onChange={e=>setSuspensionReason(e.target.value)} placeholder="Enter at least 5 characters to explain this suspension."/></label>}
      <div className="form-actions"><button className="secondary-btn" disabled={savingCompany} onClick={()=>{setCompanyConfirm(null);setSuspensionReason('')}}>Cancel</button><button className="primary-btn danger-btn" disabled={savingCompany || (companyConfirm.is_active && suspensionReason.trim().length<5)} onClick={confirmCompanyStatus}>{savingCompany?'Saving…':companyConfirm.is_active?'Suspend workspace':'Activate workspace'}</button></div>
    </Modal>}
  </div>
}

function SessionReviewPage() {
  type PendingRow = Awaited<ReturnType<typeof adminApi.pendingPunches>>['pending_punches'][number]
  type StaleRow = Awaited<ReturnType<typeof adminApi.staleSessions>>['sessions'][number]
  type OfflineReviewRow = Awaited<ReturnType<typeof adminApi.offlinePunchReviews>>['offline_punches'][number]
  const [pendingRows,setPendingRows]=useState<PendingRow[]>([])
  const [offlineRows,setOfflineRows]=useState<OfflineReviewRow[]>([])
  const [staleRows,setStaleRows]=useState<StaleRow[]>([])
  const [threshold,setThreshold]=useState(20)
  const [loading,setLoading]=useState(false)
  const [saving,setSaving]=useState(false)
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')
  const [pendingDialog,setPendingDialog]=useState<{row:PendingRow;action:'close_previous_and_start_new'|'use_pending_as_previous_out'}|null>(null)
  const [previousOutAt,setPreviousOutAt]=useState('')
  const [pendingReason,setPendingReason]=useState('')
  const [staleDialog,setStaleDialog]=useState<{row:StaleRow;action:'record_out'|'accept_existing'}|null>(null)
  const [staleOutAt,setStaleOutAt]=useState('')
  const [staleReason,setStaleReason]=useState('')
  const [offlineDialog,setOfflineDialog]=useState<{row:OfflineReviewRow;action:'close_previous_and_start_new'|'use_pending_as_previous_out'}|null>(null)
  const [offlineReason,setOfflineReason]=useState('')
  const [offlinePreviousOutAt,setOfflinePreviousOutAt]=useState('')
  const [offlineError,setOfflineError]=useState('')
  const [reviewSearch,setReviewSearch]=useState('')
  const [reviewFilter,setReviewFilter]=useState<'all'|'pending'|'stale'>('all')

  async function load(){
    setLoading(true);setError('')
    try{
      const [pending,stale,offline]=await Promise.all([adminApi.pendingPunches(),adminApi.staleSessions(),adminApi.offlinePunchReviews()])
      setPendingRows(pending.pending_punches)
      setOfflineRows(offline.offline_punches)
      setStaleRows(stale.sessions)
      setThreshold(stale.threshold_hours)
    }catch(e){setError(e instanceof Error?e.message:'Could not load attendance review')}
    finally{setLoading(false)}
  }
  useEffect(()=>{load()},[])
  useEffect(()=>{
    const handleRefresh=(event:Event)=>{
      const detail=(event as CustomEvent<{tasks:Promise<unknown>[]}>).detail
      const task=load()
      detail?.tasks?.push(task)
    }
    window.addEventListener('attendease:refresh-page',handleRefresh)
    return ()=>window.removeEventListener('attendease:refresh-page',handleRefresh)
  },[])

  function openPending(row:PendingRow,action:'close_previous_and_start_new'|'use_pending_as_previous_out'){
    setPreviousOutAt('')
    setPendingReason('')
    setPendingDialog({row,action})
  }
  async function submitPending(e:FormEvent){
    e.preventDefault()
    if(!pendingDialog)return
    if(!pendingReason.trim()||pendingReason.trim().length<5){setError('Enter an approval reason of at least 5 characters.');return}
    if(pendingDialog.action==='close_previous_and_start_new'&&!previousOutAt){setError('Enter the actual previous session OUT time.');return}
    setSaving(true);setError('')
    try{
      await adminApi.resolvePendingPunch(pendingDialog.row.id,{
        action:pendingDialog.action,
        previous_out_at:pendingDialog.action==='close_previous_and_start_new'?previousOutAt+':00':undefined,
        reason:pendingReason.trim(),
      })
      setPendingDialog(null)
      setNotice(pendingDialog.action==='close_previous_and_start_new'
        ? 'Previous session closed. Captured punch has been recorded as the next IN.'
        : 'Captured punch has been recorded as the previous session OUT.')
      await load()
    }catch(e){setError(e instanceof Error?e.message:'Could not approve pending punch')}
    finally{setSaving(false)}
  }

  async function submitOfflineReview(e:FormEvent){
    e.preventDefault()
    if(!offlineDialog)return
    if(offlineReason.trim().length<5){setOfflineError('Enter an approval reason of at least 5 characters.');return}
    if(offlineDialog.action==='close_previous_and_start_new'&&!offlinePreviousOutAt){setOfflineError('Enter the actual previous session OUT time.');return}
    if(offlineDialog.action==='close_previous_and_start_new'&&offlineDialog.row.captured_at&&offlinePreviousOutAt>=offlineDialog.row.captured_at.replace(' ','T').slice(0,16)){setOfflineError('The missing OUT must be earlier than the Android scan captured at '+offlineDialog.row.captured_at+'. Please choose an earlier date and time.');return}
    setSaving(true);setOfflineError('');setError('')
    try{
      await adminApi.resolveOfflinePunchReview(offlineDialog.row.id,{
        action:offlineDialog.action,
        previous_out_at:offlineDialog.action==='close_previous_and_start_new'?offlinePreviousOutAt+':00':undefined,
        reason:offlineReason.trim(),
      })
      setOfflineDialog(null);setOfflineReason('');setOfflinePreviousOutAt('');setOfflineError('')
      setNotice(offlineDialog.action==='close_previous_and_start_new'
        ? 'Previous session closed. Android captured punch has been recorded as the next IN.'
        : 'Android captured punch has been recorded as the previous session OUT.')
      await load()
    }catch(e){setOfflineError(e instanceof Error?e.message:'Could not resolve Android punch review')}
    finally{setSaving(false)}
  }

  function openStale(row:StaleRow,action:'record_out'|'accept_existing'){
    setStaleOutAt('')
    setStaleReason('')
    setStaleDialog({row,action})
  }
  async function submitStale(e:FormEvent){
    e.preventDefault()
    if(!staleDialog)return
    if(!staleReason.trim()||staleReason.trim().length<5){setError('Enter a review reason of at least 5 characters.');return}
    if(staleDialog.action==='record_out'&&!staleOutAt){setError('Enter the actual missing OUT time.');return}
    setSaving(true);setError('')
    try{
      const result=await adminApi.resolveStaleSession(staleDialog.row.id,{
        action:staleDialog.action,
        occurred_at:staleDialog.action==='record_out'?staleOutAt+':00':undefined,
        reason:staleReason.trim(),
      })
      setStaleDialog(null)
      setNotice(staleDialog.action==='record_out'
        ? `Missing OUT recorded. ${result.reclassified_event_count} subsequent punch(es) reclassified and attendance recalculated.`
        : 'Existing attendance sequence accepted without changing punch records.')
      await load()
    }catch(e){setError(e instanceof Error?e.message:'Could not resolve session')}
    finally{setSaving(false)}
  }

  // A pending Android offline receipt already represents this same session in the review workspace.
  // Keep it as one actionable exception instead of also showing a duplicate stale-session card.
  const staleWithoutPending=staleRows.filter(row=>
    !pendingRows.some(p=>p.session_id===row.id) && !offlineRows.some(p=>p.session_id===row.id)
  )
  const matchesReviewSearch=(name:string,code:string)=>!reviewSearch.trim()||(name+' '+code).toLowerCase().includes(reviewSearch.trim().toLowerCase())
  const visiblePending=pendingRows.filter(row=>matchesReviewSearch(row.full_name,row.employee_code))
  const visibleOffline=offlineRows.filter(row=>matchesReviewSearch(row.full_name,row.employee_code))
  const visibleStale=staleWithoutPending.filter(row=>matchesReviewSearch(row.full_name,row.employee_code))
  const pendingCount=pendingRows.length+offlineRows.length
  return <section className="page-stack session-review-page session-review-v2">
    <div className="session-review-hero">
      <div><div className="eyebrow">ATTENDANCE CONTROL CENTRE</div><h1>Session review</h1><p>Investigate attendance exceptions, review captured scans and correct incomplete sessions.</p></div>
    </div>
    {error&&<div className="notice error-notice"><AlertCircle size={16}/><span>{error}</span></div>}
    {notice&&<div className="notice success-notice"><CheckCircle2 size={16}/><span>{notice}</span></div>}
    <div className="session-review-metrics">
      <div className="session-review-metric"><span className="metric-icon amber"><AlertCircle size={19}/></span><div><span>Pending approvals</span><strong>{pendingCount}</strong><small>Browser and Android scans</small></div></div>
      <div className="session-review-metric"><span className="metric-icon violet"><Clock3 size={19}/></span><div><span>Stale sessions</span><strong>{staleWithoutPending.length}</strong><small>Threshold: {threshold} hours</small></div></div>
      <div className="session-review-metric"><span className="metric-icon blue"><History size={19}/></span><div><span>Needs attention</span><strong>{pendingCount+staleWithoutPending.length}</strong><small>Open review items</small></div></div>
    </div>
    <div className="panel session-review-workspace">
      <div className="session-review-toolbar">
        <div><h2>Attendance exceptions</h2><p>All pending scans and stale sessions are brought together in one review workspace.</p></div>
        <label className="session-review-search"><Search size={16}/><input value={reviewSearch} onChange={e=>setReviewSearch(e.target.value)} placeholder="Search employee or ID"/></label>
      </div>
      <div className="session-review-tabs">
        <button className={reviewFilter==='all'?'active':''} onClick={()=>setReviewFilter('all')}>All issues <span>{pendingCount+staleWithoutPending.length}</span></button>
        <button className={reviewFilter==='pending'?'active':''} onClick={()=>setReviewFilter('pending')}>Pending approvals <span>{pendingCount}</span></button>
        <button className={reviewFilter==='stale'?'active':''} onClick={()=>setReviewFilter('stale')}>Stale sessions <span>{staleWithoutPending.length}</span></button>
      </div>
      <div className="session-review-list">
        {(reviewFilter==='all'||reviewFilter==='pending')&&visiblePending.map(row=><article className="session-review-item" key={'browser-'+row.id}>
          <div className="review-item-main"><div className="review-item-identity"><span className="review-avatar"><UserRound size={18}/></span><div><strong>{row.full_name}</strong><small>{row.employee_code} · Browser scan</small></div></div><span className="review-state pending">Pending approval</span></div>
          <div className="review-item-details"><div><small>Original IN</small><strong>{formatAtendeaseDateTime(row.session_started_at)}</strong></div><div><small>Scan captured</small><strong>{formatAtendeaseDateTime(row.captured_at)}</strong><small>Recognition {(row.confidence*100).toFixed(1)}%</small></div><div><small>Session age</small><strong>{row.session_age_hours.toFixed(1)} hours</strong></div></div>
          <div className="review-item-actions"><button className="primary-btn" title="Enter when the employee actually left. The captured scan will be saved as the next IN." aria-label="Enter the missing OUT time, then save the captured scan as the next IN" onClick={()=>openPending(row,'close_previous_and_start_new')}>Enter missing OUT time</button><button className="secondary-btn" title="Use this scan's saved time to close the previous session. No new IN will be created." aria-label="Use this captured scan as the previous session's OUT" onClick={()=>openPending(row,'use_pending_as_previous_out')}>Use scan as OUT</button></div>
        </article>)}
        {(reviewFilter==='all'||reviewFilter==='pending')&&visibleOffline.map(row=><article className="session-review-item" key={'android-'+row.id}>
          <div className="review-item-main"><div className="review-item-identity"><span className="review-avatar android"><ScanFace size={18}/></span><div><strong>{row.full_name}</strong><small>{row.employee_code} · Android terminal</small></div></div><span className="review-state pending">Pending approval</span></div>
          <div className="review-item-details"><div><small>Original IN</small><strong>{row.session_started_at?formatAtendeaseDateTime(row.session_started_at):'Unavailable'}</strong></div><div><small>Captured {row.event_type}</small><strong>{row.captured_at?formatAtendeaseDateTime(row.captured_at):'Timestamp unavailable'}</strong><small>Recognition {(row.confidence*100).toFixed(1)}%{row.additional_pending_count>0?' · '+row.additional_pending_count+' later scan(s) queued':''}</small></div><div><small>Session age</small><strong>{row.session_age_hours!==null?row.session_age_hours.toFixed(1)+' hours':'Unavailable'}</strong></div></div>
          <div className="review-item-actions"><button className="primary-btn" title="Enter when the employee actually left. The captured scan will be saved as the next IN." aria-label="Enter the missing OUT time, then save the captured scan as the next IN" disabled={!row.captured_at||!row.session_started_at} onClick={()=>{setOfflineDialog({row,action:'close_previous_and_start_new'});setOfflineReason('');setOfflinePreviousOutAt('');setOfflineError('')}}>Enter missing OUT time</button><button className="secondary-btn" disabled={!row.captured_at||!row.session_started_at||row.event_type!=='OUT'} title={row.event_type!=='OUT'?'This option is available only when the Android scan is an OUT punch.':'Use this scan\'s saved time to close the previous session. No new IN will be created.'} aria-label="Use this captured scan as the previous session's OUT" onClick={()=>{setOfflineDialog({row,action:'use_pending_as_previous_out'});setOfflineReason('');setOfflinePreviousOutAt('');setOfflineError('')}}>Use scan as OUT</button>{row.event_type!=='OUT'&&<small className="review-action-hint" role="status">Available only when the captured scan is an OUT punch.</small>}</div>
        </article>)}
        {(reviewFilter==='all'||reviewFilter==='stale')&&visibleStale.map(row=><article className="session-review-item" key={'stale-'+row.id}>
          <div className="review-item-main"><div className="review-item-identity"><span className="review-avatar stale"><Clock3 size={18}/></span><div><strong>{row.full_name}</strong><small>{row.employee_code} · Attendance session awaiting review</small></div></div><span className="review-state stale">Stale · Review required</span></div>
          <div className="review-item-details"><div><small>Original IN</small><strong>{formatAtendeaseDateTime(row.started_at)}</strong></div><div><small>{row.status==='closed_pending_review'?'Elapsed duration':'Open duration'}</small><strong>{row.age_hours.toFixed(1)} hours</strong><small>{row.status==='closed_pending_review'?'Captured OUT awaiting confirmation':'Configured threshold: '+threshold+' hours'}</small></div><div className="review-timeline"><small>Recent activity</small>{row.recent_activity.length?row.recent_activity.slice(-3).map(x=><span key={x.id}>{x.event_type} · {formatAtendeaseDateTime(x.occurred_at)} · {x.source}</span>):<span>No later punch events</span>}</div></div>
          <div className="review-item-actions"><button className="primary-btn" onClick={()=>openStale(row,'record_out')}>Enter missing OUT + recalculate</button><button className="secondary-btn" disabled={row.status!=='closed_pending_review'} title={row.status!=='closed_pending_review'?'No later OUT punch has been recorded yet.':''} onClick={()=>openStale(row,'accept_existing')}>Accept existing sequence</button></div>
        </article>)}
        {!loading&&visiblePending.length===0&&visibleOffline.length===0&&visibleStale.length===0&&<div className="session-review-empty"><CheckCircle2 size={24}/><strong>No matching attendance exceptions</strong><span>Try another employee search or review filter.</span></div>}
        {loading&&<div className="session-review-empty"><LoadingSpinner size={20} label="Loading attendance review records…"/></div>}
      </div>
    </div>
    <p className="attendance-disclaimer">Every decision requires an administrator reason and is recorded in the company audit trail. Physical scan timestamps remain preserved.</p>

    {offlineDialog&&<Modal
      title={offlineDialog.action==='close_previous_and_start_new'?'Enter missing OUT time':'Use scan as OUT'}
      subtitle={offlineDialog.row.full_name+' · '+offlineDialog.row.employee_code}
      onClose={()=>!saving&&setOfflineDialog(null)}
    >
      <form className="dialog-form" onSubmit={submitOfflineReview}>
        {offlineError&&<div className="notice error-notice"><AlertCircle size={16}/><span>{offlineError}</span></div>}
        <div className="dialog-info"><span>Original Android scan</span><strong>{offlineDialog.row.event_type} · {formatAtendeaseDateTime(offlineDialog.row.captured_at)}</strong></div>
        {offlineDialog.action==='close_previous_and_start_new'
          ? <label>Actual missing OUT date and time<input type="datetime-local" required value={offlinePreviousOutAt} onChange={e=>setOfflinePreviousOutAt(e.target.value)}/><small>The captured Android scan will automatically become the next day's IN at its original timestamp.</small></label>
          : <div className="notice warning-notice"><Clock3 size={16}/><span>The captured Android scan time itself will be recorded as the previous session's OUT. No new IN will be created.</span></div>}
        <label>Approval reason<textarea rows={3} minLength={5} required value={offlineReason} onChange={e=>setOfflineReason(e.target.value)} placeholder="Record the employee's explanation and your approval reason."/></label>
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>setOfflineDialog(null)} disabled={saving}>Cancel</button><button className="primary-btn" disabled={saving}>{saving?'Saving approval…':'Approve and apply'}</button></div>
      </form>
    </Modal>}

    {pendingDialog&&<Modal
      title={pendingDialog.action==='close_previous_and_start_new'?'Enter missing OUT time':'Use scan as OUT'}
      subtitle={`${pendingDialog.row.full_name} · ${pendingDialog.row.employee_code}`}
      onClose={()=>!saving&&setPendingDialog(null)}
    >
      <form className="dialog-form" onSubmit={submitPending}>
        <div className="dialog-info"><span>Original IN</span><strong>{formatAtendeaseDateTime(pendingDialog.row.session_started_at)}</strong></div>
        <div className="dialog-info"><span>New scan captured (locked by server)</span><strong>{formatAtendeaseDateTime(pendingDialog.row.captured_at)}</strong></div>
        {pendingDialog.action==='close_previous_and_start_new'
          ? <label>Actual missing OUT date and time<input type="datetime-local" required value={previousOutAt} onChange={e=>setPreviousOutAt(e.target.value)}/><small>The captured scan will automatically become the next day's IN at its original timestamp.</small></label>
          : <div className="notice warning-notice"><Clock3 size={16}/><span>The captured scan time itself will be recorded as the previous session's OUT. No new IN will be created.</span></div>}
        <label>Approval reason<textarea rows={3} minLength={5} required value={pendingReason} onChange={e=>setPendingReason(e.target.value)} placeholder="Record the employee's explanation and your approval reason."/></label>
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>setPendingDialog(null)} disabled={saving}>Cancel</button><button className="primary-btn" disabled={saving}>{saving?'Saving approval…':'Approve and apply'}</button></div>
      </form>
    </Modal>}

    {staleDialog&&<Modal
      title={staleDialog.action==='record_out'?'Enter missing OUT and recalculate':'Accept existing attendance sequence'}
      subtitle={`${staleDialog.row.full_name} · ${staleDialog.row.employee_code}`}
      onClose={()=>!saving&&setStaleDialog(null)}
    >
      <form className="dialog-form" onSubmit={submitStale}>
        <div className="dialog-info"><span>Original IN</span><strong>{formatAtendeaseDateTime(staleDialog.row.started_at)}</strong></div>
        {staleDialog.action==='record_out'
          ? <label>Actual missing OUT date and time<input type="datetime-local" required value={staleOutAt} onChange={e=>setStaleOutAt(e.target.value)}/><small>All subsequent punches will be reclassified in chronological IN/OUT order and affected attendance dates recalculated.</small></label>
          : <div className="notice warning-notice"><Clock3 size={16}/><span>The existing captured OUT and all subsequent punch records and calculations will remain unchanged. This confirms the current sequence as correct.</span></div>}
        <label>Reason<textarea rows={3} required minLength={5} value={staleReason} onChange={e=>setStaleReason(e.target.value)} placeholder="Required audit reason"/></label>
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>setStaleDialog(null)} disabled={saving}>Cancel</button><button className="primary-btn" disabled={saving}>{saving?'Saving…':staleDialog.action==='record_out'?'Correct sequence and recalculate':'Confirm existing sequence'}</button></div>
      </form>
    </Modal>}
  </section>
}

function decodeVapidPublicKey(value: string): Uint8Array {
  const padding = '='.repeat((4 - value.length % 4) % 4)
  const base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  return Uint8Array.from(raw, char => char.charCodeAt(0))
}

function NotificationHistoryPage({onNavigate}:{onNavigate:(page:Page)=>void}) {
  const [items,setItems] = useState<import('./api').NotificationHistoryItem[]>([])
  const [unreadCount,setUnreadCount] = useState(0)
  const [loading,setLoading] = useState(true)
  const [busyId,setBusyId] = useState<number|null>(null)
  const [markingAll,setMarkingAll] = useState(false)
  const [error,setError] = useState('')

  async function loadHistory() {
    setError('')
    try {
      const result = await notificationsApi.history()
      setItems(result.notifications)
      setUnreadCount(result.unread_count)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load notification history.')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => { void loadHistory() }, [])
  useEffect(() => {
    const handleRefresh = (event: Event) => {
      const detail = (event as CustomEvent<{tasks:Promise<unknown>[]}>).detail
      const task = loadHistory()
      detail?.tasks?.push(task)
    }
    window.addEventListener('attendease:refresh-page', handleRefresh)
    return () => window.removeEventListener('attendease:refresh-page', handleRefresh)
  }, [])

  function destinationFor(eventType:string):Page {
    if (eventType === 'employee_created' || eventType === 'employee_updated') return 'Employees'
    if (eventType === 'attendance_issue') return 'Attendance'
    if (eventType === 'session_review') return 'Session review'
    if (eventType === 'account_security') return 'Settings'
    return 'Overview'
  }

  async function openNotification(item:import('./api').NotificationHistoryItem) {
    if (item.read_at === null) {
      setBusyId(item.id)
      try {
        await notificationsApi.markRead(item.id)
        setItems(current => current.map(entry => entry.id === item.id
          ? {...entry, read_at: new Date().toISOString()} : entry))
        setUnreadCount(count => Math.max(0,count-1))
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not mark notification as read.')
        setBusyId(null)
        return
      }
      setBusyId(null)
    }
    onNavigate(destinationFor(item.event_type))
  }

  async function markAllRead() {
    if (unreadCount === 0 || markingAll) return
    setMarkingAll(true)
    setError('')
    try {
      await notificationsApi.markAllRead()
      const now = new Date().toISOString()
      setItems(current => current.map(item => item.read_at === null ? {...item,read_at:now} : item))
      setUnreadCount(0)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not mark all notifications as read.')
    } finally {
      setMarkingAll(false)
    }
  }

  return <section className="notification-history-page">
    <div className="notification-history-heading">
      <div>
        <span className="eyebrow">COMPANY ACTIVITY</span>
        <h2>Notifications</h2>
        <p>Review important updates and activity across your company workspace.</p>
      </div>
      <div className="notification-history-actions">
        <NotificationSettingsCard />
        <span className="notification-unread-count">{unreadCount} unread</span>
        <button className="secondary-btn" type="button" onClick={markAllRead} disabled={unreadCount===0||markingAll}>
          <CheckCircle2 size={15}/>{markingAll?'Marking…':'Mark all as read'}
        </button>
      </div>
    </div>
    {error && <div className="settings-alert settings-alert-error" role="alert"><AlertCircle size={15}/>{error}</div>}
    {loading ? <div className="panel notification-history-empty"><LoadingState label="Loading notification history…"/></div>
      : items.length === 0 ? <div className="panel notification-history-empty"><Bell size={28}/><strong>No notifications yet</strong><span>New company updates will appear here.</span></div>
      : <div className="notification-history-list">
        {items.map(item => <article key={item.id} className={`notification-history-item ${item.read_at===null?'unread':'read'}`}>
          <div className="notification-history-icon"><Bell size={17}/></div>
          <div className="notification-history-content">
            <div className="notification-history-title-row">
              <h3>{item.title}</h3>
              <span className={item.read_at===null?'notification-state-new':'notification-state-read'}>{item.read_at===null?'Unread':'Read'}</span>
            </div>
            <p>{item.body}</p>
            <time dateTime={item.created_at}>{formatAtendeaseDateTime(item.created_at)}</time>
          </div>
          <button type="button" className="notification-open-btn" onClick={()=>void openNotification(item)} disabled={busyId===item.id}>
            {busyId===item.id?'Opening…':'Open'} <ArrowLeft size={14} className="notification-open-arrow"/>
          </button>
        </article>)}
      </div>}
  </section>
}

function NotificationSettingsCard() {
  const [config,setConfig] = useState<NotificationConfig|null>(null)
  const [expanded,setExpanded] = useState(false)
  const [busy,setBusy] = useState(false)
  const [error,setError] = useState('')
  const [notice,setNotice] = useState('')

  async function loadConfig() {
    try {
      setConfig(await notificationsApi.config())
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load notification settings.')
    }
  }

  useEffect(() => { void loadConfig() }, [])

  async function enableNotifications() {
    setBusy(true); setError(''); setNotice('')
    try {
      if (!('Notification' in window) || !('serviceWorker' in navigator) || !('PushManager' in window)) {
        throw new Error('Push notifications are not supported by this browser. Try an updated Chrome or Edge browser, or install AtendEase as a PWA on Android.')
      }
      if (!config?.available || !config.public_key) {
        throw new Error('Push notifications are not configured on the AtendEase server yet.')
      }
      const permission = await Notification.requestPermission()
      if (permission !== 'granted') throw new Error(permission === 'denied'
        ? 'Notifications are blocked in browser settings. Allow them for this site and try again.'
        : 'Notification permission was not granted.')
      const registration = await navigator.serviceWorker.ready
      let subscription = await registration.pushManager.getSubscription()
      if (!subscription) {
        subscription = await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: decodeVapidPublicKey(config.public_key) as BufferSource,
        })
      }
      await notificationsApi.subscribe(subscription.toJSON())
      setNotice('Push notifications are enabled for this account and this device.')
      await loadConfig()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not enable notifications.')
    } finally { setBusy(false) }
  }

  async function disableNotifications() {
    setBusy(true); setError(''); setNotice('')
    try {
      const registration = await navigator.serviceWorker.ready
      const subscription = await registration.pushManager.getSubscription()
      if (subscription) {
        await notificationsApi.unsubscribe(subscription.toJSON())
        await subscription.unsubscribe()
      }
      setNotice('Push notifications have been disabled on this device.')
      await loadConfig()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not disable notifications.')
    } finally { setBusy(false) }
  }

  return <>
    <button type="button" className="notification-preference-trigger" onClick={()=>setExpanded(true)} disabled={!config} title={config?.enabled?'Notifications enabled — manage preferences':'Notifications disabled — manage preferences'} aria-label={config?.enabled?'Manage notifications (enabled)':'Manage notifications (disabled)'}>
      {config?.enabled ? <Bell size={19}/> : <BellOff size={19}/>}
    </button>
    {expanded && <Modal title="Notification preferences" subtitle="Control push notifications for this browser or installed Android PWA." onClose={()=>setExpanded(false)}>
    <section className="settings-config-card">
    <div className="settings-card-heading">
      <span className="settings-card-heading-icon"><Bell size={17}/></span>
      <div><h3>Browser & mobile push notifications</h3><p>Receive important company account updates on this browser or installed Android PWA.</p></div>
    </div>
    <div className="settings-info-note"><ShieldCheck size={15}/><span>Notifications are linked to your signed-in company account and this device. Each administrator must enable notifications on their own device.</span></div>
    {error && <div className="settings-alert settings-alert-error" role="alert"><AlertCircle size={15}/>{error}</div>}
    {notice && <div className="settings-alert settings-alert-success" role="status"><CheckCircle2 size={15}/>{notice}</div>}
    <div className="settings-notification-status">
      <div><strong>{config?.enabled ? 'Notifications enabled' : 'Notifications disabled'}</strong><small>{config ? `${config.active_devices} active device subscription(s) for this account` : 'Checking notification support…'}</small></div>
      {config?.enabled ? <span className="status-ok">Enabled</span> : <span className="status-wait">Not enabled</span>}
    </div>
    <div className="form-actions">
      <button type="button" className="primary-btn" onClick={enableNotifications} disabled={busy||!config}>
        <Bell size={15}/>{busy?'Please wait…':'Enable notifications'}
      </button>
      <button type="button" className="secondary-btn" onClick={disableNotifications} disabled={busy||!config?.enabled}>
        <BellOff size={15}/>Disable on this device
      </button>
    </div>
    {!config?.available && config && <p className="privacy-note">Server push delivery is not configured. The platform administrator must set the VAPID public/private keys before subscriptions can be enabled.</p>}
    </section>
    </Modal>}
  </>
}

function AdminSettingsPage({ onStartTour }: { onStartTour: () => void }) {
  type SettingsSection = 'overview' | 'attendance' | 'calendar' | 'accounts' | 'terminals' | 'activity' | 'help'
  const today = new Date()
  const [section, setSection] = useState<SettingsSection>('overview')
  const [month, setMonth] = useState(String(today.getFullYear()) + '-' + String(today.getMonth() + 1).padStart(2, '0'))
  const [days, setDays] = useState<CalendarEntry[]>([])
  const [audit, setAudit] = useState<AuditEntry[]>([])
  const [companyProfile, setCompanyProfile] = useState<CompanyProfile | null>(null)
  const [savingCompanyProfile, setSavingCompanyProfile] = useState(false)
  const [day, setDay] = useState('')
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState('holiday')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [loading, setLoading] = useState(false)
  const [rules, setRules] = useState<AttendanceSettings | null>(null)
  const [savedRules, setSavedRules] = useState<AttendanceSettings | null>(null)
  const [ruleNotice, setRuleNotice] = useState('')
  const [newCompany, setNewCompany] = useState(sessionStorage.getItem('attendease_company_name') || 'Current company')
  const [newUsername, setNewUsername] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [newRole, setNewRole] = useState<'admin' | 'terminal'>('terminal')
  const [accountNotice, setAccountNotice] = useState('')
  const [removeCalendarEntry, setRemoveCalendarEntry] = useState<CalendarEntry | null>(null)
  const [savingRules, setSavingRules] = useState(false)
  const [savingCalendar, setSavingCalendar] = useState(false)
  const [creatingAccount, setCreatingAccount] = useState(false)
  const [removingCalendar, setRemovingCalendar] = useState(false)
  const [terminalSessions, setTerminalSessions] = useState<import('./api').TerminalSessionRow[]>([])
  const [terminalSessionsLoading, setTerminalSessionsLoading] = useState(false)
  const [renewingTerminalId, setRenewingTerminalId] = useState('')
  const [renewingAllTerminals, setRenewingAllTerminals] = useState(false)
  const [androidDevices, setAndroidDevices] = useState<import('./api').AndroidTerminalDevice[]>([])
  const [androidDevicesLoading, setAndroidDevicesLoading] = useState(false)
  const [updatingAndroidDeviceId, setUpdatingAndroidDeviceId] = useState<number | null>(null)
  const [year, monthNum] = month.split('-').map(Number)

  const companyName = sessionStorage.getItem('attendease_company_name') || 'Company workspace'
  const adminUsername = sessionStorage.getItem('attendease_admin_username') || 'Signed-in administrator'
  const hasUnsavedChanges = Boolean(
    rules && savedRules && JSON.stringify(rules) !== JSON.stringify(savedRules)
  )

  const settingsSections = [
    { id: 'overview' as SettingsSection, label: 'Company', description: 'Workspace overview', icon: Building2 },
    { id: 'attendance' as SettingsSection, label: 'Shifts & attendance', description: 'Working hours and rules', icon: Clock3 },
    { id: 'calendar' as SettingsSection, label: 'Working calendar', description: 'Holidays and closed days', icon: CalendarDays },
    { id: 'accounts' as SettingsSection, label: 'Accounts', description: 'Admin and terminal access', icon: Users },
    { id: 'terminals' as SettingsSection, label: 'Terminal sessions', description: 'Renew attendance terminal access', icon: ScanFace },
    { id: 'activity' as SettingsSection, label: 'Activity history', description: 'Administrator audit log', icon: History },
    { id: 'help' as SettingsSection, label: 'Help & Tour', description: 'Learn and explore AtendEase', icon: CircleHelp },
  ]

  async function changeSection(next: SettingsSection) {
    if (next === section) return
    if (hasUnsavedChanges) {
      if (!(await appConfirm('You have unsaved attendance changes. Discard them and continue?'))) return
      if (savedRules) {
        setRules({ ...savedRules })
        setRuleNotice('Unsaved attendance changes were discarded.')
      }
    }
    setSection(next)
  }

  async function load() {
    setLoading(true)
    setError('')
    try {
      const [calendarEntries, auditEntries, attendanceRules, profile] = await Promise.all([
        adminApi.calendar(year, monthNum),
        adminApi.audit(),
        settingsApi.get(),
        adminApi.companyProfile(),
      ])
      setDays(calendarEntries)
      setAudit(auditEntries)
      setCompanyProfile(profile)
      if (!hasUnsavedChanges || !rules) {
        setRules(attendanceRules)
        setSavedRules(attendanceRules)
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load company settings')
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [month])
  useEffect(()=>{
    const handleRefresh=(event:Event)=>{
      const detail=(event as CustomEvent<{tasks:Promise<unknown>[]}>).detail
      const task=Promise.all([load(), ...(section==='terminals'?[loadTerminalSessions(),loadAndroidDevices()]:[])])
      detail?.tasks?.push(task)
    }
    window.addEventListener('attendease:refresh-page',handleRefresh)
    return ()=>window.removeEventListener('attendease:refresh-page',handleRefresh)
  },[month,section])
  useEffect(()=>{if(section==='terminals'){void loadTerminalSessions();void loadAndroidDevices()}},[section])

  useEffect(() => {
    if (!hasUnsavedChanges) return
    const warnBeforeLeaving = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = ''
    }
    window.addEventListener('beforeunload', warnBeforeLeaving)
    return () => window.removeEventListener('beforeunload', warnBeforeLeaving)
  }, [hasUnsavedChanges])

  async function saveCompanyProfile(e: FormEvent) {
    e.preventDefault()
    if (!companyProfile) return
    setSavingCompanyProfile(true)
    setError('')
    setNotice('')
    try {
      const saved = await adminApi.updateCompanyProfile({
        name: companyProfile.name,
        contact_number: companyProfile.contact_number,
        address: companyProfile.address,
        gstin: companyProfile.gstin,
      })
      setCompanyProfile(saved)
      sessionStorage.setItem('attendease_company_name', saved.name)
      setNewCompany(saved.name)
      setNotice('Company profile updated successfully.')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not update company profile')
    } finally {
      setSavingCompanyProfile(false)
    }
  }

  async function addDay(e: FormEvent) {
    e.preventDefault()
    setError('')
    setNotice('')
    setSavingCalendar(true)
    try {
      await adminApi.addCalendar({ calendar_date: day, title, day_type: kind })
      setDay('')
      setTitle('')
      setNotice('Calendar entry added successfully.')
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save calendar entry')
    } finally {
      setSavingCalendar(false)
    }
  }

  function removeDay(id: number) {
    const entry = days.find(x => x.id === id)
    if (entry) setRemoveCalendarEntry(entry)
  }

  async function confirmRemoveDay() {
    if (!removeCalendarEntry) return
    setError('')
    setRemovingCalendar(true)
    try {
      await adminApi.deleteCalendar(removeCalendarEntry.id)
      setRemoveCalendarEntry(null)
      setNotice('Calendar entry removed.')
      await load()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not remove calendar entry')
    } finally {
      setRemovingCalendar(false)
    }
  }

  async function saveRules(e: FormEvent) {
    e.preventDefault()
    if (!rules || !hasUnsavedChanges) return
    setError('')
    setRuleNotice('')
    setSavingRules(true)
    try {
      const saved = await settingsApi.save(rules)
      setRules(saved)
      setSavedRules(saved)
      setRuleNotice('Attendance settings saved successfully.')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save attendance settings')
    } finally {
      setSavingRules(false)
    }
  }

  function cancelRuleChanges() {
    if (!savedRules) return
    setRules({ ...savedRules })
    setRuleNotice('Unsaved changes were discarded.')
    setError('')
  }

  async function loadTerminalSessions(){
    setTerminalSessionsLoading(true)
    try{
      const result=await adminApi.terminalSessions()
      setTerminalSessions(result.sessions)
    }catch(e){setError(e instanceof Error?e.message:'Could not load terminal sessions')}
    finally{setTerminalSessionsLoading(false)}
  }

  async function loadAndroidDevices(){
    setAndroidDevicesLoading(true)
    try{setAndroidDevices(await adminApi.androidTerminalDevices())}
    catch(e){setError(e instanceof Error?e.message:'Could not load registered Android devices')}
    finally{setAndroidDevicesLoading(false)}
  }

  async function resetAndroidDeviceBinding(deviceId:number, username:string){
    if (!(await appConfirm('Reset the Android device binding for '+username+'? The next successful Android login can register a device again.'))) return
    setUpdatingAndroidDeviceId(deviceId);setError('');setNotice('')
    try{const result=await adminApi.resetAndroidTerminalBinding(deviceId);setNotice(result.message);await loadAndroidDevices()}
    catch(e){setError(e instanceof Error?e.message:'Could not reset Android device binding')}
    finally{setUpdatingAndroidDeviceId(null)}
  }

  async function revokeAndroidDevice(deviceId:number, username:string){
    if (!(await appConfirm('Revoke this Android device for '+username+'? Its device-bound access will be disabled.'))) return
    setUpdatingAndroidDeviceId(deviceId);setError('');setNotice('')
    try{const result=await adminApi.revokeAndroidTerminalDevice(deviceId);setNotice(result.message);await loadAndroidDevices()}
    catch(e){setError(e instanceof Error?e.message:'Could not revoke Android device')}
    finally{setUpdatingAndroidDeviceId(null)}
  }

  async function renewTerminalSession(sessionId:string){
    setRenewingTerminalId(sessionId);setError('');setNotice('')
    try{
      const result=await adminApi.renewTerminalSession(sessionId)
      setNotice(result.message)
      await loadTerminalSessions()
    }catch(e){setError(e instanceof Error?e.message:'Could not renew terminal session')}
    finally{setRenewingTerminalId('')}
  }

  async function renewAllTerminalSessions(){
    if (!(await appConfirm('Renew every non-revoked terminal session in this company for another 30 days?'))) return
    setRenewingAllTerminals(true);setError('');setNotice('')
    try{
      const result=await adminApi.renewAllTerminalSessions()
      setNotice(result.message)
      await loadTerminalSessions()
    }catch(e){setError(e instanceof Error?e.message:'Could not renew terminal sessions')}
    finally{setRenewingAllTerminals(false)}
  }

  async function revokeTerminalSession(sessionId:string){
    if (!(await appConfirm('Revoke this terminal session immediately? The device will need to sign in again.'))) return
    setRenewingTerminalId(sessionId);setError('');setNotice('')
    try{const result=await adminApi.revokeTerminalSession(sessionId);setNotice(result.message);await loadTerminalSessions()}
    catch(e){setError(e instanceof Error?e.message:'Could not revoke terminal session')}
    finally{setRenewingTerminalId('')}
  }

  async function createAccount(e: FormEvent) {
    e.preventDefault()
    setAccountNotice('')
    setError('')
    setCreatingAccount(true)
    try {
      await authApi.register({
        company_name: newCompany,
        username: newUsername,
        role: newRole,
        password: newPassword,
      })
      setAccountNotice('Account created successfully.')
      setNewUsername('')
      setNewPassword('')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not create account')
    } finally {
      setCreatingAccount(false)
    }
  }

  function calendarTypeLabel(value: string) {
    if (value === 'weekly_off') return 'Weekly off'
    if (value === 'company_closed') return 'Company closed'
    return 'Holiday'
  }

  const daysInMonth = year && monthNum ? new Date(year, monthNum, 0).getDate() : 0
  const firstWeekday = year && monthNum ? new Date(year, monthNum - 1, 1).getDay() : 0
  const calendarSlots = Array.from({ length: firstWeekday + daysInMonth }, (_, index) => index - firstWeekday + 1)
  const calendarByDate = new Map<string, CalendarEntry>()
  days.forEach(entry => calendarByDate.set(entry.calendar_date, entry))
  const monthTitle = year && monthNum
    ? new Date(year, monthNum - 1, 1).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
    : month
  const calendarEntries = [...days].sort((a, b) => a.calendar_date.localeCompare(b.calendar_date))

  return <section className="page-stack settings-page">
    <header className="page-heading settings-page-heading">
      <div>
        <div className="eyebrow">ADMINISTRATION</div>
        <h1>Settings</h1>
        <p>Manage your company workspace, attendance rules, calendar and administrator access.</p>
      </div>
      <div className="settings-workspace-chip">
        <span className="settings-workspace-icon"><Building2 size={17} /></span>
        <span><strong>{companyName}</strong><small>Company workspace</small></span>
      </div>
    </header>

    {error && <div className="settings-alert settings-alert-error" role="alert"><AlertCircle size={16} /><span>{error}</span></div>}
    {notice && <div className="settings-alert settings-alert-success" role="status"><CheckCircle2 size={16} /><span>{notice}</span><button type="button" className="icon-btn" onClick={() => setNotice('')} title="Dismiss message" aria-label="Dismiss message"><X size={16}/></button></div>}

    <div className="settings-layout">
      <nav className="settings-navigation" role="tablist" aria-label="Settings categories">
        <div className="settings-navigation-heading">SETTINGS MENU</div>
        {settingsSections.map(item => {
          const Icon = item.icon
          return <button
            type="button"
            key={item.id}
            role="tab"
            aria-selected={section === item.id}
            className={'settings-nav-item' + (section === item.id ? ' active' : '')}
            onClick={() => changeSection(item.id)}
          >
            <span className="settings-nav-icon"><Icon size={17} /></span>
            <span className="settings-nav-copy"><strong>{item.label}</strong><small>{item.description}</small></span>
            {section === item.id && <span className="settings-nav-indicator" />}
          </button>
        })}
        <div className="settings-navigation-foot">
          <ShieldCheck size={15} />
          <span>Changes are scoped to this company workspace.</span>
        </div>
      </nav>

      <div className="settings-content">
        {section === 'overview' && <>
          <div className="settings-section-heading">
            <div><span className="settings-kicker">WORKSPACE</span><h2>Company settings</h2><p>Review your workspace details and jump directly to the settings you use most.</p></div>
            <span className="settings-live-indicator"><i /> Workspace active</span>
          </div>
          <div className="settings-overview-grid">
            <article className="settings-overview-card settings-company-card">
              <span className="settings-overview-icon"><Building2 size={18} /></span>
              <div className="settings-overview-label">Company workspace</div>
              <strong>{companyName}</strong>
              <p>Your attendance records, calendar and user accounts are managed within this workspace.</p>
              <div className="settings-overview-meta"><span>Signed in as</span><b>{adminUsername}</b></div>
            </article>
            <article className="settings-overview-card">
              <span className="settings-overview-icon settings-blue"><Clock3 size={18} /></span>
              <div className="settings-overview-label">Standard shift</div>
              <strong>{rules ? rules.standard_required_hours + ' hours' : '—'}</strong>
              <p>Required hours for the standard attendance shift.</p>
              <button type="button" className="settings-card-link" onClick={() => changeSection('attendance')}>Manage attendance rules <ArrowRightLeft size={14} /></button>
            </article>
            <article className="settings-overview-card">
              <span className="settings-overview-icon settings-violet"><CalendarDays size={18} /></span>
              <div className="settings-overview-label">Calendar entries</div>
              <strong>{days.length}</strong>
              <p>Special dates configured for {monthTitle}.</p>
              <button type="button" className="settings-card-link" onClick={() => changeSection('calendar')}>Open working calendar <ArrowRightLeft size={14} /></button>
            </article>
          </div>
          <section className="settings-card settings-config-card company-profile-card">
            <div className="settings-card-heading">
              <span className="settings-card-heading-icon"><Building2 size={17} /></span>
              <div><h3>Company profile</h3><p>Maintain the contact and registration details for this company.</p></div>
            </div>
            {!companyProfile ? <div className="settings-loading">Loading company profile…</div> : <form className="settings-config-form" onSubmit={saveCompanyProfile}>
              <div className="settings-fields-grid">
                <label className="settings-field">Company name
                  <input required minLength={2} maxLength={160} value={companyProfile.name} onChange={e=>setCompanyProfile({...companyProfile,name:e.target.value})} />
                  <small>The name displayed across your company workspace.</small>
                </label>
                <label className="settings-field">Company username
                  <input value={companyProfile.username} readOnly />
                  <small>Your current company account username. This cannot be edited here.</small>
                </label>
                <label className="settings-field">Registered company email
                  <input value={companyProfile.email || '—'} readOnly />
                  <small>The email used when the company profile was registered.</small>
                </label>
                <label className="settings-field">Contact number
                  <input type="tel" maxLength={30} value={companyProfile.contact_number || ''} onChange={e=>setCompanyProfile({...companyProfile,contact_number:e.target.value})} placeholder="Enter contact number" />
                </label>
                <label className="settings-field">GSTIN <span className="field-optional">(Optional)</span>
                  <input maxLength={15} value={companyProfile.gstin || ''} onChange={e=>setCompanyProfile({...companyProfile,gstin:e.target.value.toUpperCase()})} placeholder="15-character GSTIN" />
                  <small>Enter 15 letters and numbers.</small>
                </label>
                <label className="settings-field">Profile creation date
                  <input value={companyProfile.created_at ? formatAtendeaseDate(companyProfile.created_at) : '—'} readOnly />
                </label>
              </div>
              <label className="settings-field company-profile-address">Company address
                <textarea rows={3} maxLength={500} value={companyProfile.address || ''} onChange={e=>setCompanyProfile({...companyProfile,address:e.target.value})} placeholder="Enter registered company address" />
              </label>
              <div className="form-actions">
                <button type="submit" className="primary-btn" disabled={savingCompanyProfile}>{savingCompanyProfile?'Saving…':'Save company profile'}</button>
              </div>
            </form>}
          </section>
          <div className="settings-overview-bottom">
            <div className="settings-card settings-overview-guidance">
              <div className="settings-card-heading"><span className="settings-card-heading-icon"><ShieldCheck size={17} /></span><div><h3>Configuration guidance</h3><p>Keep your attendance setup aligned with company policy.</p></div></div>
              <div className="settings-guidance-row"><CheckCircle2 size={15} /><span>Review shift and overtime rules before the next attendance cycle.</span></div>
              <div className="settings-guidance-row"><CheckCircle2 size={15} /><span>Mark actual holidays and weekly offs in the working calendar.</span></div>
              <div className="settings-guidance-row"><CheckCircle2 size={15} /><span>Give Terminal access only to devices used for employee punching.</span></div>
            </div>
            <div className="settings-card settings-overview-shortcuts">
              <div className="settings-card-heading"><span className="settings-card-heading-icon"><Settings size={17} /></span><div><h3>Quick access</h3><p>Go straight to a settings category.</p></div></div>
              <button type="button" onClick={() => changeSection('attendance')}>Shift & attendance rules <ArrowRightLeft size={14} /></button>
              <button type="button" onClick={() => changeSection('calendar')}>Working calendar <ArrowRightLeft size={14} /></button>
              <button type="button" onClick={() => changeSection('accounts')}>Manage user accounts <ArrowRightLeft size={14} /></button>
            </div>
          </div>
        </>}

        {section === 'help' && <>
          <div className="settings-section-heading">
            <div><span className="settings-kicker">SUPPORT & GUIDANCE</span><h2>Help & Tour</h2><p>Learn how to use your AtendEase workspace and revisit the guided introduction whenever you need it.</p></div>
          </div>
          <section className="settings-card settings-help-card">
            <div className="settings-help-hero">
              <span className="settings-help-icon"><CircleHelp size={23}/></span>
              <div><span className="settings-kicker">ATENDEASE QUICK GUIDE</span><h3>Get comfortable with your workspace</h3><p>Take a short guided tour of the dashboard, employee management, attendance, reports and company settings.</p></div>
            </div>
            <div className="settings-help-actions">
              <button type="button" className="primary-btn" onClick={onStartTour}><CircleHelp size={15}/> Start guided tour</button>
            </div>
          </section>
        </>}

        {section === 'attendance' && <>
          <div className="settings-section-heading">
            <div><span className="settings-kicker">ATTENDANCE CONFIGURATION</span><h2>Shifts & attendance</h2><p>Configure working-hour targets, overtime thresholds and face-terminal behaviour.</p></div>
            {hasUnsavedChanges && <span className="settings-unsaved-badge"><i /> Unsaved changes</span>}
          </div>
          {loading && !rules ? <div className="settings-loading"><span className="settings-spinner" /> Loading attendance settings…</div> : rules && <>
            <form className="settings-config-form" onSubmit={saveRules}>
              <div className="settings-config-grid">
                <section className="settings-card settings-config-card">
                  <div className="settings-card-heading"><span className="settings-card-heading-icon"><Clock3 size={17} /></span><div><h3>Shift requirements</h3><p>Standard and night-shift duration targets.</p></div></div>
                  <div className="settings-fields-grid">
                    <label className="settings-field">Standard shift hours<input type="number" min="1" max="24" value={rules.standard_required_hours} onChange={e => setRules({ ...rules, standard_required_hours: Number(e.target.value) })} /><small>Required working hours for a standard shift.</small></label>
                    <label className="settings-field">Night shift hours<input type="number" min="1" max="24" value={rules.night_required_hours} onChange={e => setRules({ ...rules, night_required_hours: Number(e.target.value) })} /><small>Required working hours when night-shift rules qualify.</small></label>
                    <label className="settings-field">Night window starts<input type="time" value={rules.night_window_start} onChange={e => setRules({ ...rules, night_window_start: e.target.value })} /><small>Beginning of the existing night qualification window.</small></label>
                    <label className="settings-field">Night window ends<input type="time" value={rules.night_window_end} onChange={e => setRules({ ...rules, night_window_end: e.target.value })} /><small>End of the existing night qualification window.</small></label>
                  </div>
                  <label className="settings-toggle-row">
                    <span className="settings-toggle-copy"><strong>Enable night-window qualification</strong><small>Apply the night shift target when the existing window rule is met.</small></span>
                    <span className="settings-toggle"><input type="checkbox" checked={rules.night_window_enabled} onChange={e => setRules({ ...rules, night_window_enabled: e.target.checked })} /><span className="settings-toggle-track" /></span>
                  </label>
                </section>

                <section className="settings-card settings-config-card">
                  <div className="settings-card-heading"><span className="settings-card-heading-icon"><CalendarDays size={17} /></span><div><h3>Attendance day boundary</h3><p>Choose when a new attendance date begins.</p></div></div>
                  <div className="settings-single-field">
                    <label className="settings-field">Attendance day starts at<input type="time" value={rules.attendance_day_start} onChange={e => setRules({ ...rules, attendance_day_start: e.target.value })} /><small>Punches before this time are assigned to the previous attendance date.</small></label>
                  </div>
                  <div className="settings-info-note"><ShieldCheck size={15} /><span>This boundary is used by the existing attendance grouping and reporting rules.</span></div>
                </section>

                <section className="settings-card settings-config-card">
                  <div className="settings-card-heading"><span className="settings-card-heading-icon"><Activity size={17} /></span><div><h3>Overtime rules</h3><p>Set the thresholds used by the current overtime calculation.</p></div></div>
                  <div className="settings-fields-grid">
                    <label className="settings-field">Minimum extra minutes for OT<input type="number" min="0" max="600" value={rules.ot_minimum_minutes} onChange={e => setRules({ ...rules, ot_minimum_minutes: Number(e.target.value) })} /><small>Extra time below this threshold does not add overtime.</small></label>
                    <label className="settings-field">Half-hour OT threshold (minutes)<input type="number" min="0" max="59" value={rules.ot_half_hour_threshold} onChange={e => setRules({ ...rules, ot_half_hour_threshold: Number(e.target.value) })} /><small>Remaining minutes needed to add the existing half-hour increment.</small></label>
                  </div>
                  <div className="settings-info-note"><ShieldCheck size={15} /><span>Only the configuration values are edited here. The overtime formula is unchanged.</span></div>
                </section>

                <section className="settings-card settings-config-card">
                  <div className="settings-card-heading"><span className="settings-card-heading-icon"><ScanFace size={17} /></span><div><h3>Session & terminal behaviour</h3><p>Manage session review and recognition timing thresholds.</p></div></div>
                  <div className="settings-fields-grid">
                    <label className="settings-field">Open session review threshold (hours)<input type="number" min="1" max="72" value={rules.max_open_session_hours} onChange={e => setRules({ ...rules, max_open_session_hours: Number(e.target.value) })} /><small>Older open sessions are flagged for Admin review.</small></label>
                    <label className="settings-field">Minimum gap between punches (minutes)<input type="number" min="0" max="60" value={rules.punch_cooldown_minutes} onChange={e => setRules({ ...rules, punch_cooldown_minutes: Number(e.target.value) })} /><small>Cooldown applied to each employee after a successful punch.</small></label>
                    <label className="settings-field">Face stability confirmation (seconds)<input type="number" min="1" max="10" value={rules.face_stability_seconds} onChange={e => setRules({ ...rules, face_stability_seconds: Number(e.target.value) })} /><small>How long a face must remain stable before confirmation.</small></label>
                    <label className="settings-field">Consistent recognition frames<input type="number" min="2" max="10" value={rules.recognition_consistent_frames} onChange={e => setRules({ ...rules, recognition_consistent_frames: Number(e.target.value) })} /><small>Matching frames required before identity confirmation.</small></label>
                    <label className="settings-field">Face disappearance before re-arm (seconds)<input type="number" min="1" max="15" value={rules.face_rearm_seconds} onChange={e => setRules({ ...rules, face_rearm_seconds: Number(e.target.value) })} /><small>Wait time after the camera area becomes empty.</small></label>
                  </div>
                  <label className="settings-toggle-row">
                    <span className="settings-toggle-copy"><strong>Require manual Scan button</strong><small>Keep the preview active and start recognition only after the employee taps Scan.</small></span>
                    <span className="settings-toggle"><input type="checkbox" checked={rules.manual_scan_button_enabled} onChange={e => setRules({ ...rules, manual_scan_button_enabled: e.target.checked })} /><span className="settings-toggle-track" /></span>
                  </label>
                </section>
              </div>

              <div className="settings-savebar">
                <div className="settings-savebar-copy">
                  {hasUnsavedChanges ? <><span className="settings-save-dot" /><strong>You have unsaved changes</strong><small>Save your updates or discard them before leaving this section.</small></> : <><CheckCircle2 size={16} /><strong>All settings are up to date</strong><small>Your saved configuration is loaded from the company workspace.</small></>}
                </div>
                <div className="settings-save-actions">
                  <button type="button" className="secondary-btn" onClick={cancelRuleChanges} disabled={!hasUnsavedChanges || savingRules}>Cancel</button>
                  <button type="submit" className="primary-btn" disabled={!hasUnsavedChanges || savingRules || loading}>{savingRules ? <><span className="settings-button-spinner" /> Saving…</> : 'Save changes'}</button>
                </div>
              </div>
            </form>
            {ruleNotice && <div className="settings-alert settings-alert-success" role="status"><CheckCircle2 size={16} /><span>{ruleNotice}</span></div>}
          </>}
          <p className="settings-footnote">These controls update the existing attendance settings through the current save operation. Calculation formulas, shift qualification logic and terminal validation remain unchanged.</p>
        </>}

        {section === 'calendar' && <>
          <div className="settings-section-heading">
            <div><span className="settings-kicker">WORK SCHEDULE</span><h2>Working calendar</h2><p>Mark company holidays, weekly offs and closed dates used by attendance reporting.</p></div>
            <input className="date-input settings-month-picker" type="month" value={month} onChange={e => setMonth(e.target.value)} aria-label="Calendar month" />
          </div>
          <div className="settings-calendar-layout">
            <section className="settings-card settings-calendar-card">
              <div className="settings-card-heading settings-calendar-heading"><span className="settings-card-heading-icon"><CalendarDays size={17} /></span><div><h3>{monthTitle}</h3><p>Unmarked dates remain scheduled workdays under the current calendar rules.</p></div><span className="settings-event-count">{days.length} entries</span></div>
              <div className="settings-calendar-weekdays">{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(name => <span key={name}>{name}</span>)}</div>
              <div className="settings-calendar-grid">
                {calendarSlots.map((dateNumber, index) => {
                  if (dateNumber < 1) return <div className="settings-calendar-day settings-calendar-empty" key={'empty-' + index} />
                  const dateKey = String(year) + '-' + String(monthNum).padStart(2, '0') + '-' + String(dateNumber).padStart(2, '0')
                  const entry = calendarByDate.get(dateKey)
                  const typeClass = entry ? ' settings-calendar-' + entry.day_type : ''
                  return <div className={'settings-calendar-day' + typeClass} key={dateKey} aria-label={dateKey + (entry ? ' · ' + calendarTypeLabel(entry.day_type) : ' · Scheduled workday')}>
                    <strong>{dateNumber}</strong>
                    {entry ? <span title={entry.title}>{calendarTypeLabel(entry.day_type)}</span> : <small>Scheduled</small>}
                  </div>
                })}
              </div>
              <div className="settings-calendar-legend">
                <span><i className="legend-scheduled" /> Scheduled workday</span>
                <span><i className="legend-holiday" /> Holiday</span>
                <span><i className="legend-weekly-off" /> Weekly off</span>
                <span><i className="legend-closed" /> Company closed</span>
              </div>
            </section>
            <section className="settings-card settings-calendar-add-card">
              <div className="settings-card-heading"><span className="settings-card-heading-icon"><Plus size={17} /></span><div><h3>Add calendar entry</h3><p>Record a non-scheduled company date.</p></div></div>
              <form className="settings-calendar-form" onSubmit={addDay}>
                <label className="settings-field">Date<input type="date" value={day} onChange={e => setDay(e.target.value)} required /></label>
                <label className="settings-field">Description<input value={title} onChange={e => setTitle(e.target.value)} placeholder="e.g. Annual maintenance" maxLength={120} required /></label>
                <label className="settings-field">Day type<select value={kind} onChange={e => setKind(e.target.value)}><option value="holiday">Holiday</option><option value="weekly_off">Weekly off</option><option value="company_closed">Company closed</option></select></label>
                <button className="primary-btn" type="submit" disabled={savingCalendar || !day || !title.trim()}>{savingCalendar ? 'Adding…' : 'Add calendar date'}</button>
              </form>
              <div className="settings-info-note"><ShieldCheck size={15} /><span>Weekly offs are not inferred from weekdays. Add the dates that match your company schedule.</span></div>
            </section>
          </div>
          <section className="settings-card settings-calendar-list">
            <div className="settings-card-heading"><span className="settings-card-heading-icon"><CalendarDays size={17} /></span><div><h3>Calendar entries</h3><p>Special dates recorded for the selected month.</p></div></div>
            <div className="table-wrap"><table className="attendance-table settings-calendar-table"><thead><tr><th>Date</th><th>Description</th><th>Day type</th><th>Added by</th><th></th></tr></thead><tbody>
              {calendarEntries.map(entry => <tr key={entry.id}><td><strong>{entry.calendar_date}</strong></td><td>{entry.title}</td><td><span className={'settings-calendar-pill ' + entry.day_type}>{calendarTypeLabel(entry.day_type)}</span></td><td>{entry.created_by}</td><td><button type="button" className="icon-btn employee-action-danger" onClick={() => removeDay(entry.id)} disabled={removingCalendar} title="Remove calendar date" aria-label="Remove calendar date"><Trash2 size={16}/></button></td></tr>)}
              {!calendarEntries.length && <tr><td colSpan={5} className="empty-cell">{loading ? 'Loading calendar entries…' : 'No special dates recorded for this month.'}</td></tr>}
            </tbody></table></div>
          </section>
        </>}

        {section === 'accounts' && <>
          <div className="settings-section-heading">
            <div><span className="settings-kicker">ACCESS CONTROL</span><h2>Account management</h2><p>Create additional administrator and attendance-terminal accounts for this company.</p></div>
            <span className="settings-role-chip"><ShieldCheck size={14} /> Admin access</span>
          </div>
          <section className="settings-card settings-account-card">
            <div className="settings-card-heading"><span className="settings-card-heading-icon"><Users size={17} /></span><div><h3>Create company account</h3><p>Each account receives access according to its assigned role.</p></div></div>
            <form className="settings-account-form" onSubmit={createAccount}>
              <label className="settings-field">Company workspace<input value={newCompany} readOnly aria-label="Company workspace" /><small>This account will be created under the currently signed-in company.</small></label>
              <label className="settings-field">Username<input value={newUsername} onChange={e => setNewUsername(e.target.value)} minLength={3} maxLength={80} autoComplete="username" required /><small>Use a unique username for the new account.</small></label>
              <label className="settings-field">Account role<select value={newRole} onChange={e => setNewRole(e.target.value as 'admin' | 'terminal')}><option value="admin">Admin</option><option value="terminal">Terminal</option></select><small>Terminal accounts are restricted to the Face terminal.</small></label>
              <label className="settings-field">Temporary password<input type="password" value={newPassword} onChange={e => setNewPassword(e.target.value)} minLength={8} autoComplete="new-password" required /><small>Must contain at least 8 characters.</small></label>
              <div className="settings-account-actions"><span>Share the password securely with the new account holder.</span><button className="primary-btn" type="submit" disabled={creatingAccount || newUsername.trim().length < 3 || newPassword.length < 8}>{creatingAccount ? 'Creating account…' : 'Create account'}</button></div>
            </form>
            {accountNotice && <div className="settings-alert settings-alert-success" role="status"><CheckCircle2 size={16} /><span>{accountNotice}</span><button type="button" className="icon-btn" onClick={() => setAccountNotice('')} title="Dismiss message" aria-label="Dismiss message"><X size={16}/></button></div>}
          </section>
          <div className="settings-info-note settings-account-note"><ShieldCheck size={16} /><span>Account creation continues to use the existing registration endpoint and the current company-scoped authorization.</span></div>
        </>}

        {section === 'terminals' && <>
          <div className="settings-section-heading">
            <div><span className="settings-kicker">DEVICE ACCESS</span><h2>Terminal session management</h2><p>Renew saved terminal access centrally. Renewing a session does not change its password or delete attendance data.</p></div>
            
          </div>
          <section className="settings-card settings-activity-card">
            <div className="settings-card-heading"><span className="settings-card-heading-icon"><ShieldCheck size={17}/></span><div><h3>Registered Android devices</h3><p>Manage physical Android installations registered to company Terminal accounts. Separate from browser terminal sessions.</p></div><span className="settings-event-count">{androidDevices.length} devices</span></div>
            <div className="table-wrap"><table className="attendance-table settings-audit-table"><thead><tr><th>Terminal account</th><th>Android device</th><th>Status</th><th>Registered</th><th>Last seen</th><th>Actions</th></tr></thead><tbody>
              {androidDevices.map(device=><tr key={device.id}>
                <td><strong>{device.username}</strong><small>Device ID #{device.id}</small></td>
                <td>{device.device_name||'Android device'}</td>
                <td><span className={'dev-pill '+(device.is_active?'':'off')}>{device.is_active?'Registered':'Revoked'}</span></td>
                <td>{device.registered_at?formatAtendeaseDateTime(device.registered_at):'—'}</td>
                <td>{device.last_seen_at?formatAtendeaseDateTime(device.last_seen_at):'—'}</td>
                <td><div className="dev-actions">
                  <button type="button" className="icon-btn" disabled={updatingAndroidDeviceId===device.id} onClick={()=>void resetAndroidDeviceBinding(device.id,device.username)} title="Reset device binding" aria-label="Reset device binding"><RotateCcw size={16}/></button>
                  <button type="button" className="icon-btn employee-action-danger" disabled={updatingAndroidDeviceId===device.id||!device.is_active} onClick={()=>void revokeAndroidDevice(device.id,device.username)} title="Revoke device" aria-label="Revoke device"><ShieldCheck size={16}/></button>
                </div></td>
              </tr>)}
              {!androidDevices.length&&<tr><td colSpan={6} className="empty-cell">{androidDevicesLoading?'Loading registered Android devices…':'No Android devices are registered yet.'}</td></tr>}
            </tbody></table></div>
            <div className="settings-info-note"><ShieldCheck size={15}/><span>Reset binding removes the existing registration so the next successful login can register a replacement. Revoke disables the registered device. Actions are restricted to this company.</span></div>
            
          </section>

          <section className="settings-card settings-activity-card">
            <div className="settings-card-heading"><span className="settings-card-heading-icon"><ScanFace size={17}/></span><div><h3>Company terminals</h3><p>Only terminal accounts in this company are shown. Renewal extends the selected non-revoked session for 30 days.</p></div><span className="settings-event-count">{terminalSessions.length} sessions</span></div>
            <div className="settings-account-actions"><span>Renew all active and expired, non-revoked terminal sessions in this company.</span><button type="button" className="primary-btn" onClick={()=>void renewAllTerminalSessions()} disabled={renewingAllTerminals}>{renewingAllTerminals?'Renewing…':'Authenticate all terminals · 30 days'}</button></div>
            <div className="table-wrap"><table className="attendance-table settings-audit-table"><thead><tr><th>Terminal account</th><th>Status</th><th>Last activity</th><th>Valid until</th><th>Device / IP</th><th>Action</th></tr></thead><tbody>
              {terminalSessions.map(row=><tr key={row.session_id}><td><strong>{row.username}</strong><small>Created {row.created_at?formatAtendeaseDateTime(row.created_at):'—'}</small></td><td><span className={'dev-pill '+(row.status==='Active'?'': 'off')}>{row.status}</span></td><td>{row.last_activity_at?formatAtendeaseDateTime(row.last_activity_at):'—'}</td><td>{row.expires_at?formatAtendeaseDateTime(row.expires_at):'—'}</td><td>{row.ip_address||'Not recorded'}</td><td><div className="dev-actions"><button type="button" className="icon-btn" disabled={renewingTerminalId===row.session_id||row.status==='Revoked'||!row.is_active} onClick={()=>void renewTerminalSession(row.session_id)} title="Renew terminal session for 30 days" aria-label="Renew terminal session for 30 days"><RotateCcw size={16}/></button><button type="button" className="icon-btn employee-action-danger" disabled={renewingTerminalId===row.session_id||row.status==='Revoked'} onClick={()=>void revokeTerminalSession(row.session_id)} title="Revoke terminal session" aria-label="Revoke terminal session"><ShieldCheck size={16}/></button></div></td></tr>)}
              {!terminalSessions.length&&<tr><td colSpan={6} className="empty-cell">{terminalSessionsLoading?'Loading terminal sessions…':'No terminal login sessions found. A terminal appears here after its first successful login.'}</td></tr>}
            </tbody></table></div>
            <div className="settings-info-note"><ShieldCheck size={15}/><span>Expired sessions can be renewed without re-entering terminal credentials, provided the session has not been revoked and the terminal account remains active. Revoked sessions require a fresh login.</span></div>
          </section>
        </>}

        {section === 'activity' && <>
          <div className="settings-section-heading">
            <div><span className="settings-kicker">SECURITY & REVIEW</span><h2>Administrator activity</h2><p>Review recent changes made in this company workspace.</p></div>
            
          </div>
          <section className="settings-card settings-activity-card">
            <div className="settings-card-heading"><span className="settings-card-heading-icon"><History size={17} /></span><div><h3>Recent audit entries</h3><p>Recorded administrator actions, affected records and reasons where provided.</p></div><span className="settings-event-count">{audit.length} records</span></div>
            <div className="table-wrap"><table className="attendance-table settings-audit-table"><thead><tr><th>When</th><th>Administrator</th><th>Action</th><th>Record</th><th>Reason</th></tr></thead><tbody>
              {audit.map(entry => <tr key={entry.id}><td>{formatAtendeaseDateTime(entry.created_at)}</td><td><strong>{entry.actor_username}</strong></td><td><span className="settings-action-label">{entry.action}</span></td><td>{entry.entity_type} · {entry.entity_id || '—'}</td><td>{entry.reason || '—'}</td></tr>)}
              {!audit.length && <tr><td colSpan={5} className="empty-cell">{loading ? 'Loading activity…' : 'No administrator activity has been recorded yet.'}</td></tr>}
            </tbody></table></div>
          </section>
          <p className="settings-footnote">The current application provides the administrator audit log. A separate configuration-revision history is not available in this version.</p>
        </>}
      </div>
    </div>

    {removeCalendarEntry && <Modal title="Remove calendar entry?" subtitle={removeCalendarEntry.calendar_date + ' · ' + removeCalendarEntry.title} onClose={() => !removingCalendar && setRemoveCalendarEntry(null)}>
      <p className="dialog-copy">This removes the selected date from the company calendar. Historical punch records are not deleted.</p>
      <div className="form-actions"><button type="button" className="secondary-btn" onClick={() => setRemoveCalendarEntry(null)} disabled={removingCalendar}>Cancel</button><button type="button" className="primary-btn danger-btn" onClick={confirmRemoveDay} disabled={removingCalendar}>{removingCalendar ? 'Removing…' : 'Remove entry'}</button></div>
    </Modal>}
  </section>
}


function TestingPage({employees,developerCompanyId}:{employees:Employee[];developerCompanyId?:number}) {
  const [developerEmployees,setDeveloperEmployees]=useState<Employee[]>([])
  const effectiveEmployees=developerCompanyId?developerEmployees:employees
  const now = new Date()
  const localDate = `${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}-${String(now.getDate()).padStart(2,'0')}`
  const localTime = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}`
  const [employeeId,setEmployeeId] = useState(employees[0]?.id ? String(employees[0].id) : '')
  const [eventType,setEventType] = useState<'IN'|'OUT'>('IN')
  const [punchDate,setPunchDate] = useState(localDate)
  const [punchTime,setPunchTime] = useState(localTime)
  const [month,setMonth] = useState(`${now.getFullYear()}-${String(now.getMonth()+1).padStart(2,'0')}`)
  const [rows,setRows] = useState<import('./api').TestingPunch[]>([])
  const [error,setError] = useState('')
  const [notice,setNotice] = useState('')
  const [busy,setBusy] = useState(false)
  const [deleteCandidate,setDeleteCandidate] = useState<import('./api').TestingPunch|null>(null)
  const [vector,setVector] = useState('2026-11-02 17:00,IN\n2026-11-02 21:00,OUT\n2026-11-02 21:30,IN\n2026-11-03 09:00,OUT\n2026-11-04 00:30,IN\n2026-11-04 08:00,OUT\n2026-11-05 01:30,IN\n2026-11-05 08:30,OUT\n2026-11-05 23:00,IN\n2026-11-06 09:00,OUT\n2026-11-07 00:30,IN\n2026-11-07 09:30,OUT\n2026-11-09 08:30,IN\n2026-11-09 13:30,OUT\n2026-11-09 14:00,IN\n2026-11-09 18:00,OUT\n2026-11-10 09:00,IN\n2026-11-10 15:00,OUT')
  const [year,monthNum] = month.split('-').map(Number)
  async function load(){try{setRows(developerCompanyId?await developerApi.testingPunches(developerCompanyId,year,monthNum):await adminApi.testingPunches(year,monthNum));setError('')}catch(e){setError(e instanceof Error?e.message:'Could not load test punches')}}
  useEffect(()=>{load()},[month,developerCompanyId])
  useEffect(()=>{
    const handleRefresh=(event:Event)=>{
      const detail=(event as CustomEvent<{tasks:Promise<unknown>[]}>).detail
      const task=load()
      detail?.tasks?.push(task)
    }
    window.addEventListener('attendease:refresh-page',handleRefresh)
    return ()=>window.removeEventListener('attendease:refresh-page',handleRefresh)
  },[month,developerCompanyId])
  useEffect(()=>{if(!developerCompanyId){setDeveloperEmployees([]);return};setDeveloperEmployees([]);setEmployeeId('');developerApi.testingEmployees(developerCompanyId).then(setDeveloperEmployees).catch(e=>setError(e instanceof Error?e.message:'Could not load employees for testing'))},[developerCompanyId])
  useEffect(()=>{if(effectiveEmployees.length&&!employeeId)setEmployeeId(String(effectiveEmployees[0].id))},[effectiveEmployees,employeeId])
  async function create(e:FormEvent){e.preventDefault();setBusy(true);setError('');setNotice('');try{await (developerCompanyId?developerApi.createTestingPunch(developerCompanyId,{employee_id:Number(employeeId),event_type:eventType,occurred_at:`${punchDate}T${punchTime}:00`}):adminApi.createTestingPunch({employee_id:Number(employeeId),event_type:eventType,occurred_at:`${punchDate}T${punchTime}:00`}));setNotice('Testing punch created.');await load()}catch(e){setError(e instanceof Error?e.message:'Could not create punch')}finally{setBusy(false)}}
  async function importVector(){setBusy(true);setError('');setNotice('');try{const rows=vector.split(/\r?\n/).map(x=>x.trim()).filter(Boolean).map((line,i)=>{const [stamp,type]=line.split(',').map(v=>v.trim());if(!stamp||!['IN','OUT'].includes((type||'').toUpperCase()))throw new Error(`Line ${i+1}: use YYYY-MM-DD HH:MM,IN or OUT`);return {occurred_at:stamp.replace(' ','T')+(stamp.length===16?':00':''),event_type:type.toUpperCase() as 'IN'|'OUT'}});const result=await (developerCompanyId?developerApi.bulkTestingPunches(developerCompanyId,{employee_id:Number(employeeId),rows}):adminApi.bulkTestingPunches({employee_id:Number(employeeId),rows}));setNotice(result.message);await load()}catch(e){setError(e instanceof Error?e.message:'Could not import vector')}finally{setBusy(false)}}
  async function remove(id:number){const row=rows.find(x=>x.id===id);if(row)setDeleteCandidate(row)}
  async function confirmRemove(){if(!deleteCandidate)return;try{await (developerCompanyId?developerApi.deleteTestingPunch(developerCompanyId,deleteCandidate.id):adminApi.deleteTestingPunch(deleteCandidate.id));setDeleteCandidate(null);setNotice('Testing punch deleted.');await load()}catch(e){setError(e instanceof Error?e.message:'Could not delete test punch')}}
  return <section>
    <div className="page-heading"><div><div className="eyebrow">{developerCompanyId?'DEVELOPER TOOL · SELECTED COMPANY':'TEMPORARY ADMIN TOOL'}</div><h1>Testing</h1><p>Create controlled attendance events to verify shift rules and Excel reports. Test punches are labelled separately from camera punches.</p></div></div>
    {error&&<div className="inline-error">{error}</div>}{notice&&<div className="report-notice">{notice}</div>}
    <div className="panel attendance-panel"><div className="panel-heading"><div><h2>Create test punch</h2><p>Select any employee, date, time and event type. This does not require face recognition.</p></div></div>
      <form className="calendar-form" onSubmit={create}>
        <label>Employee<select required value={employeeId} onChange={e=>setEmployeeId(e.target.value)}><option value="">Select employee</option>{effectiveEmployees.map(x=><option key={x.id} value={x.id}>{x.employee_code} · {x.full_name}</option>)}</select></label>
        <label>Event<select value={eventType} onChange={e=>setEventType(e.target.value as 'IN'|'OUT')}><option value="IN">IN</option><option value="OUT">OUT</option></select></label>
        <label>Date<input type="date" required value={punchDate} onChange={e=>setPunchDate(e.target.value)}/></label>
        <label>Time<input type="time" required value={punchTime} onChange={e=>setPunchTime(e.target.value)}/></label>
        <button className="primary-btn" disabled={busy||!employeeId}>{busy?'Saving…':'Create punch'}</button>
      </form>
    </div>
    <div className="panel attendance-panel"><div className="panel-heading"><div><h2>Bulk test vector</h2><p>Paste one punch per line in chronological or reverse order. Format: YYYY-MM-DD HH:MM,IN or OUT.</p></div></div><label>Test vector<textarea rows={7} value={vector} onChange={e=>setVector(e.target.value)} placeholder="2026-11-05 23:00,IN&#10;2026-11-06 09:00,OUT" /></label><button className="primary-btn" disabled={busy||!employeeId||!vector.trim()} onClick={importVector}>{busy?'Importing…':'Validate & import vector'}</button><p className="attendance-disclaimer">All rows are assigned to the selected employee. Review the text carefully before importing; imported events affect attendance calculations and reports.</p></div>
    <div className="panel attendance-panel"><div className="panel-heading"><div><h2>Test punches</h2><p>Only events created from this page are listed here. You can remove them without touching real camera punches.</p></div><input className="date-input" type="month" value={month} onChange={e=>setMonth(e.target.value)}/></div>
      <div className="table-wrap"><table className="attendance-table"><thead><tr><th>Date & time</th><th>Employee</th><th>Event</th><th></th></tr></thead><tbody>
        {rows.map(x=><tr key={x.id}><td>{formatAtendeaseDateTime(x.occurred_at)}</td><td><strong>{x.full_name}</strong><small>{x.employee_code}</small></td><td><span className={`punch-pill ${x.event_type.toLowerCase()}`}>{x.event_type}</span></td><td><button className="icon-btn employee-action-danger" onClick={()=>remove(x.id)} title="Delete test punch" aria-label="Delete test punch"><Trash2 size={16}/></button></td></tr>)}
        {!rows.length&&<tr><td colSpan={4} className="empty-cell">No testing punches for this month.</td></tr>}
      </tbody></table></div>
    </div>
    <p className="attendance-disclaimer">Testing punches affect attendance summaries and exports just like other punch events. They are marked with source “testing” and can be deleted here. Do not use this page for live employee attendance.</p>
    {deleteCandidate&&<Modal title="Delete testing punch?" subtitle={`${deleteCandidate.employee_code} · ${deleteCandidate.full_name}`} onClose={()=>setDeleteCandidate(null)}>
      <div className="dialog-info"><span>Event</span><strong>{deleteCandidate.event_type} · {formatAtendeaseDateTime(deleteCandidate.occurred_at)}</strong></div>
      <p className="dialog-copy">This removes only the temporary test punch. Real camera attendance events are not affected.</p>
      <div className="form-actions"><button className="secondary-btn" onClick={()=>setDeleteCandidate(null)}>Cancel</button><button className="primary-btn danger-btn" onClick={confirmRemove}>Delete test punch</button></div>
    </Modal>}
  </section>
}

function DailyAttendanceOverview({
  onNavigate,
  onAddEmployee,
}:{
  onNavigate:(page:Page)=>void
  onAddEmployee:()=>void
}) {
  const [data,setData]=useState<OverviewDashboardData|null>(null)
  const [loading,setLoading]=useState(true)
  const [error,setError]=useState('')

  async function loadOverview(){
    setLoading(true)
    setError('')
    try{
      setData(await dashboardApi.overview())
    }catch(err){
      setError(err instanceof Error?err.message:'Could not load today’s attendance overview.')
    }finally{
      setLoading(false)
    }
  }

  useEffect(()=>{loadOverview()},[])
  useEffect(()=>{
    const handleRefresh=(event:Event)=>{
      const detail=(event as CustomEvent<{tasks:Promise<unknown>[]}>).detail
      const task=loadOverview()
      detail?.tasks?.push(task)
    }
    window.addEventListener('attendease:refresh-page',handleRefresh)
    return ()=>window.removeEventListener('attendease:refresh-page',handleRefresh)
  },[])

  const companyName=data?.company_name||sessionStorage.getItem('attendease_company_name')||'your company'
  const hour=Number(new Intl.DateTimeFormat('en-IN',{
    hour:'2-digit',hourCycle:'h23',timeZone:'Asia/Kolkata',
  }).format(new Date()))
  const greeting=hour<12?'Good morning':hour<17?'Good afternoon':'Good evening'
  const todayLabel=data?.work_date?formatAtendeaseDate(data.work_date):'Today'

  function formattedDate(value:string){return formatAtendeaseDate(value)}
  function formattedTime(value:string){return formatAtendeaseTime(value)}

  const quickActions=[
    {label:'Add employee',description:'Register a team member',icon:Plus,action:onAddEmployee},
    {label:'Terminal setup',description:'Set up the Android attendance app',icon:ScanFace,action:()=>onNavigate('Terminal setup')},
    {label:'View attendance',description:'See today’s attendance records',icon:Clock3,action:()=>onNavigate('Attendance')},
    {label:'Review pending punches',description:'Resolve attendance reviews',icon:AlertCircle,action:()=>onNavigate('Session review')},
    {label:'Monthly reports',description:'View summaries and exports',icon:FileSpreadsheet,action:()=>onNavigate('Monthly reports')},
  ]

  const snapshot=[
    {label:'Present today',value:data?.snapshot.present_today,note:'Employees with valid attendance',icon:Users,tone:'amber'},
    {label:'Currently inside',value:data?.snapshot.currently_inside,note:'Open attendance sessions',icon:Clock3,tone:'green'},
    {label:'Absent today',value:data?.snapshot.absent_today,note:'Scheduled employees not yet present',icon:AlertCircle,tone:'white'},
  ]

  const requiredItems=[
    {label:'Pending punch approvals',count:data?.action_required.pending_punch_approvals??0,description:'Punches waiting for an administrator',destination:'Session review' as Page},
    {label:'Stale or unclosed sessions',count:data?.action_required.stale_or_unclosed_sessions??0,description:'Sessions that need administrator attention',destination:'Session review' as Page},
    {label:'Employees without face enrollment',count:data?.action_required.employees_without_face_enrollment??0,description:'Employees without a recognition-ready face template',destination:'Employees' as Page},
  ]

  return <section className="overview-page">
    <div className="overview-welcome">
      <div>
        <div className="eyebrow">DAILY ATTENDANCE</div>
        <h1>{greeting}, {companyName}</h1>
        <p>Here’s your attendance overview for today.</p>
      </div>
      <div className="overview-date"><CalendarDays size={17}/><span><strong>{todayLabel}</strong><small>Company attendance day</small></span></div>
    </div>

    {error&&<div className="inline-error"><AlertCircle size={16}/>{error}<button className="text-btn" onClick={loadOverview}>Retry</button></div>}

    <div className="overview-section-heading">
      <div><h2>Quick actions</h2><p>Common tasks for your workspace</p></div>
    </div>
    <div className="overview-quick-actions">
      {quickActions.map(item=>{
        const Icon=item.icon
        return <button className="overview-quick-action" key={item.label} onClick={item.action}>
          <span className="overview-quick-icon"><Icon size={19}/></span>
          <span className="overview-quick-copy"><strong>{item.label}</strong><small>{item.description}</small></span>
        </button>
      })}
    </div>

    <div className="overview-section-heading">
      <div><h2>Today’s attendance snapshot</h2><p>Live totals for {todayLabel}</p></div>
    </div>
    <div className="overview-kpis">
      {snapshot.map(item=>{
        const Icon=item.icon
        return <article className="overview-kpi" key={item.label}>
          <div className={'overview-kpi-icon '+item.tone}><Icon size={19}/></div>
          <span>{item.label}</span>
          <strong>{loading?'—':item.value??'—'}</strong>
          <small>{item.note}</small>
        </article>
      })}
    </div>

    <section className="overview-panel overview-action-panel">
      <div className="overview-panel-heading"><div><h2>Action required</h2><p>Items that may need your attention</p></div><AlertCircle size={19}/></div>
      {loading&&!data?<div className="overview-empty"><LoadingSpinner label="Checking for pending actions…"/></div>
      :!data?<div className="overview-empty">Dashboard actions are unavailable. Retry loading the overview.</div>
      :data.action_required.total===0?<div className="overview-all-clear"><CheckCircle2 size={19}/><span><strong>All caught up.</strong> No pending actions.</span></div>
      :<div className="overview-required-list">
        {requiredItems.map(item=><button className="overview-required-item" key={item.label} onClick={()=>onNavigate(item.destination)}>
          <span className="overview-required-count">{item.count}</span>
          <span className="overview-required-copy"><strong>{item.label}</strong><small>{item.description}</small></span>
          <span className="overview-required-link">Review</span>
        </button>)}
      </div>}
    </section>

    <div className="overview-lower-grid">
      <section className="overview-panel">
        <div className="overview-panel-heading"><div><h2>Attendance trend</h2><p>Last 7 working days · present vs absent</p></div><Activity size={19}/></div>
        {loading&&!data?<div className="overview-empty"><LoadingSpinner label="Loading attendance trend…"/></div>
        :!data?.trend.length?<div className="overview-empty">Attendance trend is not available yet.</div>
        :<div className="overview-trend-list">
          {data.trend.map(day=>{
            const total=Math.max(1,day.scheduled)
            const presentWidth=Math.min(100,day.present/total*100)
            const absentWidth=Math.min(100,day.absent/total*100)
            return <div className="overview-trend-row" key={day.work_date}>
              <span className="overview-trend-date">{formattedDate(day.work_date)}</span>
              <div className="overview-trend-track" role="img" aria-label={day.present+' present and '+day.absent+' absent of '+day.scheduled+' scheduled'}>
                <span className="overview-trend-present" style={{width:presentWidth+'%'}}/>
                <span className="overview-trend-absent" style={{width:absentWidth+'%'}}/>
              </div>
              <span className="overview-trend-values"><b>{day.present}</b><small> / {day.scheduled}</small></span>
            </div>
          })}
          <div className="overview-trend-legend"><span><i className="present-dot"/> Present</span><span><i className="absent-dot"/> Absent</span></div>
        </div>}
      </section>

      <section className="overview-panel">
        <div className="overview-panel-heading"><div><h2>Recent attendance activity</h2><p>Latest completed punch events</p></div><button className="overview-text-link" onClick={()=>onNavigate('Attendance')}>View all</button></div>
        {loading&&!data?<div className="overview-empty"><LoadingSpinner label="Loading recent activity…"/></div>
        :!data?.recent_activity.length?<div className="overview-empty">No attendance activity recorded yet.</div>
        :<div className="overview-activity-list">
          {data.recent_activity.map(event=><div className="overview-activity-row" key={event.id}>
            <span className={'overview-event-badge '+(event.event_type==='IN'?'event-in':'event-out')}>{event.event_type}</span>
            <div className="overview-activity-person"><strong>{event.employee_name}</strong><small>{event.employee_code}{event.department?' · '+event.department:''}</small></div>
            <div className="overview-activity-time"><strong>{formattedTime(event.occurred_at)}</strong><small>{formattedDate(event.occurred_at)}</small></div>
          </div>)}
        </div>}
      </section>
    </div>

    {data?.setup.show_checklist&&<section className="overview-panel overview-setup-panel">
      <div className="overview-panel-heading"><div><h2>Complete your workspace setup</h2><p>Finish these steps to get the attendance system ready.</p></div><CheckCircle2 size={19}/></div>
      <div className="overview-setup-list">
        <button className="overview-setup-item" onClick={()=>onNavigate('Departments')}>
          <span className={data.setup.departments_complete?'setup-done':'setup-pending'}>{data.setup.departments_complete?<CheckCircle2 size={17}/>:<span>1</span>}</span>
          <span><strong>Create a department</strong><small>{data.setup.departments_complete?'At least one department is ready.':'Add a department for your employees.'}</small></span>
          {!data.setup.departments_complete&&<b>Open</b>}
        </button>
        <button className="overview-setup-item" onClick={()=>onNavigate('Employees')}>
          <span className={data.setup.employees_complete?'setup-done':'setup-pending'}>{data.setup.employees_complete?<CheckCircle2 size={17}/>:<span>2</span>}</span>
          <span><strong>Register employees</strong><small>{data.setup.employees_complete?'Active employees have been added.':'Add the first employee to your workspace.'}</small></span>
          {!data.setup.employees_complete&&<b>Open</b>}
        </button>
        <button className="overview-setup-item" onClick={()=>onNavigate('Employees')}>
          <span className={data.setup.face_enrollment_complete?'setup-done':'setup-pending'}>{data.setup.face_enrollment_complete?<CheckCircle2 size={17}/>:<span>3</span>}</span>
          <span><strong>Complete face enrollment</strong><small>{data.setup.face_enrollment_complete?'Every active employee has a recognition-ready face template.':'Capture and process face enrollment for active employees.'}</small></span>
          {!data.setup.face_enrollment_complete&&<b>Open</b>}
        </button>
      </div>
    </section>}
  </section>
}

function DepartmentManagementPage({
  onViewEmployee,
  onEditEmployee,
  refreshKey,
  onDataChanged,
}: {
  onViewEmployee: (employee: Employee) => void
  onEditEmployee: (employee: Employee) => void
  refreshKey: number
  onDataChanged: () => Promise<void>
}) {
  const [departments, setDepartments] = useState<Department[]>([])
  const [employees, setEmployees] = useState<Employee[]>([])
  const [details, setDetails] = useState<DepartmentDetails | null>(null)
  const [selectedId, setSelectedId] = useState<number | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [search, setSearch] = useState('')
  const [status, setStatus] = useState('all')
  const [departmentSort, setDepartmentSort] = useState('name')
  const [employeeSearch, setEmployeeSearch] = useState('')
  const [employeeStatus, setEmployeeStatus] = useState('all')
  const [faceStatus, setFaceStatus] = useState('all')
  const [employeeSort, setEmployeeSort] = useState('employee_code')
  const [selected, setSelected] = useState<number[]>([])
  const [editor, setEditor] = useState<Department | null | 'new'>(null)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [bulkOpen, setBulkOpen] = useState(false)
  const [destination, setDestination] = useState('')
  const [reason, setReason] = useState('')
  const [deactivateTarget, setDeactivateTarget] = useState<Department | null>(null)
  const [deactivateMode, setDeactivateMode] = useState('unassign')
  const [deactivateDestination, setDeactivateDestination] = useState('')
  const [historyEmployee, setHistoryEmployee] = useState<Employee | null>(null)
  const [history, setHistory] = useState<EmployeeDepartmentHistory | null>(null)

  useEffect(()=>{
    if(!sessionToken||role==='terminal')return
    let active=true
    const syncSubscriptionStatus=async()=>{
      try{
        const status=await adminApi.subscriptionStatus()
        if(!active)return
        setSubscriptionStatus(status.status)
        setGraceDaysRemaining(status.grace_days_remaining)
        setGraceEndsAt(status.grace_ends_at||'')
        sessionStorage.setItem('attendease_subscription_status',status.status)
        sessionStorage.setItem('attendease_grace_days_remaining',String(status.grace_days_remaining))
        sessionStorage.setItem('attendease_grace_ends_at',status.grace_ends_at||'')
      }catch(error){
        // Keep the last known state during transient network/backend wake-up failures.
        console.warn('Could not refresh subscription status',error)
      }
    }
    void syncSubscriptionStatus()
    const interval=window.setInterval(()=>{void syncSubscriptionStatus()},60_000)
    const onVisible=()=>{if(document.visibilityState==='visible')void syncSubscriptionStatus()}
    window.addEventListener('focus',syncSubscriptionStatus)
    document.addEventListener('visibilitychange',onVisible)
    return()=>{active=false;window.clearInterval(interval);window.removeEventListener('focus',syncSubscriptionStatus);document.removeEventListener('visibilitychange',onVisible)}
  },[sessionToken,role])

  async function refresh() {
    setLoading(true)
    setError('')
    try {
      const [departmentRows, employeeRows] = await Promise.all([
        api.departments(true),
        api.employees({ includeInactive: true }),
      ])
      setDepartments(departmentRows)
      setEmployees(employeeRows)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load department directory')
    } finally {
      setLoading(false)
    }
  }

  async function loadDetails(id: number) {
    try {
      setDetails(await api.departmentDetails(id))
    } catch (e) {
      setDetails(null)
      setError(e instanceof Error ? e.message : 'Could not load department details')
    }
  }

  useEffect(() => {
    setDetails(null)
    setSelected([])
    void refresh()
    if (selectedId !== null) void loadDetails(selectedId)
  }, [selectedId, refreshKey])

  const activeDepartments = departments.filter(d => d.is_active)
  const counts = (department: Department) => {
    const metrics = getDepartmentMetrics(employees.filter(e => e.department_id === department.id))
    return {
      total: metrics.total,
      active: metrics.active,
      inactive: metrics.inactive,
      enrolled: metrics.faceEnrolled,
      needs: metrics.faceNeedsAttention,
    }
  }
  const directoryMetrics = getDepartmentMetrics(employees)
  const activeAssigned = directoryMetrics.activeAssigned
  const unassigned = directoryMetrics.unassigned
  const shownDepartments = departments
    .filter(d => status === 'all' || (status === 'active' ? d.is_active : !d.is_active))
    .filter(d => d.name.toLowerCase().includes(search.trim().toLowerCase()))
    .slice()
    .sort((a, b) => departmentSort === 'employees'
      ? getDepartmentMetrics(employees.filter(e => e.department_id === b.id)).total - getDepartmentMetrics(employees.filter(e => e.department_id === a.id)).total
      : a.name.localeCompare(b.name))
  const shownEmployees = filterDepartmentEmployees(details?.employees || [], {
    search: employeeSearch,
    status: employeeStatus as 'all' | 'active' | 'inactive',
    faceStatus: faceStatus as 'all' | Employee['face_enrollment_status'],
    sortBy: employeeSort as 'employee_code' | 'full_name',
  })
  const selectedCounts = getSelectedEmployeeCounts(details?.employees || [], selected)
  const selectedEmployees = (details?.employees || []).filter(e => selected.includes(e.id))
  const selectedActive = selectedCounts.active
  const selectedInactive = selectedCounts.inactive

  function openEditor(department: Department | null) {
    setName(department?.name || '')
    setEditor(department || 'new')
  }

  async function saveDepartment(e: FormEvent) {
    e.preventDefault()
    const validationError = validateDepartmentName(name)
    if (validationError) { setError(validationError); return }
    setBusy(true)
    setError('')
    try {
      if (editor === 'new') {
        const created = await api.createDepartment(name.trim())
        setNotice('Department created.')
        setSelectedId(created.id)
      } else if (editor) {
        await api.renameDepartment(editor.id, name.trim())
        setNotice('Department renamed.')
      }
      setEditor(null)
      await onDataChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not save department')
    } finally {
      setBusy(false)
    }
  }

  async function reassignSelected(e: FormEvent) {
    e.preventDefault()
    if (validateAssignmentReason(reason) || selected.length === 0) {
      setError(validateAssignmentReason(reason) || 'Select employees to reassign.')
      return
    }
    setBusy(true)
    setError('')
    try {
      const result = await api.assignDepartmentEmployees(destination ? Number(destination) : 0, {
        employee_ids: selected,
        reason: reason.trim(),
      })
      setNotice(result.changed_count + ' employees reassigned. ' + result.unchanged_employee_ids.length + ' unchanged.')
      setBulkOpen(false)
      setSelected([])
      setReason('')
      setDestination('')
      await onDataChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not reassign employees')
    } finally {
      setBusy(false)
    }
  }

  async function deactivate(e: FormEvent) {
    e.preventDefault()
    if (!deactivateTarget) return
    if (validateAssignmentReason(reason)) { setError(validateAssignmentReason(reason) || 'A reason is required.'); return }
    if (deactivateMode === 'move' && !deactivateDestination) return
    const count = counts(deactivateTarget)
    setBusy(true)
    setError('')
    try {
      await api.deactivateDepartment(deactivateTarget.id, {
        action: deactivateMode === 'move' ? 'move' : 'unassign',
        destination_department_id: deactivateMode === 'move' ? Number(deactivateDestination) : null,
        reason: reason.trim(),
      })
      setNotice('Department deactivated. ' + count.total + ' employees handled (' + count.active + ' active, ' + count.inactive + ' inactive).')
      setDeactivateTarget(null)
      setSelectedId(null)
      setReason('')
      setDeactivateDestination('')
      await onDataChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not deactivate department')
    } finally {
      setBusy(false)
    }
  }

  async function reactivate(department: Department) {
    setBusy(true)
    setError('')
    try {
      await api.reactivateDepartment(department.id)
      setNotice(department.name + ' reactivated.')
      await onDataChanged()
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not reactivate department')
    } finally {
      setBusy(false)
    }
  }

  async function showHistory(employee: Employee) {
    setHistoryEmployee(employee)
    setHistory(null)
    try {
      setHistory(await api.employeeDepartmentHistory(employee.id))
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not load assignment history')
    }
  }

  return <section className="department-management-page">
    <div className="page-heading">
      <div><div className="eyebrow">ORGANIZATION</div><h1>Departments</h1><p>Manage department structure, employee allocation and history.</p></div>
      <div className="department-header-actions">
        {selectedId !== null && <button className="icon-btn" onClick={() => setSelectedId(null)} title="Back to all departments" aria-label="Back to all departments"><ArrowLeft size={16}/></button>}
        <button className="primary-btn" data-onboarding-target="create-department" onClick={() => openEditor(null)}><Plus size={16}/> Add department</button>
      </div>
    </div>
    {(error || notice) && <div className={error ? 'notice error-notice' : 'notice success-notice'}>
      {error ? <AlertCircle size={15}/> : <CheckCircle2 size={15}/>}<span>{error || notice}</span>
      <button onClick={() => { setError(''); setNotice('') }}><X size={14}/></button>
    </div>}

    {selectedId === null ? <>
      <div className="department-kpi-grid">
        <article><span>Total departments</span><strong>{departments.length}</strong></article>
        <article><span>Active departments</span><strong>{activeDepartments.length}</strong></article>
        <article><span>Inactive departments</span><strong>{departments.length - activeDepartments.length}</strong></article>
        <article><span>Active employees assigned</span><strong>{activeAssigned}</strong></article>
        <article><span>Employees unassigned</span><strong>{unassigned}</strong></article>
        <article><span>Total employees</span><strong>{employees.length}</strong></article>
      </div>
      <div className="department-directory-panel">
        <div className="department-directory-toolbar">
          <div className="search-box"><Search size={16}/><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search departments"/></div>
          <select className="date-input" value={status} onChange={e => setStatus(e.target.value)}><option value="all">All statuses</option><option value="active">Active only</option><option value="inactive">Inactive only</option></select>
          <select className="date-input" value={departmentSort} onChange={e => setDepartmentSort(e.target.value)}><option value="name">Sort by name</option><option value="employees">Sort by employee count</option></select>
        </div>
        {loading ? <div className="department-empty"><LoadingSpinner label="Loading departments…"/></div> : <div className="department-directory-grid">
          {shownDepartments.map(d => {
            const c = counts(d)
            return <button className="department-directory-card" key={d.id} onClick={() => setSelectedId(d.id)}>
              <div className="department-card-top"><span className="department-icon"><Building2 size={18}/></span><span className={d.is_active ? 'status-badge active' : 'status-badge inactive'}>{d.is_active ? 'Active' : 'Inactive'}</span></div>
              <strong>{d.name}</strong><small>{c.total} employees · {c.active} active · {c.inactive} inactive</small>
              <div className="department-card-metrics"><span><b>{c.enrolled}</b> face enrolled</span><span><b>{c.needs}</b> need enrollment</span></div>
              <span className="department-card-open">View department <ArrowLeft size={12}/></span>
            </button>
          })}
          {!shownDepartments.length && <div className="department-empty">No departments match the selected filters.</div>}
        </div>}
      </div>
    </> : <div className="department-detail-shell">
      <div className="department-detail-heading">
        <button className="secondary-btn" onClick={() => setSelectedId(null)}><ArrowLeft size={15}/> Departments</button>
        {details && <div className="department-detail-actions">
          <button className="icon-btn" onClick={() => openEditor(details)} title="Rename department" aria-label="Rename department"><Pencil size={16}/></button>
          {details.is_active
            ? <button className="icon-btn employee-action-danger" onClick={() => { setDeactivateTarget(details); setReason(''); setDeactivateMode('unassign') }} title="Deactivate department" aria-label="Deactivate department"><Power size={16}/></button>
            : <button className="icon-btn" disabled={busy} onClick={() => void reactivate(details)} title="Reactivate department" aria-label="Reactivate department"><RotateCcw size={16}/></button>}
        </div>}
      </div>
      {!details ? <div className="department-empty"><LoadingSpinner label="Loading department details…"/></div> : <>
        <div className="department-detail-title"><div><div className="eyebrow">DEPARTMENT PROFILE</div><h2>{details.name}</h2><span className={details.is_active ? 'status-badge active' : 'status-badge inactive'}>{details.is_active ? 'Active' : 'Inactive'}</span></div><p>Current workforce allocation and face enrollment coverage.</p></div>
        <div className="department-detail-kpis">
          <article><span>Total employees</span><strong>{details.total_employees}</strong></article>
          <article><span>Active employees</span><strong>{details.active_employees}</strong></article>
          <article><span>Inactive employees</span><strong>{details.inactive_employees}</strong></article>
          <article><span>Face enrollment complete</span><strong>{details.face_enrolled_employees}</strong></article>
          <article><span>Needs enrollment</span><strong>{details.employees_requiring_face_enrollment}</strong></article>
        </div>
        <div className="department-employee-panel">
          <div className="department-employee-toolbar">
            <div className="search-box"><Search size={15}/><input value={employeeSearch} onChange={e => setEmployeeSearch(e.target.value)} placeholder="Search employee ID or name"/></div>
            <select className="date-input" value={employeeStatus} onChange={e => setEmployeeStatus(e.target.value)}><option value="all">All employees</option><option value="active">Active only</option><option value="inactive">Inactive only</option></select>
            <select className="date-input" value={faceStatus} onChange={e => setFaceStatus(e.target.value)}><option value="all">All face statuses</option><option value="complete">Complete</option><option value="needs_attention">Needs attention</option><option value="not_enrolled">Not enrolled</option></select>
            <select className="date-input" value={employeeSort} onChange={e => setEmployeeSort(e.target.value)}><option value="employee_code">Sort by employee ID</option><option value="full_name">Sort by name</option></select>
          </div>
          {selected.length > 0 && <div className="department-bulk-bar"><div><strong>{selected.length} selected</strong><span>{selectedActive} active · {selectedInactive} inactive</span></div><button className="primary-btn" disabled={!details.is_active} onClick={() => { setDestination(''); setReason(''); setBulkOpen(true) }}><ArrowRightLeft size={14}/> Reassign selected</button><button className="text-btn" onClick={() => setSelected([])}>Clear</button></div>}
          <div className="table-wrap employee-table-wrap"><table className="employee-directory-table department-employee-table">
            <thead><tr><th><input type="checkbox" aria-label="Select filtered employees" checked={shownEmployees.length > 0 && shownEmployees.every(e => selected.includes(e.id))} onChange={e => setSelected(e.target.checked ? Array.from(new Set([...selected, ...shownEmployees.map(item => item.id)])) : selected.filter(id => !shownEmployees.some(item => item.id === id)))}/></th><th>EMPLOYEE ID</th><th>EMPLOYEE</th><th>FACE ENROLLMENT</th><th>STATUS</th><th>ACTIONS</th></tr></thead>
            <tbody>{shownEmployees.map(employee => <tr key={employee.id}>
              <td><input type="checkbox" aria-label={'Select ' + employee.employee_code} checked={selected.includes(employee.id)} onChange={e => setSelected(e.target.checked ? [...selected, employee.id] : selected.filter(id => id !== employee.id))}/></td>
              <td><span className="employee-code-cell">{employee.employee_code}</span></td>
              <td><button className="employee-name-link" onClick={() => onViewEmployee(employee)}><span className="avatar">{employee.full_name.slice(0, 1).toUpperCase()}</span><span><strong>{employee.full_name}</strong><small>{employee.department_name || 'Unassigned'}</small></span></button></td>
              <td><FaceEnrollmentBadge status={employee.face_enrollment_status}/></td>
              <td><span className={employee.is_active ? 'status-badge active' : 'status-badge inactive'}>{employee.is_active ? 'Active' : 'Inactive'}</span></td>
              <td><div className="employee-row-actions"><button className="icon-btn" onClick={() => onViewEmployee(employee)} title="View employee" aria-label="View employee"><Eye size={16}/></button><button className="icon-btn" onClick={() => onEditEmployee(employee)} title="Edit employee" aria-label="Edit employee"><Pencil size={16}/></button><button className="icon-btn" onClick={() => void showHistory(employee)} title="View employee history" aria-label="View employee history"><History size={16}/></button></div></td>
            </tr>)}{!shownEmployees.length && <tr><td colSpan={6} className="empty-cell">No employees match these filters.</td></tr>}</tbody>
          </table></div>
           <div className="department-table-footer"><span>Showing {shownEmployees.length} employees</span></div>
        </div>
      </>}
    </div>}

    {editor && <Modal title={editor === 'new' ? 'Add department' : 'Rename department'} subtitle="Department identity and historic assignments are preserved." onClose={() => !busy && setEditor(null)}>
      <form className="dialog-form" onSubmit={saveDepartment}>
        <label>Department name<input required maxLength={100} value={name} onChange={e => setName(e.target.value)} placeholder="e.g. Production"/></label>
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={() => setEditor(null)} disabled={busy}>Cancel</button><button className="primary-btn" disabled={busy}>{busy ? 'Saving…' : 'Save department'}</button></div>
      </form>
    </Modal>}

    {deactivateTarget && <Modal title="Deactivate department?" subtitle={deactivateTarget.name} onClose={() => !busy && setDeactivateTarget(null)}>
      <form className="dialog-form" onSubmit={deactivate}>
        <div className="department-confirm-stats"><strong>{counts(deactivateTarget).total} employees assigned</strong><span>{counts(deactivateTarget).active} active · {counts(deactivateTarget).inactive} inactive</span></div>
        <label>Employee handling<select value={deactivateMode} onChange={e => setDeactivateMode(e.target.value)}><option value="unassign">Unassign all employees</option><option value="move">Move employees to another active department</option></select></label>
        {deactivateMode === 'move' && <label>Destination department<select required value={deactivateDestination} onChange={e => setDeactivateDestination(e.target.value)}><option value="">Choose destination</option>{activeDepartments.filter(d => d.id !== deactivateTarget.id).map(d => <option value={d.id} key={d.id}>{d.name}</option>)}</select></label>}
        <label>Reason<textarea required minLength={3} maxLength={1000} value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason for deactivation"/></label>
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={() => setDeactivateTarget(null)} disabled={busy}>Cancel</button><button className="primary-btn danger-btn" disabled={busy}>{busy ? 'Applying…' : 'Confirm deactivation'}</button></div>
      </form>
    </Modal>}

    {bulkOpen && <Modal title="Reassign employees" subtitle="Apply the same destination to the selected active and inactive staff." onClose={() => !busy && setBulkOpen(false)}>
      <form className="dialog-form" onSubmit={reassignSelected}>
        <div className="department-confirm-stats"><strong>{selected.length} employees selected</strong><span>{selectedActive} active · {selectedInactive} inactive</span></div>
        <label>Destination department<select value={destination} onChange={e => setDestination(e.target.value)}><option value="">Unassigned</option>{activeDepartments.filter(d => d.id !== details?.id).map(d => <option value={d.id} key={d.id}>{d.name}</option>)}</select></label>
        <label>Reason<textarea required minLength={3} maxLength={1000} value={reason} onChange={e => setReason(e.target.value)} placeholder="Reason for reassignment"/></label>
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={() => setBulkOpen(false)} disabled={busy}>Cancel</button><button className="primary-btn" disabled={busy || !selected.length}>{busy ? 'Updating…' : 'Confirm reassignment'}</button></div>
      </form>
    </Modal>}

    {historyEmployee && <Modal title="Department assignment history" subtitle={historyEmployee.full_name + ' · ' + historyEmployee.employee_code} onClose={() => { setHistoryEmployee(null); setHistory(null) }}>
      {!history ? <div className="department-empty">Loading history…</div> : <div className="department-history-list">
        {history.assignments.map(item => <article key={item.id}><div><strong>{item.department_name}</strong><span>{item.effective_from} – {item.effective_to || 'Current'}</span></div><p>{item.reason}</p><small>Recorded by {item.created_by}</small></article>)}
        {!history.assignments.length && <div className="department-empty">No assignment history.</div>}
      </div>}
    </Modal>}
  </section>
}

function DeveloperOverview({onLogout}:{onLogout:()=>void}) {
  return <LegacyDeveloperConsole onLogout={onLogout}/>
}
function PasswordChangeRequired({onComplete}:{onComplete:()=>void}) {
  const [currentPassword,setCurrentPassword]=useState('')
  const [newPassword,setNewPassword]=useState('')
  const [confirmPassword,setConfirmPassword]=useState('')
  const [error,setError]=useState('')
  const [saving,setSaving]=useState(false)
  async function submit(event:FormEvent) {
    event.preventDefault()
    setError('')
    if (newPassword.length < 12) { setError('New password must contain at least 12 characters.'); return }
    if (newPassword !== confirmPassword) { setError('The new password and confirmation do not match.'); return }
    setSaving(true)
    try {
      await authApi.changePassword(currentPassword,newPassword)
      sessionStorage.removeItem('attendease_force_password_reset')
      onComplete()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Password change failed.')
    } finally {
      setSaving(false)
    }
  }
  return <div className="auth-screen"><form className="auth-card" onSubmit={submit}>
    <div className="brand-mark auth-mark"><ShieldCheck size={25}/></div>
    <div className="eyebrow">ACCOUNT SECURITY</div><h1>Password update required</h1>
    <p>Your account must use a new password before you can continue to AtendEase.</p>
    <label>Current password<input type="password" autoComplete="current-password" value={currentPassword} onChange={e=>setCurrentPassword(e.target.value)} required/></label>
    <label>New password<input type="password" autoComplete="new-password" minLength={12} value={newPassword} onChange={e=>setNewPassword(e.target.value)} required/><small>At least 12 characters.</small></label>
    <label>Confirm new password<input type="password" autoComplete="new-password" value={confirmPassword} onChange={e=>setConfirmPassword(e.target.value)} required/></label>
    {error&&<div className="inline-error">{error}</div>}
    <button className="primary-btn auth-submit" disabled={saving}>{saving?'Updating password…':'Update password securely'}</button>
  </form></div>
}

function App() {
  // Restore only terminal sessions across browser restarts; admin sessions remain tab-scoped.
  if (!sessionStorage.getItem('attendease_admin_token')) {
    const rememberedRole=localStorage.getItem('attendease_admin_role')
    const rememberedToken=localStorage.getItem('attendease_admin_token')
    if (rememberedRole==='terminal' && rememberedToken) {
      for (const key of ['attendease_admin_token','attendease_admin_username','attendease_admin_role','attendease_company_name','attendease_company_id']) {
        const value=localStorage.getItem(key)
        if(value!==null) sessionStorage.setItem(key,value)
      }
      const reset=localStorage.getItem('attendease_force_password_reset')
      if(reset!==null) sessionStorage.setItem('attendease_force_password_reset',reset)
    }
  }
  const [sessionToken,setSessionToken] = useState(sessionStorage.getItem('attendease_admin_token') || '')
  const [page, setPage] = useState<Page>('Overview')
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false)
  const [pageRefreshing, setPageRefreshing] = useState(false)
  const [subscriptionStatus,setSubscriptionStatus] = useState<'active'|'grace_period'|'expired'>(()=>(sessionStorage.getItem('attendease_subscription_status') as 'active'|'grace_period'|'expired')||'active')
  const [graceDaysRemaining,setGraceDaysRemaining] = useState(()=>Number(sessionStorage.getItem('attendease_grace_days_remaining')||0))
  const [graceEndsAt,setGraceEndsAt] = useState(()=>sessionStorage.getItem('attendease_grace_ends_at')||'')
  const role = sessionStorage.getItem('attendease_admin_role') || 'admin'
  const [employees, setEmployees] = useState<Employee[]>([])
  const [allEmployees, setAllEmployees] = useState<Employee[]>([])
  const [departments, setDepartments] = useState<Department[]>([])
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [search, setSearch] = useState('')
  const [employeeDepartmentFilter, setEmployeeDepartmentFilter] = useState('all')
  const [employeeStatusFilter, setEmployeeStatusFilter] = useState('all')
  const [employeeFaceFilter, setEmployeeFaceFilter] = useState('all')
  const [employeeStats, setEmployeeStats] = useState<EmployeeStatistics | null>(null)
  const [selectedEmployee, setSelectedEmployee] = useState<Employee | null>(null)
  const [employeeProfile, setEmployeeProfile] = useState<EmployeeProfile | null>(null)
  const [profileLoading, setProfileLoading] = useState(false)
  const [employeeImportModal, setEmployeeImportModal] = useState(false)
  const [employeeModal, setEmployeeModal] = useState(false)
  const [departmentModal, setDepartmentModal] = useState(false)
  const [cameraEmployee, setCameraEmployee] = useState<Employee | null>(null)
  const [sampleScanEmployee, setSampleScanEmployee] = useState<Employee | null>(null)
  const [editingEmployee,setEditingEmployee]=useState<Employee|null>(null)
  const [editEmployeeName,setEditEmployeeName]=useState('')
  const [editEmployeeDepartment,setEditEmployeeDepartment]=useState('')
  const [savingEmployeeEdit,setSavingEmployeeEdit]=useState(false)
  const [confirmEmployee,setConfirmEmployee]=useState<Employee|null>(null)
  const [loading, setLoading] = useState(false)
  const [dataRefreshVersion, setDataRefreshVersion] = useState(0)
  const [showOnboardingTour, setShowOnboardingTour] = useState(false)
  const [onboardingStep, setOnboardingStep] = useState(0)
  const [onboardingDialogPosition, setOnboardingDialogPosition] = useState<{position?:'fixed';top?:number;left?:number;right?:string;bottom?:string}>({})
  const onboardingStorageKey = `attendease_onboarding_v1_${sessionStorage.getItem('attendease_company_id') || 'company'}_${sessionStorage.getItem('attendease_admin_username') || 'admin'}`

  async function refresh() {
    try {
      const [e, d, stats, all] = await Promise.all([
        api.employees({
          includeInactive: true,
          search,
          departmentId: employeeDepartmentFilter === 'all' ? null : Number(employeeDepartmentFilter),
          employmentStatus: employeeStatusFilter,
          faceEnrollmentStatus: employeeFaceFilter,
        }),
        api.departments(),
        api.employeeStats(),
        api.employees({ includeInactive: true }),
      ])
      setEmployees(e)
      setDepartments(d)
      setEmployeeStats(stats)
      setAllEmployees(all)
      setError('')
      if (localStorage.getItem(onboardingStorageKey) !== 'done' && all.length === 0 && d.length === 0 && !showOnboardingTour) {
        setOnboardingStep(0)
        setShowOnboardingTour(true)
      }
      if (showOnboardingTour && onboardingStep === 7 && d.length > 0) {
        const nextStep = all.length > 0 ? 9 : 8
        setOnboardingStep(nextStep)
        setPage(nextStep === 9 ? 'Employees' : 'Employees')
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load employee data')
    } finally {
      setDataRefreshVersion(value => value + 1)
    }
  }

  useEffect(() => { if(sessionToken && role === 'admin') refresh() }, [employeeDepartmentFilter, employeeStatusFilter, employeeFaceFilter, search, sessionToken, role])

  function closeOnboardingTour() {
    localStorage.setItem(onboardingStorageKey, 'done')
    setShowOnboardingTour(false)
  }

  function moveOnboardingTour(direction: -1 | 1) {
    let nextIndex = Math.min(ONBOARDING_STEPS.length - 1, Math.max(0, onboardingStep + direction))
    if (direction > 0 && nextIndex === 7 && departments.length > 0) nextIndex = allEmployees.length > 0 ? 9 : 8
    if (direction > 0 && nextIndex === 8 && allEmployees.length > 0) nextIndex = 9
    setOnboardingStep(nextIndex)
    setPage(ONBOARDING_STEPS[nextIndex].page)
  }

  function openTerminalDownloadFromTour() {
    window.open('https://www.atendease.com/download', '_blank', 'noopener,noreferrer')
    setOnboardingStep(11)
  }

  useEffect(() => {
    if (!showOnboardingTour) { setOnboardingDialogPosition({}); return }
    const targets = ['','overview-nav','employees-nav','departments-nav','attendance-nav','monthly-reports-nav','settings-nav','create-department','create-employee','','terminal-download','']
    const targetId = targets[onboardingStep]
    document.querySelectorAll('.onboarding-spotlight').forEach(node=>node.classList.remove('onboarding-spotlight'))
    if (!targetId) { setOnboardingDialogPosition({}); return }
    const target = document.querySelector<HTMLElement>(`[data-onboarding-target="${targetId}"]`)
    if (!target) { setOnboardingDialogPosition({}); return }
    target.classList.add('onboarding-spotlight')
    target.scrollIntoView({behavior:'smooth',block:'center',inline:'nearest'})
    const dialog = document.querySelector<HTMLElement>('.onboarding-tour-dialog')
    if (dialog) {
      const anchor = target.getBoundingClientRect()
      const bubble = dialog.getBoundingClientRect()
      const margin = 16
      const maxLeft = Math.max(margin,window.innerWidth-bubble.width-margin)
      const maxTop = Math.max(margin,window.innerHeight-bubble.height-margin)
      const candidates = [
        {left:margin,top:margin},
        {left:maxLeft,top:margin},
        {left:margin,top:maxTop},
        {left:maxLeft,top:maxTop},
        {left:Math.min(maxLeft,Math.max(margin,anchor.right+16)),top:Math.min(maxTop,Math.max(margin,anchor.top+(anchor.height-bubble.height)/2))},
        {left:Math.min(maxLeft,Math.max(margin,anchor.left-bubble.width-16)),top:Math.min(maxTop,Math.max(margin,anchor.top+(anchor.height-bubble.height)/2))},
      ]
      const overlapArea = (r:{left:number;top:number},a:DOMRect) => {
        const width=Math.max(0,Math.min(r.left+bubble.width,a.right)-Math.max(r.left,a.left))
        const height=Math.max(0,Math.min(r.top+bubble.height,a.bottom)-Math.max(r.top,a.top))
        return width*height
      }
      const anchorX=anchor.left+anchor.width/2,anchorY=anchor.top+anchor.height/2
      const chosen=candidates.map(candidate=>{
        const overlap=overlapArea(candidate,anchor)
        const centerX=candidate.left+bubble.width/2,centerY=candidate.top+bubble.height/2
        const distance=Math.hypot(centerX-anchorX,centerY-anchorY)
        return {...candidate,score:overlap*1000-distance}
      }).sort((x,y)=>x.score-y.score)[0]
      setOnboardingDialogPosition({position:'fixed',top:chosen.top,left:chosen.left,right:'auto',bottom:'auto'})
    }
    return () => target.classList.remove('onboarding-spotlight')
  }, [showOnboardingTour, onboardingStep, page])

  useEffect(() => {
    if (!selectedEmployee) { setEmployeeProfile(null); return }
    let current = true
    setEmployeeProfile(null)
    setProfileLoading(true)
    api.employeeProfile(selectedEmployee.id).then(profile => { if(current) setEmployeeProfile(profile) })
      .catch(err => { if(current) { setError(err instanceof Error ? err.message : 'Could not load employee profile'); setSelectedEmployee(null) } })
      .finally(() => { if(current) setProfileLoading(false) })
    return () => { current = false }
  }, [selectedEmployee?.id])

  if (!sessionToken) return <AdminLogin onLogin={setSessionToken} developerOnly={window.location.pathname.replace(/\/+$/, '') === '/developer'} />
  if (role === 'developer') return <><DeveloperOverview onLogout={()=>{sessionStorage.clear();setSessionToken('')}} /><AppDialogHost /></>
  if (sessionStorage.getItem('attendease_force_password_reset') === 'true') return <PasswordChangeRequired onComplete={()=>{sessionStorage.clear();setSessionToken('')}} />
  if (role === 'terminal') return <div className="app-shell terminal-app-shell"><main className="main-content"><FaceTerminal autoFullscreen onLogout={()=>{for(const key of ['attendease_admin_token','attendease_admin_username','attendease_admin_role','attendease_company_name','attendease_company_id','attendease_force_password_reset']){sessionStorage.removeItem(key);localStorage.removeItem(key)}setSessionToken('')}} /></main></div>

  async function downloadEmployeeFile(format:'csv'|'xlsx') {
    try {
      const blob=await api.exportEmployees(format,true)
      downloadBlob(blob, format==='csv'?'attendease_employees.csv':'attendease_employees.xlsx')
      setNotice(`Employee ${format.toUpperCase()} export downloaded.`)
    } catch(err) {
      setError(err instanceof Error?err.message:'Could not export employees')
    }
  }

  async function saveEmployee(payload: { employee_code: string; full_name: string; department_id: number | null }) {
    setLoading(true)
    try {
      const created = await api.createEmployee(payload)
      setEmployeeModal(false)
      setCameraEmployee(created)
      if (showOnboardingTour && onboardingStep === 8) {
        setOnboardingStep(9)
        setShowOnboardingTour(false)
      }
      setNotice('Employee created. Complete face enrollment to create the stored recognition template, then test live recognition.')
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create employee')
    } finally { setLoading(false) }
  }

  async function saveDepartment(name: string) {
    setLoading(true)
    try {
      await api.createDepartment(name)
      setDepartmentModal(false)
      setNotice('Department created successfully.')
      await refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create department')
    } finally { setLoading(false) }
  }

  async function toggleActive(employee: Employee) {
    setConfirmEmployee(employee)
  }
  async function confirmToggleActive() {
    if(!confirmEmployee)return
    const employee=confirmEmployee
    const action=employee.is_active?'deactivate':'reactivate'
    try {
      const updated=await api.updateEmployee(employee.id,{is_active:!employee.is_active})
      setConfirmEmployee(null)
      setNotice(`Employee ${action}d.`)
      await refresh()
      if(selectedEmployee?.id===updated.id){
        setSelectedEmployee(updated)
        setEmployeeProfile(await api.employeeProfile(updated.id))
      }
    } catch(err) {
      setError(err instanceof Error?err.message:'Update failed')
    }
  }
  function openEmployeeEdit(employee:Employee){
    setEditingEmployee(employee)
    setEditEmployeeName(employee.full_name)
    setEditEmployeeDepartment(employee.department_id===null?'':String(employee.department_id))
  }
  async function saveEmployeeEdit(e:FormEvent){
    e.preventDefault()
    if(!editingEmployee)return
    if(!editEmployeeName.trim()){setError('Employee name is required.');return}
    setSavingEmployeeEdit(true)
    try{
      const updated=await api.updateEmployee(editingEmployee.id,{
        full_name:editEmployeeName.trim(),
        department_id:editEmployeeDepartment?Number(editEmployeeDepartment):null,
      })
      setEditingEmployee(null)
      if(selectedEmployee?.id===updated.id)setSelectedEmployee(updated)
      setNotice('Employee details updated.')
      await refresh()
      if(selectedEmployee?.id===updated.id)setEmployeeProfile(await api.employeeProfile(updated.id))
    }catch(err){setError(err instanceof Error?err.message:'Could not update employee')}
    finally{setSavingEmployeeEdit(false)}
  }

  return <div className="app-shell">
    <aside className={`sidebar ${mobileSidebarOpen ? 'mobile-open' : ''}`}>
      <div className="brand"><div className="brand-mark"><img src="/brand/fingerprint-a.svg" alt="" /></div><div><strong>AtendEase</strong><span>Workforce management</span></div></div>
      <nav className="sidebar-nav">{navGroups.map(group => <div className="nav-group" key={group.label}>
        <div className="nav-caption">{group.label}</div>
        {group.items.map(item => {
          const Icon = item.icon
          return <button key={item.label} data-page={item.label} data-onboarding-target={item.label==='Overview'?'overview-nav':item.label==='Departments'?'departments-nav':item.label==='Employees'?'employees-nav':item.label==='Attendance'?'attendance-nav':item.label==='Monthly reports'?'monthly-reports-nav':item.label==='Settings'?'settings-nav':undefined} onClick={() => { setPage(item.label); setMobileSidebarOpen(false) }} className={`nav-item ${page === item.label ? 'selected' : ''}`}>
            <Icon size={18}/><span>{item.label}</span>{page === item.label && <i/>}
          </button>
        })}
      </div>)}</nav>
      <div className="sidebar-bottom">
        <button className="logout-btn" onClick={()=>{sessionStorage.clear();setSessionToken("")}}>Sign out</button>
        <div className="sidebar-security">
          <ShieldCheck size={17} aria-hidden="true"/>
          <div><strong>Private company workspace</strong><span>Restrict access to authorized staff</span></div>
        </div>
      </div>
    </aside>
    {mobileSidebarOpen && <button className="sidebar-mobile-scrim" aria-label="Close navigation" onClick={() => setMobileSidebarOpen(false)} />}

    <main className="main-content">
      <header className="topbar">
        <div className="topbar-leading">
          <button className="topbar-menu-button" onClick={() => setMobileSidebarOpen(true)} aria-label="Open navigation" title="Open navigation"><Menu size={19}/></button>
          <div className="breadcrumb">{sessionStorage.getItem('attendease_company_name') || 'Company workspace'} <span>/</span> {page}</div>
        </div>
        <button className={`topbar-refresh ${pageRefreshing ? 'is-refreshing' : ''}`} aria-label="Refresh current page" title="Refresh data" disabled={pageRefreshing} onClick={async () => {
          setPageRefreshing(true)
          const tasks: Promise<unknown>[] = []
          window.dispatchEvent(new CustomEvent('attendease:refresh-page', { detail: { tasks } }))
          await Promise.allSettled([refresh(), ...tasks])
          setPageRefreshing(false)
        }}><RefreshCw size={17}/></button>
      </header>

      {subscriptionStatus==='grace_period'&&role!=='terminal'&&<div className="notice error-notice" role="alert">
        <AlertCircle size={17}/>
        <span><strong>Subscription expired — {graceDaysRemaining} day(s) left.</strong> You can continue attendance punching and view or export existing records during the grace period. Employee and settings changes are temporarily disabled. Renew before {graceEndsAt?new Date(graceEndsAt).toLocaleDateString():'the grace period ends'} to restore full access.</span>
      </div>}

      {(error || notice) && <div className={error ? 'notice error-notice' : 'notice success-notice'}>
        {error ? <AlertCircle size={17}/> : <CheckCircle2 size={17}/>}
        <span>{error || notice}</span>
        <button onClick={() => { setError(''); setNotice('') }}><X size={15}/></button>
      </div>}

      {page === 'Overview' && <DailyAttendanceOverview
        onNavigate={setPage}
        onAddEmployee={()=>{setPage('Employees');setEmployeeModal(true)}}
      />}

      {page === 'Employees' && <section className="employee-management-page">
        {selectedEmployee && employeeProfile ? <EmployeeProfilePanel
          profile={employeeProfile}
          loading={profileLoading}
          onBack={()=>setSelectedEmployee(null)}
          onEdit={()=>openEmployeeEdit(selectedEmployee)}
          onEnroll={()=>setCameraEmployee(selectedEmployee)}
          onToggleStatus={()=>toggleActive(selectedEmployee)}
        /> : selectedEmployee && profileLoading ? <div className="employee-profile-loading"><button className="secondary-btn" onClick={()=>setSelectedEmployee(null)}><ArrowLeft size={15}/> Back to employees</button><div className="panel empty-state"><LoadingState label="Loading employee profile…"/></div></div> : <>
          <div className="page-heading employee-page-heading">
            <div><div className="eyebrow">PEOPLE & WORKFORCE</div><h1>Employee directory</h1><p>Manage employee records, face enrollment and attendance profiles.</p></div>
            <div className="employee-header-actions">
              <button className="secondary-btn" onClick={()=>setEmployeeImportModal(true)}><Upload size={15}/> Import</button>
              <button className="secondary-btn" onClick={()=>downloadEmployeeFile('csv')}><Download size={15}/> CSV</button>
              <button className="secondary-btn" onClick={()=>downloadEmployeeFile('xlsx')}><FileSpreadsheet size={15}/> Excel</button>
              <button className="primary-btn" data-onboarding-target="create-employee" onClick={() => setEmployeeModal(true)}><Plus size={17}/> Add employee</button>
            </div>
          </div>

          <div className="employee-stat-grid">
            <EmployeeStat label="Active employees" value={employeeStats?.active_employees} note="Eligible for attendance"/>
            <EmployeeStat label="Face enrollment complete" value={employeeStats?.face_enrolled_employees} note="Recognition template exists" tone="success"/>
            <EmployeeStat label="Needs face enrollment" value={employeeStats?.employees_requiring_face_enrollment} note="Active employees not ready" tone="warning"/>
          </div>

          <div className="panel employee-directory-panel">
            <div className="employee-directory-toolbar">
              <div className="search-box employee-search"><Search size={17}/><input value={search} onChange={e => setSearch(e.target.value)} placeholder="Search employee ID or name"/></div>
              <select className="date-input employee-filter" value={employeeDepartmentFilter} onChange={e=>setEmployeeDepartmentFilter(e.target.value)}>
                <option value="all">All departments</option>{departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
              <select className="date-input employee-filter" value={employeeStatusFilter} onChange={e=>setEmployeeStatusFilter(e.target.value)}>
                <option value="all">All employees</option><option value="active">Active only</option><option value="inactive">Inactive only</option>
              </select>
              <select className="date-input employee-filter" value={employeeFaceFilter} onChange={e=>setEmployeeFaceFilter(e.target.value)}>
                <option value="all">All face statuses</option><option value="complete">Enrollment complete</option><option value="needs_attention">Needs attention</option><option value="not_enrolled">Not enrolled</option>
              </select>
            </div>
            <div className="employee-results-heading"><div><h2>Employees</h2><p>{employees.length} records match the current filters</p></div><span className="event-count">{employees.length} shown</span></div>
            <div className="table-wrap employee-table-wrap"><table className="employee-directory-table"><thead><tr><th>EMPLOYEE ID</th><th>EMPLOYEE</th><th>DEPARTMENT</th><th>FACE ENROLLMENT</th><th>STATUS</th><th>ACTIONS</th></tr></thead><tbody>
              {employees.map(employee => <tr key={employee.id}>
                <td><span className="employee-code-cell">{employee.employee_code}</span></td>
                <td><button className="employee-name-link" onClick={()=>setSelectedEmployee(employee)}><span className="avatar">{employee.full_name.slice(0,1).toUpperCase()}</span><span><strong>{employee.full_name}</strong><small>Added {formatEmployeeDate(employee.created_at)}</small></span></button></td>
                <td>{employee.department_name || 'Unassigned'}</td>
                <td><FaceEnrollmentBadge status={employee.face_enrollment_status}/></td>
                <td><span className={employee.is_active ? 'status-badge active' : 'status-badge inactive'}>{employee.is_active ? 'Active' : 'Inactive'}</span></td>
                <td><div className="employee-row-actions">
                  <button className="icon-btn employee-action-icon" onClick={()=>setSelectedEmployee(employee)} title="View employee profile" aria-label="View employee profile"><Eye size={16}/></button>
                  <button className="icon-btn employee-action-icon" onClick={()=>openEmployeeEdit(employee)} title="Edit employee details" aria-label="Edit employee details"><Pencil size={16}/></button>
                  <button className="icon-btn employee-action-icon" disabled={!employee.is_active} onClick={() => setCameraEmployee(employee)} title="Manage face enrollment" aria-label="Manage face enrollment"><Camera size={16}/></button>
                  <button className="icon-btn employee-action-icon employee-action-danger" onClick={() => toggleActive(employee)} title={employee.is_active?'Deactivate employee':'Reactivate employee'} aria-label={employee.is_active?'Deactivate employee':'Reactivate employee'}>{employee.is_active?<Power size={16}/>:<RotateCcw size={16}/>}</button>
                </div></td>
              </tr>)}
              {employees.length === 0 && <tr><td colSpan={6} className="empty-cell">{search || employeeDepartmentFilter !== 'all' || employeeStatusFilter !== 'all' || employeeFaceFilter !== 'all' ? 'No employees match these filters.' : 'No employees yet. Add your first employee to get started.'}</td></tr>}
            </tbody></table></div>
            <div className="employee-mobile-list" aria-label="Employee directory">
              {employees.map(employee => <article className="employee-mobile-card" key={employee.id}>
                <div className="employee-mobile-card-top">
                  <button className="employee-name-link" onClick={()=>setSelectedEmployee(employee)}>
                    <span className="avatar">{employee.full_name.slice(0,1).toUpperCase()}</span>
                    <span><strong>{employee.full_name}</strong><small>{employee.employee_code}</small></span>
                  </button>
                  <span className={employee.is_active ? 'status-badge active' : 'status-badge inactive'}>{employee.is_active ? 'Active' : 'Inactive'}</span>
                </div>
                <div className="employee-mobile-card-details">
                  <div><span>Department</span><strong>{employee.department_name || 'Unassigned'}</strong></div>
                  <div><span>Added</span><strong>{formatEmployeeDate(employee.created_at)}</strong></div>
                  <div className="employee-mobile-face"><span>Face enrollment</span><FaceEnrollmentBadge status={employee.face_enrollment_status}/></div>
                </div>
                <div className="employee-mobile-card-actions">
                  <button className="icon-btn employee-action-icon" onClick={()=>setSelectedEmployee(employee)} title="View employee profile" aria-label="View employee profile"><Eye size={16}/></button>
                  <button className="icon-btn employee-action-icon" onClick={()=>openEmployeeEdit(employee)} title="Edit employee details" aria-label="Edit employee details"><Pencil size={16}/></button>
                  <button className="icon-btn employee-action-icon" disabled={!employee.is_active} onClick={() => setCameraEmployee(employee)} title="Manage face enrollment" aria-label="Manage face enrollment"><Camera size={16}/></button>
                  <button className="icon-btn employee-action-icon employee-action-danger" onClick={() => toggleActive(employee)} title={employee.is_active?'Deactivate employee':'Reactivate employee'} aria-label={employee.is_active?'Deactivate employee':'Reactivate employee'}>{employee.is_active?<Power size={16}/>:<RotateCcw size={16}/>}</button>
                </div>
              </article>)}
              {employees.length === 0 && <div className="employee-mobile-empty">{search || employeeDepartmentFilter !== 'all' || employeeStatusFilter !== 'all' || employeeFaceFilter !== 'all' ? 'No employees match these filters.' : 'No employees yet. Add your first employee to get started.'}</div>}
            </div>
          </div>
        </>}
      </section>}

      {page === 'Departments' && <DepartmentManagementPage
        onViewEmployee={employee => { setSelectedEmployee(employee); setPage('Employees') }}
        onEditEmployee={openEmployeeEdit}
        refreshKey={dataRefreshVersion}
        onDataChanged={refresh}
      />}

      {page === 'Terminal setup' && <TerminalSetupPage />}

      {page === 'Attendance' && <AttendancePage onViewEmployee={(employeeId)=>{const employee=allEmployees.find(item=>item.id===employeeId);if(employee){setSelectedEmployee(employee);setPage('Employees')}}} />}
      {page === 'Monthly reports' && <MonthlyReportsPage />}
      {page === 'Settings' && <AdminSettingsPage onStartTour={() => { setOnboardingStep(0); setPage('Overview'); setShowOnboardingTour(true) }} />}
      {page === 'Notifications' && <NotificationHistoryPage onNavigate={setPage} />}
      {page === 'Session review' && <SessionReviewPage />}
      {page === 'Testing' && role === 'developer' && <TestingPage employees={[]} />}

      <footer>AtendEase · Employee Attendance Management</footer>
    </main>

    {showOnboardingTour && role === 'admin' && <div className="onboarding-tour-backdrop" role="presentation">
      <section className="onboarding-tour-dialog" style={onboardingDialogPosition} role="dialog" aria-modal="true" aria-labelledby="onboarding-tour-title" aria-describedby="onboarding-tour-description">
        <div className="onboarding-tour-topline">
          <span className="onboarding-tour-brand"><span className="onboarding-tour-mark">A</span> AtendEase guide</span>
          <button type="button" className="onboarding-tour-skip" onClick={closeOnboardingTour}>Skip tour <X size={14}/></button>
        </div>
        <div className="onboarding-tour-progress" aria-label={`Step ${onboardingStep + 1} of ${ONBOARDING_STEPS.length}`}>
          {ONBOARDING_STEPS.map((step,index)=><span key={step.eyebrow} className={index<=onboardingStep?'complete':''}/>)}
        </div>
        <div className="onboarding-tour-content">
          <span className="onboarding-tour-eyebrow">{ONBOARDING_STEPS[onboardingStep].eyebrow}</span>
          <h2 id="onboarding-tour-title">{ONBOARDING_STEPS[onboardingStep].title}</h2>
          <p id="onboarding-tour-description">{ONBOARDING_STEPS[onboardingStep].description}</p>
          <div className="onboarding-tour-location"><span className="onboarding-tour-location-dot"/>{onboardingStep===0||onboardingStep===ONBOARDING_STEPS.length-1?'Company workspace':ONBOARDING_STEPS[onboardingStep].page}</div>
        </div>
        <div className="onboarding-tour-footer">
          <span className="onboarding-tour-step-count">{onboardingStep===0?'Introduction':onboardingStep===ONBOARDING_STEPS.length-1?'Complete':`Step ${onboardingStep} of 5`}</span>
          <div className="onboarding-tour-actions">
            {onboardingStep>0 && onboardingStep!==7 && onboardingStep!==8 && <button type="button" className="secondary-btn" onClick={()=>moveOnboardingTour(-1)}>Previous</button>}
            {onboardingStep===7
              ? <button type="button" className="primary-btn" onClick={closeOnboardingTour}>I’ll create this later</button>
              : onboardingStep===8
                ? <button type="button" className="primary-btn" onClick={closeOnboardingTour}>I’ll add an employee later</button>
                : onboardingStep===10
                  ? <button type="button" className="primary-btn" onClick={openTerminalDownloadFromTour}>Open download page <ArrowRight size={15}/></button>
                  : onboardingStep<ONBOARDING_STEPS.length-1
                    ? <button type="button" className="primary-btn" onClick={()=>moveOnboardingTour(1)}>Next <ArrowLeft size={15} className="onboarding-tour-next-icon"/></button>
                    : <button type="button" className="primary-btn" onClick={closeOnboardingTour}>Finish tour <CheckCircle2 size={15}/></button>}
          </div>
        </div>
      </section>
    </div>}

        {employeeImportModal && <EmployeeImportModal onClose={()=>setEmployeeImportModal(false)} onComplete={async()=>{await refresh();setNotice('Employee import completed.')}}/>}
    {employeeModal && <EmployeeModal departments={departments} employees={allEmployees} loading={loading} onClose={() => setEmployeeModal(false)} onCreateDepartment={()=>{setEmployeeModal(false);setDepartmentModal(true)}} onSave={saveEmployee}/>} 
    {departmentModal && <DepartmentModal loading={loading} onClose={() => setDepartmentModal(false)} onSave={saveDepartment}/>}
    {sampleScanEmployee && <EmployeeSampleScanModal employee={sampleScanEmployee} onClose={() => {setSampleScanEmployee(null);if(onboardingStep===9){setPage('Employees');setShowOnboardingTour(true)}}} />}
        {cameraEmployee && <FaceCaptureModal employee={cameraEmployee} onClose={() => {setCameraEmployee(null);if(onboardingStep===9){setPage('Employees');setShowOnboardingTour(true)}}} onComplete={async () => {
      const employeeId=cameraEmployee.id
      const enrolledEmployee = cameraEmployee
      setCameraEmployee(null)
      setNotice('Face template created successfully. Starting a live recognition test against the stored employee templates.')
      setSampleScanEmployee(enrolledEmployee)
      await refresh()
      if(selectedEmployee?.id===employeeId){const profile=await api.employeeProfile(employeeId);setEmployeeProfile(profile);setSelectedEmployee(profile.employee)}
    }}/>} 
    {editingEmployee&&<Modal title="Edit employee" subtitle={`${editingEmployee.employee_code} · Update employee details`} onClose={()=>!savingEmployeeEdit&&setEditingEmployee(null)}>
      <form className="dialog-form" onSubmit={saveEmployeeEdit}>
        <label>Employee name<input value={editEmployeeName} onChange={e=>setEditEmployeeName(e.target.value)} required maxLength={160}/></label>
        <label>Department<select value={editEmployeeDepartment} onChange={e=>setEditEmployeeDepartment(e.target.value)}><option value="">Unassigned</option>{departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>setEditingEmployee(null)} disabled={savingEmployeeEdit}>Cancel</button><button className="primary-btn" disabled={savingEmployeeEdit}>{savingEmployeeEdit?'Saving…':'Save employee'}</button></div>
      </form>
    </Modal>}
    {confirmEmployee&&<Modal title={confirmEmployee.is_active?'Deactivate employee?':'Reactivate employee?'} subtitle={confirmEmployee.full_name} onClose={()=>setConfirmEmployee(null)}>
      <p className="dialog-copy">{confirmEmployee.is_active?'The employee will no longer be eligible for automatic attendance recognition. Existing attendance history will be retained.':'The employee will be allowed to use the attendance terminal again.'}</p>
      <div className="form-actions"><button className="secondary-btn" onClick={()=>setConfirmEmployee(null)}>Cancel</button><button className="primary-btn" onClick={confirmToggleActive}>{confirmEmployee.is_active?'Deactivate employee':'Reactivate employee'}</button></div>
    </Modal>}
    <AppDialogHost />
  </div>
}

function formatEmployeeDate(value: string) {
  return value ? formatAtendeaseDate(value) : '—'
}

function formatMinutes(value: number) {
  const safe = Math.max(0, Math.round(value || 0))
  return `${Math.floor(safe / 60)}h ${String(safe % 60).padStart(2,'0')}m`
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
}

function EmployeeStat({label,value,note,tone=''}:{label:string;value?:number;note:string;tone?:string}) {
  return <article className={`employee-stat-card ${tone}`}><span>{label}</span><strong>{value ?? '—'}</strong><small>{note}</small></article>
}

function FaceEnrollmentBadge({status}:{status:Employee['face_enrollment_status']}) {
  const labels = {complete:'Enrollment complete',needs_attention:'Needs attention',not_enrolled:'Not enrolled'}
  return <span className={`face-enrollment-badge ${status}`}><i/>{labels[status]}</span>
}

function EmployeeProfilePanel({profile,loading,onBack,onEdit,onEnroll,onToggleStatus}:{profile:EmployeeProfile;loading:boolean;onBack:()=>void;onEdit:()=>void;onEnroll:()=>void;onToggleStatus:()=>void}) {
  const employee=profile.employee
  const summary=profile.attendance_summary
  return <div className="employee-profile-page">
    <div className="employee-profile-topbar"><button className="icon-btn" onClick={onBack} title="Back to employees" aria-label="Back to employees"><ArrowLeft size={16}/></button><span>Employee profile</span></div>
    <section className="panel employee-profile-hero">
      <div className="employee-profile-identity"><div className="employee-profile-avatar">{employee.full_name.slice(0,1).toUpperCase()}</div><div><div className="eyebrow">EMPLOYEE RECORD</div><h1>{employee.full_name}</h1><p>{employee.employee_code} · {employee.department_name || 'Unassigned department'}</p><div className="employee-profile-badges"><span className={employee.is_active?'status-badge active':'status-badge inactive'}>{employee.is_active?'Active':'Inactive'}</span><FaceEnrollmentBadge status={employee.face_enrollment_status}/></div></div></div>
      <div className="employee-profile-actions"><button className="icon-btn" onClick={onEdit} title="Edit employee details" aria-label="Edit employee details"><Pencil size={16}/></button><button className="icon-btn" onClick={onEnroll} disabled={!employee.is_active} title={employee.recognition_ready?'Update face enrollment':'Start face enrollment'} aria-label={employee.recognition_ready?'Update face enrollment':'Start face enrollment'}><Camera size={16}/></button><button className="icon-btn" onClick={onToggleStatus} title={employee.is_active?'Deactivate employee':'Reactivate employee'} aria-label={employee.is_active?'Deactivate employee':'Reactivate employee'}>{employee.is_active?<Power size={16}/>:<RotateCcw size={16}/>}</button></div>
    </section>
    <div className="employee-profile-facts">
      <div><span>Employee ID</span><strong>{employee.employee_code}</strong></div>
      <div><span>Department</span><strong>{employee.department_name||'Unassigned'}</strong></div>
      <div><span>Date added</span><strong>{formatEmployeeDate(employee.created_at)}</strong></div>
      <div><span>Face enrollment</span><strong>{employee.recognition_ready?'Ready for recognition':employee.enrollment_image_count?'Images saved · template missing':'Not enrolled'}</strong></div>
    </div>
    <div className="employee-profile-section-heading"><div><h2>Attendance overview</h2><p>Attendance calculation for the latest {summary.history_days} calendar days</p></div></div>
    <div className="employee-profile-kpis">
      <div><span>Attendance rate</span><strong>{summary.attendance_rate.toFixed(1)}%</strong></div>
      <div><span>Days present</span><strong>{summary.days_present}</strong></div>
      <div><span>Absent days</span><strong>{summary.absent_days}</strong></div>
      <div><span>Scheduled days</span><strong>{summary.scheduled_days}</strong></div>
      <div><span>Total worked</span><strong>{formatMinutes(summary.total_worked_minutes)}</strong></div>
    </div>
    <section className="panel employee-history-panel">
      <div className="panel-heading"><div><h2>Attendance history</h2><p>Daily attendance, work hours and shift status. Non-working days are retained for context.</p></div><span className="event-count">{profile.history.length} days</span></div>
      {loading?<div className="empty-cell">Updating attendance history…</div>:<div className="table-wrap"><table className="employee-history-table"><thead><tr><th>DATE</th><th>STATUS</th><th>FIRST IN</th><th>LAST OUT</th><th>WORKED</th><th>REQUIRED</th><th>EXTRA MINUTES</th><th>SESSIONS</th></tr></thead><tbody>
        {profile.history.map(row=><tr key={row.work_date}>
          <td>{formatEmployeeDate(row.work_date)}</td>
          <td><span className={`attendance-status ${row.status}`}>{row.status.replace(/_/g,' ')}</span></td>
          <td>{row.first_in?formatAtendeaseTime(row.first_in):'—'}</td><td>{row.last_out?formatAtendeaseTime(row.last_out):(row.open_session?'Open':'—')}</td>
          <td>{formatMinutes(row.worked_minutes)}</td><td>{formatMinutes(row.required_minutes)}</td><td className={row.extra_minutes<0?'short-hours-value':''}>{row.extra_minutes>0?'+':''}{row.extra_minutes}</td><td>{row.sessions}</td>
        </tr>)}
        {!profile.history.length&&<tr><td colSpan={8} className="empty-cell">No attendance history found.</td></tr>}
      </tbody></table></div>}
    </section>
  </div>
}

function EmployeeImportModal({onClose,onComplete}:{onClose:()=>void;onComplete:()=>void}) {
  const [file,setFile]=useState<File|null>(null)
  const [preview,setPreview]=useState<EmployeeImportPreview|null>(null)
  const [result,setResult]=useState<EmployeeImportResult|null>(null)
  const [busy,setBusy]=useState(false)
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')

  async function downloadTemplate(){
    setBusy(true);setError('')
    try{downloadBlob(await api.employeeImportTemplate(),'attendease_employee_template.csv')}
    catch(e){setError(e instanceof Error?e.message:'Could not download template')}
    finally{setBusy(false)}
  }
  async function previewImport(){
    if(!file)return
    setBusy(true);setError('');setNotice('');setResult(null)
    try{setPreview(await api.previewEmployeeImport(file))}
    catch(e){setError(e instanceof Error?e.message:'Could not preview import')}
    finally{setBusy(false)}
  }
  async function confirmImport(){
    if(!file||!preview||preview.valid_rows===0)return
    setBusy(true);setError('')
    try{
      const imported=await api.importEmployees(file)
      setResult(imported)
      setNotice(`Imported ${imported.imported_count} employee(s); ${imported.failed_count} row(s) skipped.`)
      onComplete()
    }catch(e){setError(e instanceof Error?e.message:'Import failed')}
    finally{setBusy(false)}
  }
  return <Modal title="Import employees" subtitle="Upload a CSV or Excel file, review every row, then import valid records." onClose={busy?()=>{}:onClose}>
    <div className="employee-import-help"><p><strong>Required columns:</strong> Employee ID and Employee Name. Department is optional and must match an existing active department.</p><button className="icon-btn" type="button" onClick={downloadTemplate} disabled={busy} title="Download sample CSV template" aria-label="Download sample CSV template"><Download size={16}/></button></div>
    <label className="employee-file-picker">Employee file<input type="file" accept=".csv,.xlsx" onChange={e=>{setFile(e.target.files?.[0]||null);setPreview(null);setResult(null);setError('')}}/></label>
    {file&&<div className="employee-selected-file"><FileSpreadsheet size={16}/><span>{file.name}</span><small>{(file.size/1024).toFixed(1)} KB</small></div>}
    {error&&<div className="inline-error">{error}</div>}{notice&&<div className="report-notice">{notice}</div>}
    {preview&&<div className="employee-import-preview">
      <div className="employee-import-counts"><span><strong>{preview.total_rows}</strong>Total rows</span><span><strong>{preview.valid_rows}</strong>Valid</span><span><strong>{preview.invalid_rows}</strong>Invalid</span><span><strong>{preview.warning_rows}</strong>Warnings</span></div>
      <div className="table-wrap"><table className="employee-import-table"><thead><tr><th>ROW</th><th>EMPLOYEE ID</th><th>NAME</th><th>DEPARTMENT</th><th>VALIDATION</th></tr></thead><tbody>
        {preview.rows.map(row=><tr key={row.row_number}><td>{row.row_number}</td><td>{row.employee_code||'—'}</td><td>{row.full_name||'—'}</td><td>{row.department_name||'—'}</td><td>{row.errors.map(message=><small className="import-error" key={message}>{message}</small>)}{row.warnings.map(message=><small className="import-warning" key={message}>{message}</small>)}{!row.errors.length&&!row.warnings.length&&<span className="import-valid">Ready to import</span>}</td></tr>)}
      </tbody></table></div>
      {preview.invalid_rows>0&&<p className="employee-import-note">Invalid rows will be skipped. Valid rows can still be imported.</p>}
      {preview.warning_rows>0&&<p className="employee-import-note">Name matches are warnings only. Review that these are different people before importing.</p>}
    </div>}
    {result&&<div className="employee-import-result">
      <strong>{result.imported_count} employees imported</strong>
      {result.failed_count>0&&<span>{result.failed_count} rows failed validation or could not be imported.</span>}
      {result.warnings.length>0&&<span>{result.warnings.length} possible duplicate-name warning(s) were found.</span>}
      <div className="table-wrap"><table className="employee-import-table"><thead><tr><th>ROW</th><th>EMPLOYEE ID</th><th>RESULT</th><th>DETAILS</th></tr></thead><tbody>
        {[...result.imported,...result.failed].sort((a,b)=>a.row_number-b.row_number).map(row=><tr key={row.row_number}><td>{row.row_number}</td><td>{row.employee_code||'—'}</td><td><span className={row.status==='imported'?'import-valid':'import-error'}>{row.status}</span></td><td>{row.message}</td></tr>)}
      </tbody></table></div>
      {result.warnings.map(row=><p className="employee-import-note" key={row.row_number}>Row {row.row_number} ({row.employee_code}): {row.messages.join('; ')}</p>)}
    </div>}
    <div className="form-actions">
      <button className="secondary-btn" type="button" onClick={onClose} disabled={busy}>Close</button>
      <button className="secondary-btn" type="button" onClick={previewImport} disabled={!file||busy}>{busy?'Processing…':'Preview import'}</button>
      <button className="primary-btn" type="button" onClick={confirmImport} disabled={!file||!preview||preview.valid_rows===0||busy||!!result}>{busy?'Importing…':`Import ${preview?.valid_rows||0} valid rows`}</button>
    </div>
  </Modal>
}

function Stat({icon,label,value,note,tone}:{icon:ReactNode;label:string;value:string;note:string;tone:string}) {
  return <article className="stat-card"><div className={`stat-icon ${tone}`}>{icon}</div><span>{label}</span><strong>{value}</strong><small>{note}</small></article>
}
function SystemLine({label,value,ok}:{label:string;value:string;ok?:boolean}) {
  return <div className="system-line"><span>{label}</span><span className={ok ? 'status-ok' : 'status-wait'}>{value}</span></div>
}

function EmployeeModal({departments,employees,loading,onClose,onSave,onCreateDepartment}:{departments:Department[];employees:Employee[];loading:boolean;onClose:()=>void;onSave:(p:{employee_code:string;full_name:string;department_id:number|null})=>void;onCreateDepartment:()=>void}) {
  const [code,setCode] = useState('')
  const [name,setName] = useState('')
  const [department,setDepartment] = useState('')
  const nameMatches=employees.filter(employee=>employee.full_name.trim().toLocaleLowerCase()===name.trim().toLocaleLowerCase())
  return <Modal title="Add employee" subtitle="Create an employee record before face enrollment." onClose={onClose}>
    <form onSubmit={e => {e.preventDefault(); onSave({employee_code:code.trim(),full_name:name.trim(),department_id:department ? Number(department) : null})}}>
      <label>Employee ID<input required value={code} onChange={e=>setCode(e.target.value)} placeholder="e.g. EMP001" pattern="[A-Za-z0-9_-]+" /></label>
      <label>Employee full name<input required value={name} onChange={e=>setName(e.target.value)} placeholder="Enter employee name"/></label>
      {nameMatches.length>0&&<div className="employee-duplicate-warning"><strong>Similar employee name found</strong><span>{nameMatches.map(employee=>employee.employee_code).join(', ')} already use this name. Confirm this is a different person before continuing. Employee names can legitimately repeat; employee IDs must be unique.</span></div>}
      {departments.length===0 ? <div className="employee-no-departments"><strong>No departments created yet</strong><span>Create a department to organize employees and select it here. You can also leave this employee unassigned for now.</span><button type="button" className="text-action" onClick={onCreateDepartment}>+ Create department</button></div> : <label>Department<select value={department} onChange={e=>setDepartment(e.target.value)}><option value="">Unassigned</option>{departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>}
      <div className="form-actions"><button type="button" className="secondary-btn" onClick={onClose}>Cancel</button><button className="primary-btn" disabled={loading}>{loading?'Saving...':'Create employee'}</button></div>
    </form>
  </Modal>
}
function DepartmentModal({loading,onClose,onSave}:{loading:boolean;onClose:()=>void;onSave:(n:string)=>void}) {
  const [name,setName] = useState('')
  return <Modal title="Add department" subtitle="Create a department for employee assignment." onClose={onClose}>
    <form onSubmit={e=>{e.preventDefault();onSave(name.trim())}}>
      <label>Department name<input required value={name} onChange={e=>setName(e.target.value)} placeholder="e.g. Production"/></label>
      <div className="form-actions"><button type="button" className="secondary-btn" onClick={onClose}>Cancel</button><button className="primary-btn" disabled={loading}>{loading?'Saving...':'Create department'}</button></div>
    </form>
  </Modal>
}
function AppDialogHost() {
  const [request, setRequest] = useState<AppDialogRequest | null>(null)
  const [value, setValue] = useState('')

  useEffect(() => {
    appDialogPresenter = next => {
      setValue('')
      setRequest(next)
    }
    return () => { appDialogPresenter = null }
  }, [])

  function cancel() {
    if (!request) return
    if (request.kind === 'confirm') request.resolve(false)
    else request.resolve(null)
    setRequest(null)
  }

  function accept() {
    if (!request) return
    if (request.kind === 'confirm') request.resolve(true)
    else request.resolve(value.trim())
    setRequest(null)
  }

  if (!request) return null
  return <Modal
    title={request.title}
    subtitle={request.kind === 'confirm' ? 'Please review this action before continuing.' : 'Enter the required information to continue.'}
    onClose={cancel}
  >
    <p className="dialog-copy">{request.message}</p>
    {request.kind === 'prompt' && <label>Reason<input autoFocus value={value} onChange={event => setValue(event.target.value)} placeholder="Enter a reason" /></label>}
    <div className="form-actions">
      <button type="button" className="secondary-btn" onClick={cancel}>Cancel</button>
      <button type="button" className="primary-btn" onClick={accept} disabled={request.kind === 'prompt' && value.trim().length < 5}>
        {request.kind === 'confirm' ? 'Confirm' : 'Continue'}
      </button>
    </div>
  </Modal>
}

function Modal({title,subtitle,children,onClose}:{title:string;subtitle:string;children:ReactNode;onClose:()=>void}) {
  return <div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)onClose()}}><div className="modal"><div className="modal-heading"><div><h2>{title}</h2><p>{subtitle}</p></div><button className="icon-btn" onClick={onClose}><X size={18}/></button></div>{children}</div></div>
}

function EmployeeSampleScanModal({employee,onClose}:{employee:Employee;onClose:()=>void}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream|null>(null)
  const [result,setResult] = useState<Awaited<ReturnType<typeof faceApi.checkEmployeeStoredFace>>|null>(null)
  const [checking,setChecking] = useState(false)
  const [cameraError,setCameraError] = useState('')

  useEffect(() => {
    let mounted = true
    navigator.mediaDevices?.getUserMedia({video:{facingMode:'user',width:{ideal:1280},height:{ideal:720}},audio:false})
      .then(stream => {
        if (!mounted) { stream.getTracks().forEach(track=>track.stop()); return }
        streamRef.current = stream
        if (videoRef.current) videoRef.current.srcObject = stream
      })
      .catch(() => setCameraError('Camera access failed. Allow camera permission and use HTTPS (localhost is allowed for development).'))
    return () => {
      mounted = false
      streamRef.current?.getTracks().forEach(track=>track.stop())
    }
  }, [])

  function captureFrame(): Promise<Blob|null> {
    const video = videoRef.current
    if (!video || video.videoWidth===0) {
      setCameraError('Camera is not ready yet.')
      return Promise.resolve(null)
    }
    const canvas = document.createElement('canvas')
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const context = canvas.getContext('2d')
    if (!context) return Promise.resolve(null)
    context.drawImage(video,0,0,canvas.width,canvas.height)
    return new Promise(resolve=>canvas.toBlob(blob=>resolve(blob),'image/jpeg',0.88))
  }

  async function testRecognition() {
    setChecking(true)
    setCameraError('')
    setResult(null)
    try {
      const sample = await captureFrame()
      if (!sample) return
      const checked = await faceApi.checkEmployeeStoredFace(employee.id,sample)
      setResult(checked)
    } catch (err) {
      setCameraError(err instanceof Error ? err.message : 'Sample recognition check failed.')
    } finally {
      setChecking(false)
    }
  }

  const recognizedExpected = Boolean(result?.is_expected_employee)
  const recognizedOther = Boolean(result?.matched && !result?.is_expected_employee)

  return <Modal title="Test stored face recognition" subtitle={`Expected employee: ${employee.full_name} · ${employee.employee_code}`} onClose={onClose}>
    <div className="camera-help">The permanent face template has been created. Look at the camera and run a live test. AtendEase will compare this frame against the company's stored employee face embeddings and show the identity returned by the actual recognition engine.</div>
    <div className="camera-frame"><video ref={videoRef} autoPlay playsInline muted/><div className="camera-overlay"><ScanFace size={62}/><span>Look directly at the camera · one person only</span></div></div>
    {cameraError && <div className="inline-error"><AlertCircle size={15}/>{cameraError}</div>}
    {result && <div className={recognizedExpected?'inline-success':'inline-error'} role="status">
      {recognizedExpected
        ? <><CheckCircle2 size={16}/> Correctly recognized as <strong>{result.full_name}</strong> · {result.employee_code}. Similarity: {result.similarity==null?'—':(Number(result.similarity)*100).toFixed(1)+'%'}</>
        : recognizedOther
          ? <><AlertCircle size={16}/> Recognition returned a different employee: <strong>{result.full_name}</strong> · {result.employee_code}. Expected: {employee.full_name} · {employee.employee_code}. Similarity: {result.similarity==null?'—':(Number(result.similarity)*100).toFixed(1)+'%'}</>
          : <><AlertCircle size={16}/> {result.message || 'The employee was not recognized. Check enrollment quality and try again.'}</>}
    </div>}
    <div className="form-actions">
      <button type="button" className="secondary-btn" onClick={onClose}>Close</button>
      <button type="button" className="primary-btn" onClick={testRecognition} disabled={checking}>{checking?'Checking stored embeddings…':'Scan and test recognition'}</button>
    </div>
    <p className="privacy-note"><ShieldCheck size={14}/> The live sample image and recognition result are used only for this test and are not stored. This endpoint only reads the existing company face templates; it does not change embeddings, create punch tokens, generate attendance punches, or affect attendance calculations. Close this window to discard the temporary sample.</p>
  </Modal>
}

function TerminalSetupPage() {
  return <section className="page-stack terminal-setup-page">
    <div className="page-heading"><div><div className="eyebrow">ATTENDANCE DEVICE</div><h1>Attendance terminal setup</h1><p>Use the AtendEase Android application as your company’s primary face-scanning attendance terminal.</p></div></div>
    <div className="panel terminal-setup-card">
      <div className="terminal-setup-icon"><ScanFace size={28}/></div>
      <div><h2>Set up your Android attendance terminal</h2><p>Download the official Android app, install it on your company-controlled phone or tablet, then sign in using your company username and password. The terminal opens automatically after sign-in.</p></div>
      <div className="terminal-setup-actions"><a className="primary-btn" data-onboarding-target="terminal-download" href="https://www.atendease.com/download" target="_blank" rel="noreferrer"><Download size={16}/> Download Android app <ArrowRight size={15}/></a><a className="secondary-btn" href="https://www.atendease.com/download" target="_blank" rel="noreferrer">View installation instructions</a></div>
    </div>
    <div className="panel terminal-setup-guidance"><h2>Before the first scan</h2><ul><li>Install AtendEase on a company-controlled Android device.</li><li>Sign in with your company credentials.</li><li>Allow camera access when Android requests it.</li><li>Keep the device connected to power and positioned where employees can scan.</li><li>Check the terminal’s sync status in the Android app.</li></ul><p>Device registration, session renewal and revocation remain available under Settings → Terminal sessions.</p></div>
  </section>
}

function FaceCaptureModal({employee,onClose,onComplete}:{employee:Employee;onClose:()=>void;onComplete:()=>void}) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream|null>(null)
  const [captures,setCaptures] = useState<Blob[]>([])
  const [cameraError,setCameraError] = useState('')
  const [saving,setSaving] = useState(false)

  useEffect(() => {
    let mounted = true
    navigator.mediaDevices?.getUserMedia({video:{facingMode:'user',width:{ideal:1280},height:{ideal:720}},audio:false})
      .then(stream => {
        if (!mounted) { stream.getTracks().forEach(t=>t.stop()); return }
        streamRef.current = stream
        if (videoRef.current) videoRef.current.srcObject = stream
      })
      .catch(() => setCameraError('Camera access failed. Allow camera permission and use HTTPS (localhost is allowed for development).'))
    return () => { mounted=false; streamRef.current?.getTracks().forEach(t=>t.stop()) }
  }, [])

  function capture() {
    const video=videoRef.current
    if (!video || video.videoWidth===0) {setCameraError('Camera is not ready yet.');return}
    const canvas=document.createElement('canvas')
    canvas.width=video.videoWidth;canvas.height=video.videoHeight
    const context=canvas.getContext('2d')
    if (!context) return
    context.drawImage(video,0,0,canvas.width,canvas.height)
    canvas.toBlob(blob=>{if(blob)setCaptures(prev=>[...prev,blob])},'image/jpeg',0.88)
  }

  async function submit() {
    if (captures.length < 5) return
    setSaving(true);setCameraError('')
    try {
      const replaceExisting = employee.enrollment_image_count > 0 || employee.recognition_ready
      const result=await api.uploadEnrollment(employee.id,captures,replaceExisting)
      if (result.saved_count===captures.length) {
        await faceApi.createTemplate(employee.id)
        onComplete()
      }
    } catch(err) {
      const message=err instanceof Error?err.message:'Face enrollment failed'
      if (/no face detected|multiple faces detected/i.test(message)) {
        setCaptures([])
        setCameraError(message+' No images were saved and none of the enrollment slots were used. Please retake all five images.')
      } else {
        setCameraError(message)
      }
    } finally {setSaving(false)}
  }

  return <Modal title="Face enrollment" subtitle={`${employee.full_name} · ${employee.employee_code}`} onClose={onClose}>
    <div className="camera-help">Capture five clear images. The server validates all five before saving. If any image has no face or multiple faces, the entire batch is rejected and no enrollment slots are consumed. Ask the employee to make small natural head movements between captures.</div>
    <div className="camera-frame"><video ref={videoRef} autoPlay playsInline muted/><div className="camera-overlay"><ScanFace size={62}/><span>Position face inside the frame</span></div></div>
    {cameraError && <div className="inline-error"><AlertCircle size={15}/>{cameraError}</div>}
    <div className="capture-progress"><span>Images ready to validate</span><strong>{captures.length} / 5</strong></div>
    <div className="capture-dots">{Array.from({length:5},(_,i)=><i key={i} className={i<captures.length?'done':''}/>)}</div>
    <div className="form-actions">
      <button className="secondary-btn" onClick={()=>setCaptures([])} disabled={!captures.length}><Trash2 size={15}/> Retake all</button>
      <button className="secondary-btn" onClick={capture} disabled={captures.length>=5||saving}><Camera size={15}/> Capture image</button>
      <button className="primary-btn" onClick={submit} disabled={captures.length<5||saving}>{saving?'Uploading...':'Save 5 images'}</button>
    </div>
    <p className="privacy-note"><ShieldCheck size={14}/> Captures are processed into a recognition template and stored in the company’s private enrollment area. Obtain employee notice/authorization and restrict access.</p>
  </Modal>
}

export default App