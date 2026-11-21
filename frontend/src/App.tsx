import { useEffect, useRef, useState } from 'react'
import type { ReactNode, FormEvent } from 'react'
import {
  Activity, Users, Clock3, CalendarDays, FileSpreadsheet, Settings,
  ScanFace, ShieldCheck, Wifi, WifiOff, Building2, Plus, Search, Pencil, RotateCcw, History, ArrowRightLeft,
  Camera, X, UserRound, RefreshCw, Trash2, CheckCircle2, AlertCircle,
  Maximize2, Minimize2, Download, Upload, Eye, ArrowLeft
} from 'lucide-react'
import { api, faceApi, attendanceApi, type Department, type DepartmentDetails, type Employee, type EmployeeStatistics, type EmployeeDepartmentHistory, type EmployeeProfile, type EmployeeImportPreview, type EmployeeImportResult, type RecognitionResult, type AttendanceDay, type PunchEvent, type PunchStatus, reportsApi, type MonthlyReport, adminApi, type AuditEntry, type CalendarEntry, authApi, settingsApi, type AttendanceSettings, developerApi, type DeveloperOverviewData, type DeveloperCompany, type SubscriptionPlan, dashboardApi, type OverviewDashboardData, configurationApi, type CompanySettings, type ManagedAccount, type ShiftRule, type ShiftAssignment, type WeeklyScheduleDay, type AnnualHoliday, type CalendarPreviewEntry } from './api'
import { classifyCameraError, describePunchFailure, describeRecognitionStatus } from './terminalStatus.js'
import { formatDurationMinutes, formatSignedDurationMinutes } from './monthlyReportUtils.js'
import { filterDepartmentEmployees, getDepartmentMetrics, getSelectedEmployeeCounts, validateAssignmentReason, validateDepartmentName } from './departmentUtils.js'

type Health = { status: string; database: string; app_version: string }
type Page = 'Overview' | 'Employees' | 'Departments' | 'Attendance' | 'Face terminal' | 'Monthly reports' | 'Settings' | 'Testing' | 'Session review'

const nav = [
  { label: 'Overview' as Page, icon: Activity },
  { label: 'Employees' as Page, icon: Users },
  { label: 'Attendance' as Page, icon: Clock3 },
  { label: 'Face terminal' as Page, icon: ScanFace },
  { label: 'Monthly reports' as Page, icon: FileSpreadsheet },
  { label: 'Departments' as Page, icon: Building2 },
  { label: 'Settings' as Page, icon: Settings },
  { label: 'Session review' as Page, icon: AlertCircle },
  { label: 'Testing' as Page, icon: Activity },
]




function MonthlyReportsPage() {
  const now = new Date()
  const [month, setMonth] = useState(String(now.getFullYear()) + '-' + String(now.getMonth() + 1).padStart(2, '0'))
  const [report, setReport] = useState<MonthlyReport | null>(null)
  const [tab, setTab] = useState<'overview' | 'departments' | 'employees' | 'daily' | 'punches'>('overview')
  const [loading, setLoading] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [departmentFilter, setDepartmentFilter] = useState('all')
  const [employeeFilter, setEmployeeFilter] = useState('all')
  const [dailySearch, setDailySearch] = useState('')
  const [dailyStatus, setDailyStatus] = useState('all')
  const [departments, setDepartments] = useState<Department[]>([])
  const [allEmployees, setAllEmployees] = useState<Employee[]>([])
  const [directoryError, setDirectoryError] = useState('')
  const [directoryLoaded, setDirectoryLoaded] = useState(false)
  const [punchEmployee, setPunchEmployee] = useState('all')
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

  async function download() {
    if (!report) return
    setExporting(true)
    setError('')
    setNotice('')
    try {
      const blob = await reportsApi.exportMonthly(year, monthNumber, departmentId, employeeId)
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

  const worked = formatDurationMinutes
  const signedTime = formatSignedDurationMinutes
  const percentage = (value: number) => (Number.isFinite(value) ? value : 0).toFixed(1) + '%'
  const change = (current: number, previous: number | undefined, suffix = '') => {
    if (previous === undefined || previous === null || !Number.isFinite(previous)) return 'No previous data'
    const difference = current - previous
    const sign = difference > 0 ? '+' : difference < 0 ? '−' : ''
    return sign + Math.abs(difference).toFixed(1) + suffix
  }
  const displayDate = (value: string, weekday = false) => new Date(value + 'T00:00:00').toLocaleDateString(undefined, {
    weekday: weekday ? 'short' : undefined,
    day: '2-digit',
    month: 'short',
  })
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
    .filter(row => dailyStatus === 'all' || row.status === dailyStatus)
    .filter(row => (row.employee_code + ' ' + row.full_name + ' ' + (row.department || '')).toLowerCase().includes(dailySearch.trim().toLowerCase()))
    .sort((a, b) => a.work_date.localeCompare(b.work_date) || a.employee_code.localeCompare(b.employee_code))
  const employeeDailyRows = (report?.daily || [])
    .filter(row => row.employee_id === selectedEmployee?.employee_id)
    .filter(row => row.is_scheduled_workday || row.has_punch)
    .sort((a, b) => a.work_date.localeCompare(b.work_date))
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
        <thead><tr><th>Date</th><th>Day</th><th>Status</th><th>IN Time</th><th>OUT Time</th><th>Sessions</th><th>Working Hours</th><th>Required Hours</th><th>Extra / Short</th></tr></thead>
        <tbody>
          {rows.map(row => <tr key={row.employee_id + '-' + row.work_date} className={row.status === 'short_hours' ? 'short-hours-row' : row.status === 'upcoming' ? 'upcoming-row' : ''}>
            <td>{row.work_date}</td>
            <td>{displayDate(row.work_date, true)}</td>
            <td><span className={'attendance-status ' + row.status}>{statusLabel(row.status)}</span></td>
            <td>{row.first_in?.slice(11, 16) || '—'}</td>
            <td>{row.last_out?.slice(11, 16) || (row.open_session ? 'In progress' : '—')}</td>
            <td><span className="report-session-summary">{row.sessions.length ? row.sessions.map(session => session.in_at.slice(11, 16) + '–' + (session.out_at ? session.out_at.slice(11, 16) : 'OPEN')).join(' · ') : '—'}</span></td>
            <td>{worked(row.total_minutes)}</td>
            <td>{worked(row.required_minutes)}</td>
            <td className={row.extra_minutes < 0 ? 'short-hours-value' : ''}>{row.open_session ? '—' : signedTime(row.extra_minutes)}</td>
          </tr>)}
          {!rows.length && <tr><td colSpan={9} className="empty-cell">No scheduled or recorded attendance dates for this selection.</td></tr>}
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
        <button className="primary-btn" onClick={download} disabled={!report || loading || exporting}>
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
      <button className="secondary-btn" onClick={() => void load()} disabled={loading}><RefreshCw size={14} /> Refresh</button>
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
          <div className="panel-heading"><div><h2>Department attendance comparison</h2><p>Attendance percentage by department, including employees without a department</p></div><button className="secondary-btn" onClick={() => setTab('departments')}>View details</button></div>
          {report.departments.length ? <div className="report-department-bars">
            {report.departments.map(item => <button key={String(item.department_id)} className="report-department-bar" onClick={() => selectDepartment(item.department_id)}>
              <span>{item.department}</span><div className="report-progress-track"><i style={{ width: (item.attendance_percentage / maxDepartmentAttendance * 100) + '%' }} /></div><strong>{percentage(item.attendance_percentage)}</strong>
            </button>)}
          </div> : <div className="monthly-empty-state">No department attendance data is available.</div>}
        </div>
      </>}

      {tab === 'departments' && <div className="panel attendance-panel report-section">
        <div className="panel-heading"><div><h2>Department-wise monthly summary</h2><p>Department performance uses the same attendance, calendar and overtime rules as employee reports.</p></div><span className="event-count">{report.departments.length} departments</span></div>
        <div className="table-wrap"><table className="attendance-table monthly-table">
          <thead><tr><th>Department</th><th>Employees</th><th>Attended</th><th>Present Days</th><th>Absent Days</th><th>Scheduled Days</th><th>Attendance</th><th>Overtime</th><th>Short-Hours Days</th><th>Average Worked / Employee</th><th>Action</th></tr></thead>
          <tbody>
            {report.departments.map(item => {
              const old = report.previous_month.departments.find(row => row.department_id === item.department_id && row.department === item.department)
              return <tr key={String(item.department_id)}>
                <td><strong>{item.department}</strong></td><td>{item.total_employees}</td><td>{item.employees_attended}</td><td>{item.present_days}</td><td>{item.absent_days}</td><td>{item.scheduled_workdays}</td>
                <td><strong>{percentage(item.attendance_percentage)}</strong><small>{old ? change(item.attendance_percentage, old.attendance_percentage, ' pp') + ' vs prior' : 'No prior data'}</small></td>
                <td>{worked(item.total_overtime_minutes)}</td><td>{item.short_hours_occurrences}</td><td>{worked(item.average_worked_minutes)}</td>
                <td><button className="table-link-button" onClick={() => selectDepartment(item.department_id)}>View report</button></td>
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
          <div className="table-wrap"><table className="attendance-table monthly-table">
            <thead><tr><th>Employee ID</th><th>Employee Name</th><th>Department</th><th>Scheduled</th><th>Present</th><th>Absent</th><th>Attendance</th><th>Working Hours</th><th>Overtime</th><th>Short Hours</th><th>Action</th></tr></thead>
            <tbody>
              {report.summary.map(row => <tr key={row.employee_id}>
                <td>{row.employee_code}</td><td><strong>{row.full_name}</strong>{!row.is_active && <small>Inactive</small>}</td><td>{row.department || 'Unassigned'}</td>
                <td>{row.scheduled_workdays}</td><td>{row.present_scheduled_days}</td><td>{row.absent_days}</td><td>{percentage(row.attendance_percentage)}</td>
                <td>{worked(row.total_worked_minutes)}</td><td>{worked(row.total_ot_minutes)}</td><td>{row.short_hours_days}</td>
                <td><button className="table-link-button" onClick={() => setEmployeeFilter(String(row.employee_id))}>View report</button></td>
              </tr>)}
              {!report.summary.length && <tr><td colSpan={11} className="empty-cell">No employee reports for this selection.</td></tr>}
            </tbody>
          </table></div>
        </>}
      </div>}

      {tab === 'daily' && <div className="panel attendance-panel report-section">
        <div className="panel-heading"><div><h2>Daily attendance records</h2><p>Scheduled dates are shown even when no punch exists. Future scheduled days are marked upcoming, not absent.</p></div><span className="event-count">{dailyRows.length} rows</span></div>
        <div className="report-filters">
          <input className="date-input report-search" value={dailySearch} onChange={event => setDailySearch(event.target.value)} placeholder="Search employee, ID or department" />
          <select className="date-input" value={dailyStatus} onChange={event => setDailyStatus(event.target.value)}>
            <option value="all">All statuses</option><option value="completed">Completed</option><option value="in_progress">In progress</option><option value="short_hours">Short hours</option><option value="absent">Absent</option><option value="upcoming">Upcoming</option><option value="worked_on_off_day">Worked on off day</option><option value="holiday">Holiday</option><option value="weekly_off">Weekly off</option><option value="company_closed">Company closed</option>
          </select>
        </div>
        {renderDailyTable(dailyRows)}
      </div>}

      {tab === 'punches' && <div className="panel attendance-panel report-section">
        <div className="panel-heading"><div><h2>Punch event log</h2><p>All selected-month punch events, grouped by employee, including voided events for traceability.</p></div><span className="event-count">{report.punch_log.length} events</span></div>
        <div className="report-filters"><select className="date-input" value={punchEmployee} onChange={event => setPunchEmployee(event.target.value)}><option value="all">All employees</option>{punchEmployees.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}</select></div>
        {punchGroupEntries.map(([group, events]) => <div className="punch-employee-group" key={group}>
          <div className="punch-group-heading"><strong>{group}</strong><span>{events.length} events</span></div>
          <div className="table-wrap"><table className="attendance-table"><thead><tr><th>Date</th><th>Time</th><th>Employee ID</th><th>Employee Name</th><th>Event</th><th>Match Score (%)</th><th>Source</th><th>Record Status</th></tr></thead><tbody>
            {events.slice().sort((a, b) => a.occurred_at.localeCompare(b.occurred_at)).map(event => <tr key={event.id}>
              <td>{event.occurred_at.slice(0, 10)}</td><td>{event.occurred_at.slice(11, 19)}</td><td>{event.employee_code}</td><td>{event.full_name}</td>
              <td><span className={'punch-pill ' + event.event_type.toLowerCase()}>{event.event_type}</span></td>
              <td>{event.confidence === null ? '—' : (event.confidence * 100).toFixed(1)}</td><td>{event.source}</td><td>{event.is_voided ? 'VOIDED' : 'Valid'}</td>
            </tr>)}
          </tbody></table></div>
        </div>)}
        {!punchGroupEntries.length && <div className="empty-cell">No punch events for this reporting period.</div>}
      </div>}
      <p className="attendance-disclaimer">Reports use the canonical employee-day calculation and company calendar. Attendance figures are shown through the completed reporting date; scheduled future days are not counted as absences.</p>
    </>}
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
  const displayDate=(value:string)=>new Date(value+'T00:00:00').toLocaleDateString(undefined,{weekday:'long',day:'numeric',month:'short',year:'numeric'})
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
    if(!window.confirm('Save this punch correction?\n\nOriginal: '+editingEvent.occurred_at+'\nCorrected: '+editEventTime.replace('T',' ')+'\n\nThe change will be added to the audit history.'))return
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
        <button className="secondary-btn" onClick={()=>tab==='daily'?loadDaily():tab==='punches'?loadPunches():loadAnalytics()} disabled={loading||punchLoading||analyticsLoading}><RefreshCw size={14}/> Refresh</button>
      </div>
    </div>
    {error&&<div className="inline-error">{error}</div>}
    {notice&&<div className="report-notice">{notice}<button className="text-action" onClick={()=>setNotice('')}>Dismiss</button></div>}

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
          <button className="secondary-btn" onClick={()=>{setSearch('');setDepartmentFilter('all');setStatusFilter('all');setQuickFilter('all')}}>Reset filters</button>
        </div>
        <div className="table-wrap attendance-table-wrap">
          <table className="attendance-table attendance-management-table">
            <thead><tr><th>EMPLOYEE ID</th><th>EMPLOYEE NAME</th><th>DEPARTMENT</th><th>FIRST IN</th><th>LAST OUT</th><th>WORKED</th><th>REQUIRED</th><th>EXTRA</th><th>OVERTIME</th><th>STATUS</th><th>ACTIONS</th></tr></thead>
            {visibleRows.map(row=><tbody key={row.employee_id} className="attendance-row-group">
              <tr className={row.status==='short_hours'?'short-hours-row':''}>
                <td className="attendance-code">{row.employee_code}</td>
                <td><button className="attendance-employee-link" onClick={()=>onViewEmployee(row.employee_id)}>{row.full_name}</button></td>
                <td>{row.department||'Unassigned'}</td><td>{row.first_in?.slice(11,16)||'—'}</td>
                <td>{row.last_out?.slice(11,16)||(row.open_session?<span className="working-now">Working</span>:'—')}</td>
                <td className="numeric-cell">{hhmm(row.total_minutes)}</td><td className="numeric-cell">{hhmm(row.required_minutes)}</td>
                <td className={row.extra_minutes<0?'short-hours-value numeric-cell':'numeric-cell'}>{signedMinutes(row.extra_minutes)}</td>
                <td className="numeric-cell">{hhmm(Math.round(row.ot_hours*60))}</td>
                <td><span className={'attendance-status '+row.status}>{statusLabel(row.status)}</span></td>
                <td><button className="small-btn" onClick={()=>setExpandedEmployee(expandedEmployee===row.employee_id?null:row.employee_id)}>{expandedEmployee===row.employee_id?'Hide':'Details'}</button></td>
              </tr>
              {expandedEmployee===row.employee_id&&<tr className="attendance-detail-row"><td colSpan={11}>
                <div className="attendance-detail-grid">
                  <section><h3>Working sessions</h3>
                    {!row.sessions.length&&<p className="attendance-muted">No valid attendance sessions for this date.</p>}
                    {row.sessions.map((session,index)=><div className="attendance-session-card" key={row.employee_id+'-'+index}>
                      <div><strong>Session {index+1}</strong><small>{session.out_at?'Completed session':'Open session · OUT punch pending'}</small></div>
                      <span>{session.in_at.slice(11,16)} → {session.out_at?.slice(11,16)||'Not punched OUT'}</span><b>{session.out_at?hhmm(session.minutes):'In progress'}</b>
                    </div>)}
                  </section>
                  <section><h3>Day calculation</h3>
                    <div className="attendance-detail-facts">
                      <div><small>First IN</small><strong>{row.first_in?.slice(11,16)||'—'}</strong></div>
                      <div><small>Last OUT</small><strong>{row.last_out?.slice(11,16)||(row.open_session?'Pending':'—')}</strong></div>
                      <div><small>Working / required</small><strong>{hhmm(row.total_minutes)} / {hhmm(row.required_minutes)}</strong></div>
                      <div><small>Extra / shortage</small><strong className={row.extra_minutes<0?'short-hours-value':''}>{signedMinutes(row.extra_minutes)}</strong></div>
                      <div><small>Overtime</small><strong>{hhmm(Math.round(row.ot_hours*60))}</strong></div>
                      <div><small>Calendar</small><strong>{row.calendar_title||statusLabel(row.calendar_day_type)}</strong></div>
                    </div>
                  </section>
                  <section className="attendance-related-events"><h3>Related punch events</h3>
                    {dailyEvents.filter(event=>event.employee_id===row.employee_id).map(event=><div key={event.id}><span className={'punch-pill '+event.event_type.toLowerCase()}>{event.event_type}</span><strong>{event.occurred_at.slice(11,19)}</strong><small>{event.source}{event.is_voided?' · Voided':''}</small></div>)}
                    {!dailyEvents.some(event=>event.employee_id===row.employee_id)&&<p className="attendance-muted">No punch events recorded for this date.</p>}
                  </section>
                </div>
              </td></tr>}
            </tbody>)}
            {!data&&<tbody><tr><td colSpan={11} className="empty-cell">{loading?'Loading attendance…':'Attendance data is not available.'}</td></tr></tbody>}
            {data&&visibleRows.length===0&&<tbody><tr><td colSpan={11} className="empty-cell">No employees match the selected filters.</td></tr></tbody>}
          </table>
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
        <button className="secondary-btn punch-reset" onClick={()=>{setPunchStartDate(selectedDate);setPunchEndDate(selectedDate);setPunchTimeFrom('');setPunchTimeTo('');setPunchSearch('');setPunchDepartment('all');setPunchEventType('all');setPunchSource('all');setPunchStatus('all');setPunchSort('desc')}}>Reset filters</button>
      </div>
      <div className="table-wrap attendance-table-wrap"><table className="attendance-table punch-management-table">
        <thead><tr><th>DATE & TIME</th><th>EMPLOYEE</th><th>DEPARTMENT</th><th>EVENT</th><th>SOURCE</th><th>MATCH SCORE</th><th>RECORD STATUS</th><th>ADMIN ACTIONS</th></tr></thead>
        {punchEvents.map(event=><tbody key={event.id}>
          <tr className={event.is_voided?'voided-event-row':''}>
            <td><strong>{event.occurred_at.slice(0,10)}</strong><small>{event.occurred_at.slice(11,19)}</small></td>
            <td><strong>{event.full_name}</strong><small>{event.employee_code}</small></td><td>{event.department||'Unassigned'}</td>
            <td><span className={'punch-pill '+event.event_type.toLowerCase()}>{event.event_type}</span></td>
            <td>{event.source.replace(/_/g,' ')}</td><td>{event.confidence===null?'—':(event.confidence*100).toFixed(1)+'%'}</td>
            <td><span className={'punch-record-status '+(event.is_voided?'voided':'valid')}>{event.is_voided?'Voided':'Valid'}</span></td>
            <td className="punch-admin-actions">{!event.is_voided&&<button className="text-action" onClick={()=>openCorrection(event)}>Correct time</button>}{event.source==='admin_correction'&&<button className="text-action" onClick={()=>showCorrectionHistory(event.id)}>Audit history</button>}</td>
          </tr>
          {historyEventId===event.id&&<tr className="punch-audit-row"><td colSpan={8}>
            <div className="punch-audit-panel"><div><strong>Correction audit history</strong><button className="text-action" onClick={()=>setHistoryEventId(null)}>Close</button></div>
              {historyLoading?<p>Loading audit history…</p>:!correctionHistory.length?<p>No correction audit entries were found.</p>:correctionHistory.map((entry,index)=><article key={index}>
                <span>Corrected by {entry.actor} · {entry.created_at}</span><p><b>Original:</b> {entry.before.occurred_at||'—'} <b>Corrected:</b> {entry.after.occurred_at||'—'}</p><small>Reason: {entry.reason||'Not recorded'}</small>
              </article>)}
            </div>
          </td></tr>}
        </tbody>)}
        {punchLoading&&<tbody><tr><td colSpan={8} className="empty-cell">Loading punch records…</td></tr></tbody>}
        {!punchLoading&&punchEvents.length===0&&<tbody><tr><td colSpan={8} className="empty-cell">No punch events match these filters.</td></tr></tbody>}
      </table></div>
      <p className="attendance-table-footnote">Punch events are retained. Voided events are read-only, and administrator corrections require a reason and are recorded with the original value, corrected value, actor and timestamp.</p>
    </div>}

    {tab==='analytics'&&<div className="attendance-analytics-page">
      <div className="panel analytics-controls">
        <div><h2>Attendance analytics</h2><p>Trends and comparisons use the same daily attendance calculations as the attendance table.</p></div>
        <label>From<input className="date-input" type="date" max={todayString} value={analyticsStart} onChange={e=>setAnalyticsStart(e.target.value)}/></label>
        <label>To<input className="date-input" type="date" max={todayString} value={analyticsEnd} onChange={e=>setAnalyticsEnd(e.target.value)}/></label>
        <label>Department<select value={analyticsDepartment} onChange={e=>setAnalyticsDepartment(e.target.value)}><option value="all">All departments</option>{departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
      </div>
      {analyticsLoading&&!analytics?<div className="panel empty-cell">Calculating attendance trends…</div>:analytics&&<>
        <div className="analytics-kpi-grid">
          <article><span>Overall attendance</span><strong>{analytics.summary.attendance_percentage.toFixed(1)}%</strong><small>{analytics.summary.present_employee_days} present employee-days</small></article>
          <article><span>Scheduled employee-days</span><strong>{analytics.summary.scheduled_employee_days}</strong><small>{analytics.summary.active_employees} active employees</small></article>
          <article><span>Absences</span><strong>{analytics.summary.absent_employee_days}</strong><small>Scheduled days without a valid punch</small></article>
          <article><span>Short-hours days</span><strong>{analytics.summary.short_hours_employee_days}</strong><small>Below required working time</small></article>
          <article><span>Total overtime</span><strong>{hhmm(Math.round(analytics.summary.total_overtime_hours*60))}</strong><small>After company OT rounding</small></article>
        </div>
        <div className="analytics-chart-grid">
          <section className="panel analytics-chart-panel"><div className="attendance-panel-heading"><div><h2>Daily attendance trend</h2><p>Attendance percentage and absence count by day</p></div></div>
            {!analytics.daily.length?<p className="attendance-muted">No completed attendance days in this date range.</p>:<div className="daily-trend-list">{analytics.daily.map(day=><div className="daily-trend-row" key={day.work_date}>
              <span>{new Date(day.work_date+'T00:00:00').toLocaleDateString(undefined,{day:'numeric',month:'short'})}</span>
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
        <div className="dialog-info"><span>Original timestamp · retained in audit history</span><strong>{editingEvent.occurred_at}</strong></div>
        <label>Corrected local date and time<input type="datetime-local" value={editEventTime} onChange={e=>setEditEventTime(e.target.value)} required/></label>
        <div className="dialog-info"><span>New timestamp</span><strong>{editEventTime?editEventTime.replace('T',' '):'Choose a corrected timestamp'}</strong></div>
        <label>Reason for correction<textarea value={editReason} onChange={e=>setEditReason(e.target.value)} minLength={5} rows={3} required placeholder="Explain why this timestamp needs correction."/></label>
        <p className="field-hint">The IN/OUT event type cannot be changed when linked to a managed session. Saving requires confirmation and writes the original timestamp, corrected timestamp, administrator and correction time to the audit trail.</p>
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>setEditingEvent(null)} disabled={savingCorrection}>Cancel</button><button className="primary-btn" disabled={savingCorrection||editReason.trim().length<5}>{savingCorrection?'Saving…':'Review and save correction'}</button></div>
      </form>
    </Modal>}
  </section>
}

function FaceTerminal() {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream|null>(null)
  const terminalRootRef = useRef<HTMLElement|null>(null)
  const scanRequestedRef = useRef(false)
  const scanDeadlineRef = useRef(0)
  const companyName = sessionStorage.getItem('attendease_company_name') || 'Company workspace'
  const [cameraError,setCameraError] = useState('')
  const [cameraStatus,setCameraStatus] = useState<'starting'|'ready'|'permission'|'unavailable'>('starting')
  const [backendStatus,setBackendStatus] = useState<'checking'|'connected'|'offline'>('checking')
  const backendOnlineRef = useRef(false)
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
  const [fullscreenMode,setFullscreenMode] = useState(false)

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
        setBackendStatus('connected')
      }catch{
        if(!active)return
        backendOnlineRef.current=false
        setBackendStatus('offline')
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
            setMessage('Attendance service is offline. No punch can be recorded until the connection returns.')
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
                const capturedAt = result.observed_at || ''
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
                const punchTime = result.occurred_at.replace('T',' ').slice(11,16)
                const punchDateTime = result.occurred_at.replace('T',' ')
                setLastPunch({type:result.event_type,time:result.occurred_at})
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
          const failure = describePunchFailure(error)
          if(failure.connectionLost) {
            backendOnlineRef.current = false
            setBackendStatus('offline')
            setServiceState('offline')
          } else {
            // Recognition model/service failures do not necessarily mean the
            // API or database connection is down.
            setServiceState('ready')
          }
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

  const stateLabel = backendStatus==='offline' ? 'BACKEND OFFLINE'
    : cameraStatus==='permission' ? 'CAMERA PERMISSION NEEDED'
    : cameraStatus==='unavailable' ? 'CAMERA UNAVAILABLE'
    : serviceState==='recognizing' ? 'VERIFYING EMPLOYEE'
    : serviceState==='locked' ? 'PUNCH COMPLETE · WAITING TO REARM'
    : serviceState==='ready' ? 'READY FOR EMPLOYEE' : 'STARTING'
  const cameraLabel = cameraStatus==='ready' ? 'Camera ready'
    : cameraStatus==='permission' ? 'Permission needed'
    : cameraStatus==='unavailable' ? 'Camera unavailable' : 'Starting camera'
  const backendLabel = backendStatus==='connected' ? 'Backend connected'
    : backendStatus==='offline' ? 'Backend offline' : 'Checking backend'
  const dateLabel = currentTime.toLocaleDateString('en-IN',{weekday:'long',day:'numeric',month:'long',year:'numeric',timeZone:'Asia/Kolkata'})
  const timeLabel = currentTime.toLocaleTimeString('en-IN',{hour:'2-digit',minute:'2-digit',second:'2-digit',timeZone:'Asia/Kolkata'})
  const isCameraReady = cameraStatus==='ready'
  const terminalUnavailable = !isCameraReady || backendStatus==='offline'

  return <section ref={terminalRootRef} className={fullscreenMode?'terminal-page terminal-fullscreen-mode':'terminal-page'}>
    <header className="terminal-header">
      <div className="terminal-brand">
        <div className="terminal-brand-mark"><ScanFace size={25}/></div>
        <div><strong>AtendEase</strong><span>FACE ATTENDANCE TERMINAL</span></div>
      </div>
      <div className="terminal-header-actions">
        <div className="terminal-clock"><strong>{timeLabel}</strong><span>{dateLabel}</span></div>
        <button className="secondary-btn terminal-fullscreen-toggle" onClick={toggleFullscreen}>
          {fullscreenMode?<Minimize2 size={16}/>:<Maximize2 size={16}/>}
          {fullscreenMode?'Exit full screen':'Full screen'}
        </button>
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
            <button className="secondary-btn" onClick={retryCamera} disabled={cameraStatus==='starting'}>
              <RefreshCw size={14}/> Retry camera
            </button>
          </div>}
        {backendStatus==='offline'&&<div className="terminal-offline-note"><WifiOff size={15}/> Attendance is paused until the backend reconnects. No automatic punch retry is being sent.</div>}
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
              <strong>{backendStatus==='offline'?'Attendance service offline':!isCameraReady?'Camera is not ready':recognitionStep==='multiple'?'Please scan one person at a time':recognitionStep==='unknown'?'Employee not recognized':recognitionStep==='recognizing'?'Verifying your identity':recognitionStep==='face_detected'?'Face detected':'Ready when you are'}</strong>
              <p>{backendStatus==='offline'?'Please wait for the attendance service to reconnect.':!isCameraReady?'Use the camera recovery option to restore the preview.':recognitionStep==='multiple'?'Only one employee should stand in front of the camera.':recognitionStep==='unknown'?'Please try again with your face clearly visible. Contact an administrator if recognition keeps failing.':recognitionStep==='recognizing'?'Keep your face visible while the terminal verifies your identity.':recognitionStep==='face_detected'?'Keep looking straight at the camera.':'Step in front of the camera to begin your attendance scan.'}</p>
            </div>}

        {manualScanButtonEnabled&&<button className="primary-btn terminal-scan-button" disabled={!scanArmed||scanInProgress||terminalUnavailable} onClick={startManualScan}>
          <ScanFace size={19}/>{scanInProgress?'Scanning employee…':scanArmed?'Scan employee':'Waiting for camera area to clear'}
        </button>}
        {fullscreenMode&&<button className="secondary-btn terminal-exit-fullscreen" onClick={toggleFullscreen}><Minimize2 size={15}/> Exit full screen</button>}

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
function AdminLogin({onLogin}:{onLogin:(token:string)=>void}) {
  const [username,setUsername]=useState('')
  const [password,setPassword]=useState('')
  const [error,setError]=useState('')
  const [busy,setBusy]=useState(false)
  const [registering,setRegistering]=useState(false)
  const [developerMode,setDeveloperMode]=useState(false)
  const [company,setCompany]=useState('')
  const [role,setRole]=useState<'admin'|'terminal'>('admin')
  const [registrationOpen,setRegistrationOpen]=useState(false)
  useEffect(()=>{authApi.bootstrap().then(x=>setRegistrationOpen(x.registration_open)).catch(()=>{})},[])
  async function submit(e:FormEvent) {
    e.preventDefault();setBusy(true);setError('')
    try {
      if(developerMode){const data=await developerApi.login(username,password);sessionStorage.setItem('attendease_admin_token',data.access_token);sessionStorage.setItem('attendease_admin_username',data.username);sessionStorage.setItem('attendease_admin_role','developer');onLogin(data.access_token);return}
      if(registering){await authApi.register({company_name:company,username,role,password});setRegistering(false);setRegistrationOpen(false);setError('Account created. Please sign in.');return}
      const result=await adminApi.login(username,password)
      sessionStorage.setItem('attendease_admin_token',result.access_token)
      sessionStorage.setItem('attendease_admin_username',result.username)
      sessionStorage.setItem('attendease_admin_role',result.role)
      sessionStorage.setItem('attendease_company_name',result.company_name || '')
      onLogin(result.access_token)
    } catch(err) {setError(err instanceof Error?err.message:'Login failed')}
    finally {setBusy(false)}
  }
  return <div className="auth-screen"><form className="auth-card" onSubmit={submit}>
    <div className="brand-mark auth-mark"><ScanFace size={25}/></div>
    <div className="eyebrow">ATTENDEASE · PHASE 16</div><h1>{registering?'Register company account':developerMode?'Developer sign in':'Sign in'}</h1>
    <p>{registering?'Create an account for your company. The first account must be Admin.':developerMode?'Authorized developer access.':'Sign in with your company account.'}</p>
    {registering&&<><label>Company name<input value={company} onChange={e=>setCompany(e.target.value)} required/></label><label>Role<select value={role} onChange={e=>setRole(e.target.value as 'admin'|'terminal')}><option value="admin">Admin</option><option value="terminal" disabled>Terminal (create from company Settings)</option></select></label></>}
    <label>Username<input autoComplete="username" value={username} onChange={e=>setUsername(e.target.value)} required/></label>
    <label>Password<input type="password" autoComplete="current-password" value={password} onChange={e=>setPassword(e.target.value)} required/></label>
    {error&&<div className="inline-error">{error}</div>}
    <button className="primary-btn auth-submit" disabled={busy}>{busy?(registering?'Registering…':'Signing in…'):(registering?'Create account':'Sign in securely')}</button>
    {!registering&&!developerMode&&<button type="button" className="secondary-btn" onClick={()=>{setError('');setRole('admin');setRegistering(true)}}>Register a new company</button>}
    {!registering&&<button type="button" className="text-action" onClick={()=>{setDeveloperMode(!developerMode);setError('')}}>{developerMode?'Company sign in':'Developer sign in'}</button>}
    {registering&&<button type="button" className="text-action" onClick={()=>setRegistering(false)}>Back to sign in</button>}
  </form></div>
}

function DeveloperOverview({onLogout}:{onLogout:()=>void}) {
  const [tab,setTab]=useState<'Overview'|'Companies'|'Plans'|'Audit'|'System'>('Overview')
  const [data,setData]=useState<DeveloperOverviewData|null>(null)
  const [plans,setPlans]=useState<SubscriptionPlan[]>([])
  const [audit,setAudit]=useState<any[]>([])
  const [system,setSystem]=useState<any>(null)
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
  const [companyDialog,setCompanyDialog]=useState<{company:DeveloperCompany;kind:'rename'|'expiry'}|null>(null)
  const [companyDialogValue,setCompanyDialogValue]=useState('')
  const [companyConfirm,setCompanyConfirm]=useState<DeveloperCompany|null>(null)
  const [savingCompany,setSavingCompany]=useState(false)
  const tabs:('Overview'|'Companies'|'Plans'|'Audit'|'System')[]=['Overview','Companies','Plans','Audit','System']
  async function loadAll(){
    setLoading(true);setError('')
    try{const [o,p,a,s]=await Promise.all([developerApi.overview(),developerApi.plans(),developerApi.audit(),developerApi.system()]);setData(o);setPlans(p);setAudit(a);setSystem(s)}
    catch(e){setError(e instanceof Error?e.message:'Could not load platform data')}finally{setLoading(false)}
  }
  useEffect(()=>{loadAll()},[])
  const companies=(data?.companies||[]).filter(c=>(c.company_name+' '+c.company_id).toLowerCase().includes(search.toLowerCase()))
  const bytes=(n:number)=>n<1048576?`${(n/1024).toFixed(1)} KB`:`${(n/1048576).toFixed(1)} MB`
  async function status(c:DeveloperCompany){
    setCompanyConfirm(c)
  }
  async function confirmCompanyStatus(){
    if(!companyConfirm)return
    const c=companyConfirm
    const active=!c.is_active
    try{
      await developerApi.updateCompany(c.company_id,{is_active:active})
      setCompanyConfirm(null)
      setNotice(`Company ${active?'activated':'suspended'}.`)
      await loadAll()
    }catch(e){setError(e instanceof Error?e.message:'Could not update company')}
  }
  function rename(c:DeveloperCompany){
    setCompanyDialog({company:c,kind:'rename'})
    setCompanyDialogValue(c.company_name)
  }
  async function assignPlan(c:DeveloperCompany,value:string){
    try{await developerApi.updateCompany(c.company_id,{plan_id:value?Number(value):null});setNotice('Subscription limits updated.');await loadAll()}
    catch(e){setError(e instanceof Error?e.message:'Could not assign plan')}
  }
  function setExpiry(c:DeveloperCompany){
    const current=c.subscription_expires_at?new Date(c.subscription_expires_at).toISOString().slice(0,10):''
    setCompanyDialog({company:c,kind:'expiry'})
    setCompanyDialogValue(current)
  }
  async function saveCompanyDialog(e:FormEvent){
    e.preventDefault()
    if(!companyDialog)return
    const {company,kind}=companyDialog
    if(kind==='rename'&&!companyDialogValue.trim()){setError('Company name is required.');return}
    if(kind==='expiry'&&companyDialogValue&&!/^\\d{4}-\\d{2}-\\d{2}$/.test(companyDialogValue)){setError('Enter the date as YYYY-MM-DD.');return}
    setSavingCompany(true);setError('')
    try{
      const payload=kind==='rename'
        ? {name:companyDialogValue.trim()}
        : {subscription_expires_at:companyDialogValue?companyDialogValue+'T23:59:59':null}
      await developerApi.updateCompany(company.company_id,payload)
      setCompanyDialog(null)
      setNotice(kind==='rename'?'Company name updated.':'Subscription expiry updated.')
      await loadAll()
    }catch(e){setError(e instanceof Error?e.message:'Could not update company')}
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
    <aside className="dev-sidebar"><div className="dev-brand">AttendEase<small>Developer console · Phase 16</small></div>{tabs.map(t=><button key={t} className={`dev-nav ${tab===t?'active':''}`} onClick={()=>setTab(t)}>{t}</button>)}<div style={{marginTop:'auto'}}><button className="logout-btn" onClick={onLogout}>Sign out</button></div></aside>
    <main className="dev-main">
      <header className="dev-top"><span>Platform administration / {tab}</span><button className="secondary-btn" onClick={loadAll} disabled={loading}><RefreshCw size={14}/> Refresh</button></header>
      <div className="dev-title"><div className="eyebrow">ATTENDEASE PLATFORM OPERATIONS</div><h1>{tab==='Overview'?'Developer dashboard':tab}</h1><p>Manage tenant workspaces, subscriptions, usage and platform health.</p></div>
      {error&&<div className="dev-alert">{error}</div>}{notice&&<div className="report-notice">{notice}</div>}
      {tab==='Overview'&&<><div className="dev-kpis">
        {[{label:'Companies',value:data?.company_count},{label:'Active companies',value:data?.active_company_count},{label:'Suspended',value:data?.suspended_company_count},{label:'Accounts',value:data?.account_count},{label:'Employees',value:data?.employee_count},{label:'Active employees',value:data?.active_employee_count},{label:'Punch events',value:data?.punch_event_count},{label:'Enrollment storage',value:bytes(data?.storage_bytes||0)}].map(x=><div className="dev-kpi" key={x.label}><span>{x.label}</span><strong>{x.value??'—'}</strong></div>)}
      </div><div className="dev-panel"><h2>Company usage</h2><p className="dev-muted">Cross-company totals. Biometric images and face templates are never displayed in the dashboard.</p><div className="dev-table"><table><thead><tr><th>Company</th><th>Status</th><th>Plan</th><th>Employees</th><th>Accounts</th><th>Punch events</th></tr></thead><tbody>{(data?.companies||[]).slice(0,10).map(c=><tr key={c.company_id}><td><strong>{c.company_name}</strong><small>ID {c.company_id}</small></td><td><span className={`dev-pill ${c.is_active?'':'off'}`}>{c.is_active?'Active':'Suspended'}</span></td><td>{c.plan_name}</td><td>{c.active_employees}/{c.max_employees}</td><td>{c.accounts}</td><td>{c.punch_events}</td></tr>)}</tbody></table></div></div></>}
      {tab==='Companies'&&<div className="dev-panel"><h2>Company management</h2><p className="dev-muted">Rename workspaces, activate or suspend access, and assign subscription plans. Plan limits are enforced by the API.</p><input className="date-input dev-search" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search company name or ID"/><div className="dev-table"><table><thead><tr><th>Company</th><th>Status</th><th>Plan</th><th>Employees</th><th>Admins</th><th>Storage</th><th>Subscription expiry</th><th>Actions</th></tr></thead><tbody>{companies.map(c=><tr key={c.company_id}><td><strong>{c.company_name}</strong><small>Created {c.created_at?new Date(c.created_at).toLocaleDateString():'—'}</small></td><td><span className={`dev-pill ${c.is_active?'':'off'}`}>{c.is_active?'Active':'Suspended'}</span></td><td><select value={c.plan_id??''} onChange={e=>assignPlan(c,e.target.value)}><option value="">Custom</option>{plans.filter(p=>p.is_active).map(p=><option key={p.id} value={p.id}>{p.name}</option>)}</select></td><td>{c.active_employees}/{c.max_employees}</td><td>{c.admins}/{c.max_admins}</td><td>{c.storage_mb.toFixed(1)}/{c.storage_limit_mb} MB</td><td>{c.subscription_expires_at?new Date(c.subscription_expires_at).toLocaleDateString():'No expiry'}</td><td><div className="dev-actions"><button className="secondary-btn" onClick={()=>rename(c)}>Rename</button><button className="secondary-btn" onClick={()=>setExpiry(c)}>Set expiry</button><button className="small-btn" onClick={()=>status(c)}>{c.is_active?'Suspend':'Activate'}</button></div></td></tr>)}</tbody></table></div></div>}
      {tab==='Plans'&&<><div className="dev-panel"><h2>Create subscription plan</h2><p className="dev-muted">Prices and entitlements are metadata only; billing and payment collection are not connected in this phase.</p><form className="dev-form" onSubmit={savePlan}>
        <label>Plan name<input value={planName} onChange={e=>setPlanName(e.target.value)} required minLength={2}/></label><label>Monthly price (₹)<input type="number" min="0" value={monthly} onChange={e=>setMonthly(e.target.value)} required/></label><label>Annual price (₹)<input type="number" min="0" value={annual} onChange={e=>setAnnual(e.target.value)} required/></label><label>Max employees<input type="number" min="1" value={maxEmployees} onChange={e=>setMaxEmployees(e.target.value)} required/></label><label>Max admins<input type="number" min="1" value={maxAdmins} onChange={e=>setMaxAdmins(e.target.value)} required/></label><label>Storage limit (MB)<input type="number" min="1" value={storage} onChange={e=>setStorage(e.target.value)} required/></label><button className="primary-btn">Create plan</button>
      </form></div><div className="dev-panel"><h2>Subscription plans</h2><div className="dev-table"><table><thead><tr><th>Plan</th><th>Monthly</th><th>Annual</th><th>Employees</th><th>Admins</th><th>Storage</th><th>Status</th><th></th></tr></thead><tbody>{plans.map(p=><tr key={p.id}><td><strong>{p.name}</strong></td><td>₹{p.monthly_price.toLocaleString('en-IN')}</td><td>₹{p.annual_price.toLocaleString('en-IN')}</td><td>{p.max_employees}</td><td>{p.max_admins}</td><td>{p.storage_limit_mb} MB</td><td><span className={`dev-pill ${p.is_active?'':'off'}`}>{p.is_active?'Active':'Disabled'}</span></td><td><button className="secondary-btn" onClick={()=>togglePlan(p)}>{p.is_active?'Disable':'Enable'}</button></td></tr>)}</tbody></table></div></div></>}
      {tab==='Audit'&&<div className="dev-panel"><h2>Developer audit log</h2><p className="dev-muted">Authentication outcomes and developer changes to company and plan configuration.</p><div className="dev-table"><table><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Entity</th><th>Details</th></tr></thead><tbody>{audit.map(x=><tr key={x.id}><td>{new Date(x.created_at).toLocaleString()}</td><td>{x.actor_username}</td><td>{x.action}</td><td>{x.entity_type} · {x.entity_id||'—'}</td><td><small>{x.details||'—'}</small></td></tr>)}</tbody></table></div>{!audit.length&&<p className="dev-muted">No developer audit events yet.</p>}</div>}
      {tab==='System'&&<div className="dev-grid"><div className="dev-panel"><h2>Service health</h2>{[['API',system?.api],['Database',system?.database],['Version',system?.app_version],['Database engine',system?.database_dialect],['Python',system?.python_version],['Private storage path',system?.private_storage_path_exists?'Available':'Missing'],['YuNet model',system?.face_models?.yunet?'Available':'Missing'],['SFace model',system?.face_models?.sface?'Available':'Missing']].map(([k,v])=><div className="system-line" key={String(k)}><span>{k}</span><strong>{v??'—'}</strong></div>)}</div><div className="dev-panel"><h2>Disk usage</h2><p className="dev-muted">Filesystem metrics for private data volume or app directory.</p><strong>{system?.disk?.free_bytes?bytes(system.disk.free_bytes)+' free':'—'}</strong><div className="dev-pre">{system?.disk?JSON.stringify(system.disk,null,2):'No disk data available'}</div></div></div>}
      <div className="dev-footer">AttendEase · Developer console · Phase 16</div>
    </main>
    {companyDialog&&<Modal title={companyDialog.kind==='rename'?'Rename company':'Set subscription expiry'} subtitle={companyDialog.company.company_name} onClose={()=>!savingCompany&&setCompanyDialog(null)}>
      <form className="dialog-form" onSubmit={saveCompanyDialog}>
        <label>{companyDialog.kind==='rename'?'Company name':'Expiry date'}
          <input
            type={companyDialog.kind==='rename'?'text':'date'}
            value={companyDialogValue}
            onChange={e=>setCompanyDialogValue(e.target.value)}
            required={companyDialog.kind==='rename'}
          />
        </label>
        {companyDialog.kind==='expiry'&&<p className="field-hint">Leave the date empty to remove the expiry. Otherwise, access remains valid through the selected local date.</p>}
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>setCompanyDialog(null)} disabled={savingCompany}>Cancel</button><button className="primary-btn" disabled={savingCompany}>{savingCompany?'Saving…':'Save changes'}</button></div>
      </form>
    </Modal>}
    {companyConfirm&&<Modal title={companyConfirm.is_active?'Suspend company?':'Activate company?'} subtitle={companyConfirm.company_name} onClose={()=>setCompanyConfirm(null)}>
      <p className="dialog-copy">{companyConfirm.is_active?'All company users will be blocked from signing in until the workspace is reactivated. Existing attendance history will be retained.':'Company users will be allowed to sign in again, subject to subscription expiry and limits.'}</p>
      <div className="form-actions"><button className="secondary-btn" onClick={()=>setCompanyConfirm(null)}>Cancel</button><button className="primary-btn danger-btn" onClick={confirmCompanyStatus}>{companyConfirm.is_active?'Suspend workspace':'Activate workspace'}</button></div>
    </Modal>}
  </div>
}

function SessionReviewPage() {
  type PendingRow = Awaited<ReturnType<typeof adminApi.pendingPunches>>['pending_punches'][number]
  type StaleRow = Awaited<ReturnType<typeof adminApi.staleSessions>>['sessions'][number]
  const [pendingRows,setPendingRows]=useState<PendingRow[]>([])
  const [staleRows,setStaleRows]=useState<StaleRow[]>([])
  const [threshold,setThreshold]=useState(20)
  const [loading,setLoading]=useState(false)
  const [saving,setSaving]=useState(false)
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')
  const [pendingDialog,setPendingDialog]=useState<{row:PendingRow;action:'close_previous_and_start_new'|'use_pending_as_previous_out'}|null>(null)
  const [previousOutAt,setPreviousOutAt]=useState('')
  const [pendingReason,setPendingReason]=useState('')
  const [staleDialog,setStaleDialog]=useState<{row:StaleRow;action:'record_out'|'void_in'}|null>(null)
  const [staleOutAt,setStaleOutAt]=useState('')
  const [staleReason,setStaleReason]=useState('')
  const [confirmVoid,setConfirmVoid]=useState(false)

  async function load(){
    setLoading(true);setError('')
    try{
      const [pending,stale]=await Promise.all([adminApi.pendingPunches(),adminApi.staleSessions()])
      setPendingRows(pending.pending_punches)
      setStaleRows(stale.sessions)
      setThreshold(stale.threshold_hours)
    }catch(e){setError(e instanceof Error?e.message:'Could not load attendance review')}
    finally{setLoading(false)}
  }
  useEffect(()=>{load()},[])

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

  function openStale(row:StaleRow,action:'record_out'|'void_in'){
    setStaleOutAt('')
    setStaleReason('')
    setConfirmVoid(false)
    setStaleDialog({row,action})
  }
  async function submitStale(e:FormEvent){
    e.preventDefault()
    if(!staleDialog)return
    if(!staleReason.trim()||staleReason.trim().length<5){setError('Enter a review reason of at least 5 characters.');return}
    if(staleDialog.action==='record_out'&&!staleOutAt){setError('Enter the actual missing OUT time.');return}
    if(staleDialog.action==='void_in'&&!confirmVoid){setError('Confirm that this IN punch is incorrect before voiding it.');return}
    setSaving(true);setError('')
    try{
      await adminApi.resolveStaleSession(staleDialog.row.id,{
        action:staleDialog.action,
        occurred_at:staleDialog.action==='record_out'?staleOutAt+':00':undefined,
        reason:staleReason.trim(),
      })
      setStaleDialog(null)
      setNotice(staleDialog.action==='record_out'?'Missing OUT recorded.':'Original IN marked void.')
      await load()
    }catch(e){setError(e instanceof Error?e.message:'Could not resolve session')}
    finally{setSaving(false)}
  }

  const staleWithoutPending=staleRows.filter(row=>!pendingRows.some(p=>p.session_id===row.id))
  return <section className="page-stack">
    <div className="page-heading"><div><div className="eyebrow">ATTENDANCE EXCEPTIONS</div><h1>Pending punch review</h1><p>Approve late punches using the actual recorded scan time. Choose how the captured time should be applied to the attendance sessions.</p></div><button className="secondary-btn" onClick={load} disabled={loading}><RefreshCw size={14}/> Refresh</button></div>
    {error&&<div className="notice error-notice"><AlertCircle size={16}/><span>{error}</span></div>}
    {notice&&<div className="notice success-notice"><CheckCircle2 size={16}/><span>{notice}</span></div>}
    <div className="stats-grid">
      <Stat icon={<AlertCircle size={20}/>} label="Pending punch approvals" value={String(pendingRows.length)} note="New scans waiting for Admin" tone="amber"/>
      <Stat icon={<Clock3 size={20}/>} label="Stale sessions" value={String(staleRows.length)} note={`Review threshold: ${threshold} hours`} tone="violet"/>
    </div>
    <div className="panel attendance-panel">
      <div className="panel-heading"><div><h2>New punches awaiting approval</h2><p>Each captured scan stores its original timestamp. It is not added to attendance totals until you approve it.</p></div><span className="event-count">{pendingRows.length} pending</span></div>
      <div className="table-wrap"><table className="attendance-table review-table"><thead><tr><th>Employee</th><th>Original IN</th><th>Scan captured at</th><th>Open session age</th><th>Actions</th></tr></thead><tbody>
        {pendingRows.map(row=><tr key={row.id}>
          <td><strong>{row.full_name}</strong><small>{row.employee_code}</small></td>
          <td>{row.session_started_at}</td><td><strong>{row.captured_at}</strong><small>Recognition: {(row.confidence*100).toFixed(1)}%</small></td>
          <td><span className="attendance-status absent">{row.session_age_hours.toFixed(1)} hours</span></td>
          <td><div className="review-actions">
            <button className="primary-btn" onClick={()=>openPending(row,'close_previous_and_start_new')}>Enter missed OUT + start new day</button>
            <button className="secondary-btn" onClick={()=>openPending(row,'use_pending_as_previous_out')}>Use captured time as previous OUT</button>
          </div></td>
        </tr>)}
        {!pendingRows.length&&<tr><td colSpan={5} className="empty-cell">{loading?'Loading pending punches…':'No new punches are waiting for approval.'}</td></tr>}
      </tbody></table></div>
    </div>
    <div className="panel attendance-panel">
      <div className="panel-heading"><div><h2>Stale sessions without a pending scan</h2><p>These sessions crossed the review threshold but do not yet have a new captured punch to classify.</p></div><span className="event-count">{staleWithoutPending.length} sessions</span></div>
      <div className="table-wrap"><table className="attendance-table"><thead><tr><th>Employee</th><th>Original IN</th><th>Open for</th><th>Recent activity</th><th>Actions</th></tr></thead><tbody>
        {staleWithoutPending.map(row=><tr key={row.id}>
          <td><strong>{row.full_name}</strong><small>{row.employee_code}</small></td><td>{row.started_at}</td><td><span className="attendance-status absent">{row.age_hours.toFixed(1)} hours</span></td>
          <td>{row.recent_activity.length?row.recent_activity.map(x=><small key={x.id}>{x.event_type} · {x.occurred_at} · {x.source}</small>):'No later punch events'}</td>
          <td><div className="review-actions"><button className="secondary-btn" onClick={()=>openStale(row,'record_out')}>Record missing OUT</button><button className="text-btn danger" onClick={()=>openStale(row,'void_in')}>Void IN</button></div></td>
        </tr>)}
        {!staleWithoutPending.length&&<tr><td colSpan={5} className="empty-cell">{loading?'Loading stale sessions…':'No unreviewed stale sessions.'}</td></tr>}
      </tbody></table></div>
    </div>
    <p className="attendance-disclaimer">Phase 16 approvals never guess an OUT time. Every decision requires a reason and is written to the company audit trail.</p>

    {pendingDialog&&<Modal
      title={pendingDialog.action==='close_previous_and_start_new'?'Close previous session and start new day':'Use captured scan as previous OUT'}
      subtitle={`${pendingDialog.row.full_name} · ${pendingDialog.row.employee_code}`}
      onClose={()=>!saving&&setPendingDialog(null)}
    >
      <form className="dialog-form" onSubmit={submitPending}>
        <div className="dialog-info"><span>Original IN</span><strong>{pendingDialog.row.session_started_at}</strong></div>
        <div className="dialog-info"><span>New scan captured (locked by server)</span><strong>{pendingDialog.row.captured_at}</strong></div>
        {pendingDialog.action==='close_previous_and_start_new'
          ? <label>Actual missing OUT date and time<input type="datetime-local" required value={previousOutAt} onChange={e=>setPreviousOutAt(e.target.value)}/><small>The captured scan will automatically become the next day's IN at its original timestamp.</small></label>
          : <div className="notice warning-notice"><Clock3 size={16}/><span>The captured scan time itself will be recorded as the previous session's OUT. No new IN will be created.</span></div>}
        <label>Approval reason<textarea rows={3} minLength={5} required value={pendingReason} onChange={e=>setPendingReason(e.target.value)} placeholder="Record the employee's explanation and your approval reason."/></label>
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>setPendingDialog(null)} disabled={saving}>Cancel</button><button className="primary-btn" disabled={saving}>{saving?'Saving approval…':'Approve and apply'}</button></div>
      </form>
    </Modal>}

    {staleDialog&&<Modal
      title={staleDialog.action==='record_out'?'Record missed OUT':'Void erroneous IN'}
      subtitle={`${staleDialog.row.full_name} · ${staleDialog.row.employee_code}`}
      onClose={()=>!saving&&setStaleDialog(null)}
    >
      <form className="dialog-form" onSubmit={submitStale}>
        <div className="dialog-info"><span>Original IN</span><strong>{staleDialog.row.started_at}</strong></div>
        {staleDialog.action==='record_out'
          ? <label>Actual OUT date and time<input type="datetime-local" required value={staleOutAt} onChange={e=>setStaleOutAt(e.target.value)}/></label>
          : <label className="check-field"><input type="checkbox" checked={confirmVoid} onChange={e=>setConfirmVoid(e.target.checked)}/> I confirm this original IN punch is erroneous.</label>}
        <label>Reason<textarea rows={3} required minLength={5} value={staleReason} onChange={e=>setStaleReason(e.target.value)} placeholder="Required audit reason"/></label>
        <div className="form-actions"><button type="button" className="secondary-btn" onClick={()=>setStaleDialog(null)} disabled={saving}>Cancel</button><button className="primary-btn" disabled={saving}>{saving?'Saving…':'Save review decision'}</button></div>
      </form>
    </Modal>}
  </section>
}

function AdminSettingsPage() {
  const weekdayNames=['Monday','Tuesday','Wednesday','Thursday','Friday','Saturday','Sunday']
  const today=new Date()
  const todayIso=[today.getFullYear(),String(today.getMonth()+1).padStart(2,'0'),String(today.getDate()).padStart(2,'0')].join('-')
  const [tab,setTab]=useState<'company'|'shifts'|'calendar'|'attendance'|'accounts'>('company')
  const [busy,setBusy]=useState(false)
  const [loading,setLoading]=useState(true)
  const [error,setError]=useState('')
  const [notice,setNotice]=useState('')
  const [company,setCompany]=useState<CompanySettings|null>(null)
  const [companyName,setCompanyName]=useState('')
  const [accounts,setAccounts]=useState<ManagedAccount[]>([])
  const [shifts,setShifts]=useState<ShiftRule[]>([])
  const [assignments,setAssignments]=useState<ShiftAssignment[]>([])
  const [employees,setEmployees]=useState<Employee[]>([])
  const [departments,setDepartments]=useState<Department[]>([])
  const [weekly,setWeekly]=useState<WeeklyScheduleDay[]>(weekdayNames.map((_,weekday)=>({weekday,day_type:'working_day'})))
  const [annualHolidays,setAnnualHolidays]=useState<AnnualHoliday[]>([])
  const [calendarRows,setCalendarRows]=useState<CalendarPreviewEntry[]>([])
  const [month,setMonth]=useState(todayIso.slice(0,7))
  const [settings,setSettings]=useState<AttendanceSettings|null>(null)
  const [settingsEffectiveFrom,setSettingsEffectiveFrom]=useState(todayIso)
  const [revisions,setRevisions]=useState<{id:number;effective_from:string;created_by:string}[]>([])
  const [username,setUsername]=useState('')
  const [currentPassword,setCurrentPassword]=useState('')
  const [newPassword,setNewPassword]=useState('')
  const [confirmNewPassword,setConfirmNewPassword]=useState('')
  const [registerUsername,setRegisterUsername]=useState('')
  const [registerPassword,setRegisterPassword]=useState('')
  const [confirmRegisterPassword,setConfirmRegisterPassword]=useState('')
  const [registerRole,setRegisterRole]=useState<'admin'|'terminal'>('terminal')
  const [shiftName,setShiftName]=useState('')
  const [shiftHours,setShiftHours]=useState(8)
  const [shiftStart,setShiftStart]=useState('09:00')
  const [shiftEnd,setShiftEnd]=useState('18:00')
  const [shiftGrace,setShiftGrace]=useState(0)
  const [shiftDefault,setShiftDefault]=useState(false)
  const [shiftActive,setShiftActive]=useState(true)
  const [editingShift,setEditingShift]=useState<number|null>(null)
  const [selectedShift,setSelectedShift]=useState('')
  const [selectedEmployees,setSelectedEmployees]=useState<number[]>([])
  const [assignDepartment,setAssignDepartment]=useState('')
  const [assignmentEffectiveFrom,setAssignmentEffectiveFrom]=useState(todayIso)
  const [assignmentReason,setAssignmentReason]=useState('Shift assignment')
  const [scheduleEffectiveFrom,setScheduleEffectiveFrom]=useState(todayIso)
  const [weeklyPreviewOpen,setWeeklyPreviewOpen]=useState(false)
  const [holidayTitle,setHolidayTitle]=useState('')
  const [holidayMonth,setHolidayMonth]=useState('1')
  const [holidayDay,setHolidayDay]=useState('1')
  const [holidayEffectiveFrom,setHolidayEffectiveFrom]=useState(todayIso)
  const [editingHoliday,setEditingHoliday]=useState<AnnualHoliday|null>(null)
  const [calendarDate,setCalendarDate]=useState(todayIso)
  const [calendarTitle,setCalendarTitle]=useState('')
  const [calendarKind,setCalendarKind]=useState('holiday')
  const [editingCalendar,setEditingCalendar]=useState<CalendarPreviewEntry|null>(null)

  async function loadAll() {
    setLoading(true);setError('')
    try {
      const [co,ac,sh,as,ws,hs,st,rev,emp,dep,cal] = await Promise.all([
        configurationApi.company(),configurationApi.accounts(),configurationApi.shifts(),
        configurationApi.shiftAssignments(),configurationApi.weeklySchedule(),
        configurationApi.annualHolidays(),settingsApi.get(),configurationApi.settingsRevisions(),
        api.employees({includeInactive:true}),api.departments(),
        configurationApi.calendarPreview(Number(month.slice(0,4)),Number(month.slice(5,7))),
      ])
      setCompany(co);setCompanyName(co.name);setAccounts(ac);setShifts(sh);setAssignments(as)
      setWeekly(ws.schedule);setAnnualHolidays(hs);setSettings(st);setSettingsEffectiveFrom(st.effective_from||todayIso)
      setRevisions(rev);setEmployees(emp);setDepartments(dep);setCalendarRows(cal)
      const current=ac.find(item=>item.is_current)
      setUsername(current?.username||sessionStorage.getItem('attendease_admin_username')||'')
      if(!selectedShift&&sh.length)setSelectedShift(String(sh.find(item=>item.is_active)?.id||sh[0].id))
    } catch(e) {
      setError(e instanceof Error?e.message:'Could not load settings data')
    } finally {setLoading(false)}
  }
  async function loadCalendar(nextMonth=month) {
    try {
      const rows=await configurationApi.calendarPreview(Number(nextMonth.slice(0,4)),Number(nextMonth.slice(5,7)))
      setCalendarRows(rows)
    } catch(e) {setError(e instanceof Error?e.message:'Could not load company calendar')}
  }
  useEffect(()=>{void loadAll()},[])
  useEffect(()=>{void loadCalendar(month)},[month])

  function runAction(action:()=>Promise<unknown>,success:string,after?:()=>Promise<void>) {
    setBusy(true);setError('');setNotice('')
    action().then(async()=>{setNotice(success);if(after)await after()})
      .catch(e=>setError(e instanceof Error?e.message:'The settings change could not be saved'))
      .finally(()=>setBusy(false))
  }
  async function saveCompany(e:FormEvent) {
    e.preventDefault()
    if(!companyName.trim()){setError('Company name is required.');return}
    runAction(()=>configurationApi.saveCompany(companyName.trim()),'Company settings saved.',loadAll)
  }
  async function saveOwnUsername(e:FormEvent) {
    e.preventDefault()
    if(username.trim().length<3){setError('Username must contain at least 3 characters.');return}
    runAction(()=>configurationApi.renameOwnAccount(username.trim()),'Username updated. Sign out and sign in again using the new username.',async()=>{await loadAll()})
  }
  async function saveOwnPassword(e:FormEvent) {
    e.preventDefault()
    if(newPassword.length<12){setError('New password must contain at least 12 characters.');return}
    if(newPassword!==confirmNewPassword){setError('New password and confirmation do not match.');return}
    if(!window.confirm('Change the password for your administrator account?'))return
    runAction(()=>configurationApi.changePassword(currentPassword,newPassword),'Password changed. Sign out and sign in again.',async()=>{setCurrentPassword('');setNewPassword('');setConfirmNewPassword('')})
  }
  async function createAccount(e:FormEvent) {
    e.preventDefault()
    if(registerPassword.length<12){setError('Password must contain at least 12 characters.');return}
    if(registerPassword!==confirmRegisterPassword){setError('Password and confirmation do not match.');return}
    setBusy(true);setError('');setNotice('')
    try {
      await authApi.register({company_name:company?.name||'Current company',username:registerUsername.trim(),role:registerRole,password:registerPassword})
      setNotice('Company account created.');setRegisterUsername('');setRegisterPassword('');setConfirmRegisterPassword('')
      setAccounts(await configurationApi.accounts())
    } catch(e) {setError(e instanceof Error?e.message:'Could not create account')}
    finally {setBusy(false)}
  }
  async function toggleAccount(account:ManagedAccount) {
    const next=!account.is_active
    if(!window.confirm((next?'Reactivate':'Deactivate')+' account '+account.username+'?'))return
    runAction(()=>configurationApi.setAccountActive(account.id,next),'Account status updated.',async()=>setAccounts(await configurationApi.accounts()))
  }
  function resetShiftForm() {
    setEditingShift(null);setShiftName('');setShiftHours(8);setShiftStart('09:00');setShiftEnd('18:00')
    setShiftGrace(0);setShiftDefault(false);setShiftActive(true)
  }
  function editShift(shift:ShiftRule) {
    setEditingShift(shift.id);setShiftName(shift.name);setShiftHours(shift.required_hours)
    setShiftStart(shift.start_time||'');setShiftEnd(shift.end_time||'');setShiftGrace(shift.grace_period_minutes)
    setShiftDefault(shift.is_default);setShiftActive(shift.is_active)
  }
  async function saveShift(e:FormEvent) {
    e.preventDefault()
    if(!shiftName.trim()){setError('Shift name is required.');return}
    if(Boolean(shiftStart)!==Boolean(shiftEnd)){setError('Enter both shift start and end time, or leave both blank.');return}
    const payload={name:shiftName.trim(),required_hours:shiftHours,start_time:shiftStart||null,end_time:shiftEnd||null,
      applies_from:shiftStart||null,grace_period_minutes:shiftGrace,is_default:shiftDefault,is_active:shiftActive}
    runAction(()=>editingShift!==null
      ?configurationApi.updateShift(editingShift,payload)
      :configurationApi.createShift(payload as Omit<ShiftRule,'id'|'assigned_employee_count'>),
      editingShift!==null?'Shift updated. Existing assignment snapshots are unchanged.':'Shift created.',
      async()=>{resetShiftForm();setShifts(await configurationApi.shifts());setAssignments(await configurationApi.shiftAssignments())})
  }
  function toggleEmployee(id:number,checked:boolean) {
    setSelectedEmployees(current=>checked?[...current,id]:current.filter(value=>value!==id))
  }
  async function assignShift(e:FormEvent) {
    e.preventDefault()
    const shiftId=Number(selectedShift)
    if(!shiftId){setError('Choose a shift to assign.');return}
    if(!assignDepartment&&!selectedEmployees.length){setError('Select a department or at least one employee.');return}
    runAction(()=>configurationApi.assignShift(shiftId,{
      employee_ids:selectedEmployees,department_id:assignDepartment?Number(assignDepartment):null,
      effective_from:assignmentEffectiveFrom,reason:assignmentReason.trim(),
    }),'Shift assignment saved.',async()=>{setAssignments(await configurationApi.shiftAssignments());setSelectedEmployees([]);setAssignDepartment('')})
  }
  async function saveWeekly(e:FormEvent) {
    e.preventDefault()
    setWeeklyPreviewOpen(true)
  }
  function applyWeeklySchedule() {
    runAction(()=>configurationApi.saveWeeklySchedule(weekly,scheduleEffectiveFrom),
      'Recurring weekly schedule updated. Future calendar dates were generated; past calendar entries were preserved.',
      async()=>{setWeeklyPreviewOpen(false);setWeekly((await configurationApi.weeklySchedule()).schedule);await loadCalendar(month)})
  }
  async function addHoliday(e:FormEvent) {
    e.preventDefault()
    const payload={month:Number(holidayMonth),day:Number(holidayDay),title:holidayTitle.trim(),effective_from:holidayEffectiveFrom}
    if(!payload.title){setError('Holiday name is required.');return}
    runAction(()=>editingHoliday
      ?configurationApi.updateAnnualHoliday(editingHoliday.id,{...payload,is_active:true})
      :configurationApi.createAnnualHoliday(payload),
      editingHoliday?'Recurring holiday updated.':'Recurring annual holiday created.',
      async()=>{setAnnualHolidays(await configurationApi.annualHolidays());setEditingHoliday(null);setHolidayTitle('');await loadCalendar(month)})
  }
  function editHoliday(row:AnnualHoliday) {
    setEditingHoliday(row);setHolidayTitle(row.title);setHolidayMonth(String(row.month))
    setHolidayDay(String(row.day));setHolidayEffectiveFrom(row.effective_from)
  }
  async function deactivateHoliday(row:AnnualHoliday) {
    if(!window.confirm('Deactivate recurring holiday '+row.title+'? Future generated dates will be removed; past dates remain.'))return
    runAction(()=>configurationApi.deactivateAnnualHoliday(row.id),'Recurring holiday deactivated.',
      async()=>{setAnnualHolidays(await configurationApi.annualHolidays());await loadCalendar(month)})
  }
  async function addCalendarDay(e:FormEvent) {
    e.preventDefault()
    if(!calendarDate||!calendarTitle.trim()){setError('Choose a date and enter a title.');return}
    const payload={calendar_date:calendarDate,title:calendarTitle.trim(),day_type:calendarKind}
    runAction(()=>editingCalendar
      ?configurationApi.editManualCalendar(editingCalendar.id,payload)
      :adminApi.addCalendar(payload),
      editingCalendar?'Calendar entry updated.':'Calendar entry added.',
      async()=>{setEditingCalendar(null);setCalendarTitle('');await loadCalendar(month)})
  }
  async function removeCalendarDay(row:CalendarPreviewEntry) {
    if(!window.confirm('Remove the future calendar override "'+row.title+'" on '+row.calendar_date+'?'))return
    runAction(()=>adminApi.deleteCalendar(row.id),'Calendar override removed.',
      async()=>{
        if(editingCalendar?.id===row.id){setEditingCalendar(null);setCalendarTitle('');setCalendarKind('holiday')}
        await loadCalendar(month)
      })
  }
  async function saveAttendanceSettings(e:FormEvent) {
    e.preventDefault()
    if(!settings)return
    if(settings.night_window_start>=settings.night_window_end){setError('Night window end must be later than its start.');return}
    const payload={...settings,effective_from:settingsEffectiveFrom}
    runAction(()=>settingsApi.save(payload),'Attendance configuration saved for '+settingsEffectiveFrom+'.',
      async()=>{setSettings(await settingsApi.get());setRevisions(await configurationApi.settingsRevisions())})
  }
  function changeMonth(value:string) {setMonth(value)}
  const [calYear,calMonth]=month.split('-').map(Number)
  const daysInMonth=new Date(calYear,calMonth,0).getDate()
  const calendarOffset=(new Date(calYear,calMonth-1,1).getDay()+6)%7
  const calendarByDate=new Map(calendarRows.map(row=>[row.calendar_date,row]))
  const calendarCells=[
    ...Array.from({length:calendarOffset},(_,index)=>({key:'blank-'+index,blank:true as const})),
    ...Array.from({length:daysInMonth},(_,index)=>({key:String(index+1),blank:false as const,day:index+1}))
  ]
  const selectedShiftRow=shifts.find(row=>String(row.id)===selectedShift)
  const scheduleStartDate=new Date(scheduleEffectiveFrom+'T00:00:00')
  const schedulePreviewEnd=new Date(scheduleStartDate)
  schedulePreviewEnd.setDate(schedulePreviewEnd.getDate()+730)
  const formatLocalDate=(value:Date)=>[value.getFullYear(),String(value.getMonth()+1).padStart(2,'0'),String(value.getDate()).padStart(2,'0')].join('-')
  const schedulePreviewThrough=formatLocalDate(schedulePreviewEnd)
  const weeklyOffWeekdays=new Set(weekly.filter(row=>row.day_type==='weekly_off').map(row=>row.weekday))
  const weeklyOffPreviewDates:string[]=[]
  if(!Number.isNaN(scheduleStartDate.getTime())){
    const previewDate=new Date(scheduleStartDate)
    while(previewDate<=schedulePreviewEnd){
      if(weeklyOffWeekdays.has((previewDate.getDay()+6)%7))weeklyOffPreviewDates.push(formatLocalDate(previewDate))
      previewDate.setDate(previewDate.getDate()+1)
    }
  }
  const weeklyOffNames=weekdayNames.filter((_,weekday)=>weeklyOffWeekdays.has(weekday))
  const assignedEmployeeIds=new Set(assignments.filter(row=>row.shift_id===Number(selectedShift)).map(row=>row.employee_id))

  if(loading)return <section className="settings-page"><div className="page-heading"><div><div className="eyebrow">WORKSPACE CONFIGURATION</div><h1>Settings</h1><p>Manage your company, shifts, calendar, attendance policies and accounts.</p></div></div><div className="panel settings-loading">Loading company settings…</div></section>

  return <section className="settings-page">
    <div className="page-heading settings-page-heading">
      <div><div className="eyebrow">WORKSPACE CONFIGURATION</div><h1>Settings</h1><p>Manage company operations and attendance rules from one place.</p></div>
      <button className="secondary-btn" onClick={()=>void loadAll()} disabled={busy}><RefreshCw size={15}/> Refresh settings</button>
    </div>
    {error&&<div className="inline-error"><AlertCircle size={15}/>{error}</div>}
    {notice&&<div className="report-notice"><CheckCircle2 size={15}/>{notice}</div>}
    <div className="settings-intro"><div className="settings-intro-icon"><Settings size={20}/></div><div><strong>{company?.name||'Company workspace'}</strong><span>Settings are private to this company. Attendance changes use effective dates to protect historical calculations.</span></div></div>
    <div className="settings-tabs" role="tablist">
      <button type="button" className={tab==='company'?'active':''} onClick={()=>setTab('company')}><Building2 size={15}/> Company</button>
      <button type="button" className={tab==='shifts'?'active':''} onClick={()=>setTab('shifts')}><Clock3 size={15}/> Shifts</button>
      <button type="button" className={tab==='calendar'?'active':''} onClick={()=>setTab('calendar')}><CalendarDays size={15}/> Working calendar</button>
      <button type="button" className={tab==='attendance'?'active':''} onClick={()=>setTab('attendance')}><Settings size={15}/> Attendance</button>
      <button type="button" className={tab==='accounts'?'active':''} onClick={()=>setTab('accounts')}><Users size={15}/> Accounts</button>
    </div>

    {tab==='company'&&<div className="settings-section-grid">
      <div className="panel settings-panel">
        <div className="panel-heading"><div><h2>Company profile</h2><p>Update the name shown across the company workspace.</p></div></div>
        <form className="settings-form" onSubmit={saveCompany}>
          <label>Company name<input value={companyName} onChange={e=>setCompanyName(e.target.value)} required minLength={2} maxLength={160}/></label>
          <div className="settings-readonly-grid"><div><span>Workspace ID</span><strong>{company?.id??'—'}</strong></div><div><span>Workspace status</span><strong>{company?.is_active?'Active':'Inactive'}</strong></div><div><span>Created</span><strong>{company?.created_at?.slice(0,10)||'—'}</strong></div></div>
          <button className="primary-btn" disabled={busy||!companyName.trim()}><CheckCircle2 size={15}/> Save company settings</button>
        </form>
      </div>
      <div className="panel settings-panel">
        <div className="panel-heading"><div><h2>Configuration overview</h2><p>Current setup for your workspace.</p></div></div>
        <div className="settings-summary-list">
          <div><span>Configured shifts</span><strong>{shifts.length}</strong></div>
          <div><span>Active employees</span><strong>{employees.filter(row=>row.is_active).length}</strong></div>
          <div><span>Departments</span><strong>{departments.filter(row=>row.is_active).length}</strong></div>
          <div><span>Company accounts</span><strong>{accounts.length}</strong></div>
          <div><span>Recurring holidays</span><strong>{annualHolidays.filter(row=>row.is_active).length}</strong></div>
        </div>
      </div>
      <div className="panel settings-panel settings-wide">
        <div className="panel-heading"><div><h2>How settings affect attendance</h2><p>Configuration updates are designed to preserve existing employee records.</p></div></div>
        <div className="settings-notes-grid">
          <div><strong>Shift assignments</strong><p>Employee shift assignments use effective dates and retain snapshots of the assigned rules for previous periods.</p></div>
          <div><strong>Company calendar</strong><p>Attendance continues to read the explicit company calendar. Weekly schedule changes materialize future dates and do not rewrite past calendar entries.</p></div>
          <div><strong>Attendance rules</strong><p>Each attendance calculation uses the settings revision active on the employee's attendance work date.</p></div>
        </div>
      </div>
    </div>}

    {tab==='shifts'&&<div className="settings-section-grid">
      <div className="panel settings-panel">
        <div className="panel-heading"><div><h2>{editingShift===null?'Create shift':'Edit shift'}</h2><p>Define standard or overnight shift rules for your employees.</p></div>{editingShift!==null&&<button className="text-action" type="button" onClick={resetShiftForm}>Cancel edit</button>}</div>
        <form className="settings-form" onSubmit={saveShift}>
          <label>Shift name<input value={shiftName} onChange={e=>setShiftName(e.target.value)} required maxLength={100} placeholder="e.g. General shift"/></label>
          <div className="settings-input-row">
            <label>Start time<input type="time" value={shiftStart} onChange={e=>setShiftStart(e.target.value)}/></label>
            <label>End time<input type="time" value={shiftEnd} onChange={e=>setShiftEnd(e.target.value)}/></label>
          </div>
          <div className="settings-input-row">
            <label>Required hours<input type="number" min="1" max="24" value={shiftHours} onChange={e=>setShiftHours(Number(e.target.value))}/></label>
            <label>Grace period (minutes)<input type="number" min="0" max="180" value={shiftGrace} onChange={e=>setShiftGrace(Number(e.target.value))}/></label>
          </div>
          <label className="settings-checkbox"><input type="checkbox" checked={shiftDefault} onChange={e=>setShiftDefault(e.target.checked)}/> Use as company default shift</label>
          {editingShift!==null&&<label className="settings-checkbox"><input type="checkbox" checked={shiftActive} onChange={e=>setShiftActive(e.target.checked)}/> Shift is active and available for new assignments</label>}
          {shiftStart&&shiftEnd&&shiftEnd<=shiftStart&&<div className="settings-hint">Overnight shift · End time falls on the following day.</div>}
          <p className="settings-hint">Shift time and grace values are stored with assignment history. Required hours feed the existing canonical attendance summary. Updating a shift does not silently alter old employee assignments.</p>
          <button className="primary-btn" disabled={busy||!shiftName.trim()}>{busy?'Saving…':editingShift===null?'Create shift':'Save shift changes'}</button>
        </form>
      </div>
      <div className="panel settings-panel">
        <div className="panel-heading"><div><h2>Shift directory</h2><p>{shifts.length} configured shift rules.</p></div></div>
        <div className="settings-shift-list">
          {shifts.map(row=><div className="settings-shift-row" key={row.id}>
            <div className="settings-shift-time"><strong>{row.start_time||'—'} – {row.end_time||'—'}</strong><span>{row.start_time&&row.end_time&&row.end_time<=row.start_time?'Overnight':'Shift window'}</span></div>
            <div className="settings-shift-detail"><strong>{row.name}{row.is_default&&<em>Default</em>}</strong><span>{row.required_hours} required hours · {row.grace_period_minutes} min grace · {row.assigned_employee_count||0} assigned</span></div>
            <span className={'settings-status '+(row.is_active?'on':'off')}>{row.is_active?'Active':'Inactive'}</span>
            <button className="small-btn" type="button" onClick={()=>editShift(row)}>Edit</button>
          </div>)}
          {!shifts.length&&<div className="empty-cell">No shifts created yet.</div>}
        </div>
      </div>
      <div className="panel settings-panel settings-wide">
        <div className="panel-heading"><div><h2>Assign shifts</h2><p>Assign a shift to selected employees or all active employees in a department.</p></div></div>
        <form className="settings-form" onSubmit={assignShift}>
          <div className="settings-input-row settings-input-row-three">
            <label>Shift<select value={selectedShift} onChange={e=>setSelectedShift(e.target.value)}><option value="">Choose shift</option>{shifts.filter(row=>row.is_active).map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
            <label>Department (optional)<select value={assignDepartment} onChange={e=>{setAssignDepartment(e.target.value);if(e.target.value)setSelectedEmployees([])}}><option value="">Select individually</option>{departments.filter(row=>row.is_active).map(row=><option key={row.id} value={row.id}>{row.name}</option>)}</select></label>
            <label>Effective from<input type="date" value={assignmentEffectiveFrom} min={todayIso} onChange={e=>setAssignmentEffectiveFrom(e.target.value)} required/></label>
          </div>
          {!assignDepartment&&<div className="settings-employee-picker">
            {employees.filter(row=>row.is_active).map(row=><label key={row.id} className="settings-employee-option"><input type="checkbox" checked={selectedEmployees.includes(row.id)} onChange={e=>toggleEmployee(row.id,e.target.checked)}/><span><strong>{row.full_name}</strong><small>{row.employee_code} · {row.department_name||'Unassigned'}</small></span>{assignedEmployeeIds.has(row.id)&&<em>Currently assigned</em>}</label>)}
            {!employees.some(row=>row.is_active)&&<div className="empty-cell">No active employees available.</div>}
          </div>}
          <label>Reason<input value={assignmentReason} onChange={e=>setAssignmentReason(e.target.value)} required minLength={3} maxLength={1000}/></label>
          <div className="settings-form-footer"><span>{assignDepartment?'All active employees in the selected department will be assigned.':selectedEmployees.length+' employee(s) selected.'}</span><button className="primary-btn" disabled={busy||!selectedShift||(!assignDepartment&&!selectedEmployees.length)}>Apply shift assignment</button></div>
        </form>
        <div className="table-wrap"><table className="attendance-table"><thead><tr><th>Employee</th><th>Department</th><th>Assigned shift</th><th>Required</th><th>Effective from</th></tr></thead><tbody>
          {assignments.map(row=><tr key={row.employee_id}><td><strong>{row.full_name}</strong><small>{row.employee_code}</small></td><td>{row.department_name}</td><td>{row.shift_name}</td><td>{row.required_hours?row.required_hours+' hours':'Company default'}</td><td>{row.effective_from||'—'}</td></tr>)}
          {!assignments.length&&<tr><td colSpan={5} className="empty-cell">No employee shift assignments. Employees currently use company default attendance rules.</td></tr>}
        </tbody></table></div>
      </div>
    </div>}

    {tab==='calendar'&&<div className="settings-section-grid">
      <div className="panel settings-panel settings-wide">
        <div className="panel-heading"><div><h2>Recurring weekly schedule</h2><p>Choose which weekdays are working days and which are weekly offs.</p></div></div>
        <form className="settings-form" onSubmit={saveWeekly}>
          <div className="settings-weekdays">
            {weekdayNames.map((name,weekday)=>{const item=weekly.find(row=>row.weekday===weekday);return <label key={name} className="settings-weekday-row"><span>{name}</span><select value={item?.day_type||'working_day'} onChange={e=>{setWeeklyPreviewOpen(false);setWeekly(rows=>rows.map(row=>row.weekday===weekday?{...row,day_type:e.target.value as WeeklyScheduleDay['day_type']}:row))}}><option value="working_day">Working day</option><option value="weekly_off">Weekly off</option></select></label>})}
          </div>
          <div className="settings-input-row">
            <label>Schedule effective from<input type="date" min={todayIso} value={scheduleEffectiveFrom} onChange={e=>{setScheduleEffectiveFrom(e.target.value);setWeeklyPreviewOpen(false)}} required/></label>
            <div className="settings-hint align-bottom">The rule is materialized into explicit company calendar records for the next two years. Existing manual holidays and special working days take precedence.</div>
          </div>
          <button className="primary-btn" type="submit" disabled={busy}>Preview schedule changes</button>
          {weeklyPreviewOpen&&<div className="settings-weekly-preview">
            <div><strong>Schedule preview</strong><span>From {scheduleEffectiveFrom} through {schedulePreviewThrough} (two years)</span></div>
            <p>{weeklyOffNames.length ? ('Weekly offs: '+weeklyOffNames.join(', ')+'. '+weeklyOffPreviewDates.length+' future dates will be marked as weekly off.') : 'All seven days are working days. Existing generated weekly-off entries in this future period will be removed.'}</p>
            {weeklyOffPreviewDates.length>0&&<><small>First {Math.min(14,weeklyOffPreviewDates.length)} weekly-off dates in the preview:</small><div className="settings-weekly-preview-dates">{weeklyOffPreviewDates.slice(0,14).map(value=><span key={value}>{value}</span>)}</div></>}
            <p className="settings-weekly-preview-note">This preview shows the recurring weekly pattern. Existing manual holidays and special working-day overrides remain in place; historical calendar records are not changed. Confirm to apply the pattern to future dates.</p>
            <div className="settings-weekly-preview-actions"><button className="secondary-btn" type="button" onClick={()=>setWeeklyPreviewOpen(false)}>Back to edit</button><button className="primary-btn" type="button" disabled={busy} onClick={applyWeeklySchedule}>{busy?'Applying…':'Confirm and apply schedule'}</button></div>
          </div>}
        </form>
      </div>
      <div className="panel settings-panel">
        <div className="panel-heading"><div><h2>{editingHoliday?'Edit annual holiday':'Add recurring annual holiday'}</h2><p>Repeat a holiday on the same date each year.</p></div>{editingHoliday&&<button type="button" className="text-action" onClick={()=>{setEditingHoliday(null);setHolidayTitle('')}}>Cancel</button>}</div>
        <form className="settings-form" onSubmit={addHoliday}>
          <label>Holiday name<input value={holidayTitle} onChange={e=>setHolidayTitle(e.target.value)} required maxLength={160}/></label>
          <div className="settings-input-row">
            <label>Month<select value={holidayMonth} onChange={e=>setHolidayMonth(e.target.value)}>{['January','February','March','April','May','June','July','August','September','October','November','December'].map((name,i)=><option key={name} value={i+1}>{name}</option>)}</select></label>
            <label>Day<input type="number" min="1" max="31" value={holidayDay} onChange={e=>setHolidayDay(e.target.value)} required/></label>
          </div>
          <label>Effective from<input type="date" min={todayIso} value={holidayEffectiveFrom} onChange={e=>setHolidayEffectiveFrom(e.target.value)} required/></label>
          <button className="primary-btn" disabled={busy}>{editingHoliday?'Save holiday changes':'Add recurring holiday'}</button>
        </form>
        <div className="settings-holiday-list">
          {annualHolidays.map(row=><div className="settings-holiday-row" key={row.id}><span className="settings-holiday-date">{String(row.day).padStart(2,'0')}/{String(row.month).padStart(2,'0')}</span><span><strong>{row.title}</strong><small>Effective {row.effective_from}</small></span><span className={'settings-status '+(row.is_active?'on':'off')}>{row.is_active?'Active':'Inactive'}</span>{row.is_active&&<><button className="small-btn" onClick={()=>editHoliday(row)} type="button">Edit</button><button className="text-btn danger" onClick={()=>deactivateHoliday(row)} type="button">Deactivate</button></>}</div>)}
          {!annualHolidays.length&&<div className="empty-cell">No recurring annual holidays.</div>}
        </div>
      </div>
      <div className="panel settings-panel settings-wide">
        <div className="panel-heading"><div><h2>Monthly company calendar</h2><p>Explicit calendar records drive attendance scheduling. Unmarked dates are working days until configured otherwise.</p></div><input className="date-input" type="month" value={month} onChange={e=>changeMonth(e.target.value)}/></div>
        <div className="settings-calendar-legend"><span><i className="working"/> Working day</span><span><i className="weekly"/> Weekly off</span><span><i className="holiday"/> Holiday / closed</span><span><i className="special"/> Special working day</span></div>
        <div className="settings-calendar-grid">
          {['Mon','Tue','Wed','Thu','Fri','Sat','Sun'].map(dayName=><div className="settings-calendar-head" key={dayName}>{dayName}</div>)}
          {calendarCells.map(cell=>{if(cell.blank)return <div className="settings-calendar-empty" key={cell.key}/>;const dateKey=calYear+'-'+String(calMonth).padStart(2,'0')+'-'+String(cell.day).padStart(2,'0');const row=calendarByDate.get(dateKey);const kind=row?.day_type||'working_day';const css=kind==='working_day'?(row?'special':'working'):kind==='weekly_off'?'weekly':'holiday';return <button type="button" key={cell.key} className={'settings-calendar-day '+css} onClick={()=>{setCalendarDate(dateKey);setCalendarTitle(row?.title||'');setCalendarKind(kind);setEditingCalendar(row?.source==='manual'?row:null)}}><strong>{cell.day}</strong>{row&&<small>{row.title}</small>}</button>})}
        </div>
        <div className="settings-calendar-editor">
          <div><strong>{editingCalendar?'Edit manual calendar entry':'Add a one-day calendar override'}</strong><p>Choose a holiday, company closure, weekly off or a special working day.</p></div>
          <form className="settings-calendar-form" onSubmit={addCalendarDay}>
            <label>Date<input type="date" value={calendarDate} min={todayIso} onChange={e=>setCalendarDate(e.target.value)} required/></label>
            <label>Title<input value={calendarTitle} onChange={e=>setCalendarTitle(e.target.value)} required maxLength={160} placeholder="e.g. Festival holiday"/></label>
            <label>Day type<select value={calendarKind} onChange={e=>setCalendarKind(e.target.value)}><option value="holiday">Holiday</option><option value="weekly_off">Weekly off</option><option value="company_closed">Company closed</option><option value="working_day">Special working day</option></select></label>
            <button className="primary-btn" disabled={busy||!calendarDate||!calendarTitle.trim()}>{editingCalendar?'Save override':'Add override'}</button>
            {editingCalendar&&<button className="secondary-btn" type="button" onClick={()=>{setEditingCalendar(null);setCalendarTitle('');setCalendarKind('holiday')}}>Cancel edit</button>}
          </form>
          <div className="table-wrap"><table className="attendance-table"><thead><tr><th>Date</th><th>Title</th><th>Day classification</th><th>Source</th><th>Manage</th></tr></thead><tbody>
            {calendarRows.map(row=><tr key={row.calendar_date}><td>{row.calendar_date}</td><td>{row.title}</td><td>{row.day_type.replace(/_/g,' ')}</td><td>{row.source.replace(/_/g,' ')}</td><td>{row.source==='manual'&&row.calendar_date>=todayIso?<div className="settings-calendar-actions"><button className="small-btn" type="button" onClick={()=>{setEditingCalendar(row);setCalendarDate(row.calendar_date);setCalendarTitle(row.title);setCalendarKind(row.day_type)}}>Edit</button><button className="text-btn danger" type="button" onClick={()=>removeCalendarDay(row)}>Remove</button></div>:'—'}</td></tr>)}
            {!calendarRows.length&&<tr><td colSpan={5} className="empty-cell">No explicit calendar overrides for this month.</td></tr>}
          </tbody></table></div>
        </div>
      </div>
    </div>}

    {tab==='attendance'&&settings&&<div className="settings-section-grid">
      <div className="panel settings-panel settings-wide">
        <div className="panel-heading"><div><h2>Attendance configuration</h2><p>Configure day boundaries, required hours, overtime and terminal recognition behavior.</p></div></div>
        <form className="settings-form" onSubmit={saveAttendanceSettings}>
          <div className="settings-effective-date"><label>Apply these settings from<input type="date" min={todayIso} value={settingsEffectiveFrom} onChange={e=>setSettingsEffectiveFrom(e.target.value)} required/></label><p>Past attendance dates keep the rule snapshot that was active at that time. A future effective date schedules the change without activating it early.</p></div>
          <div className="settings-input-row settings-input-row-three">
            <label>Standard required hours<input type="number" min="1" max="24" value={settings.standard_required_hours} onChange={e=>setSettings({...settings,standard_required_hours:Number(e.target.value)})}/></label>
            <label>Night required hours<input type="number" min="1" max="24" value={settings.night_required_hours} onChange={e=>setSettings({...settings,night_required_hours:Number(e.target.value)})}/></label>
            <label>Attendance day starts at<input type="time" value={settings.attendance_day_start} onChange={e=>setSettings({...settings,attendance_day_start:e.target.value})}/></label>
          </div>
          <div className="settings-input-row settings-input-row-three">
            <label>Night window starts<input type="time" value={settings.night_window_start} onChange={e=>setSettings({...settings,night_window_start:e.target.value})}/></label>
            <label>Night window ends<input type="time" value={settings.night_window_end} onChange={e=>setSettings({...settings,night_window_end:e.target.value})}/></label>
            <label className="settings-checkbox"><input type="checkbox" checked={settings.night_window_enabled} onChange={e=>setSettings({...settings,night_window_enabled:e.target.checked})}/> Enable night-shift qualification</label>
          </div>
          <div className="settings-input-row settings-input-row-three">
            <label>Minimum extra minutes for overtime<input type="number" min="0" max="600" value={settings.ot_minimum_minutes} onChange={e=>setSettings({...settings,ot_minimum_minutes:Number(e.target.value)})}/></label>
            <label>Half-hour OT threshold (minutes)<input type="number" min="0" max="59" value={settings.ot_half_hour_threshold} onChange={e=>setSettings({...settings,ot_half_hour_threshold:Number(e.target.value)})}/></label>
            <label>Open-session review threshold (hours)<input type="number" min="1" max="72" value={settings.max_open_session_hours} onChange={e=>setSettings({...settings,max_open_session_hours:Number(e.target.value)})}/></label>
          </div>
          <div className="settings-input-row settings-input-row-three">
            <label>Minimum gap between punches (minutes)<input type="number" min="0" max="60" value={settings.punch_cooldown_minutes} onChange={e=>setSettings({...settings,punch_cooldown_minutes:Number(e.target.value)})}/></label>
            <label>Face stability confirmation (seconds)<input type="number" min="1" max="10" value={settings.face_stability_seconds} onChange={e=>setSettings({...settings,face_stability_seconds:Number(e.target.value)})}/></label>
            <label>Consistent recognition frames<input type="number" min="2" max="10" value={settings.recognition_consistent_frames} onChange={e=>setSettings({...settings,recognition_consistent_frames:Number(e.target.value)})}/></label>
          </div>
          <div className="settings-input-row settings-input-row-two">
            <label>Face disappearance before re-arm (seconds)<input type="number" min="1" max="15" value={settings.face_rearm_seconds} onChange={e=>setSettings({...settings,face_rearm_seconds:Number(e.target.value)})}/></label>
            <label className="settings-checkbox"><input type="checkbox" checked={settings.manual_scan_button_enabled} onChange={e=>setSettings({...settings,manual_scan_button_enabled:e.target.checked})}/> Require manual Scan button on Face Terminal</label>
          </div>
          <div className="settings-hint">Overtime and daily required minutes still flow through the existing canonical attendance service. Shift-specific required hours override the company standard for employees with an effective shift assignment.</div>
          <button className="primary-btn" disabled={busy}>{busy?'Saving…':'Save attendance configuration'}</button>
        </form>
      </div>
      <div className="panel settings-panel settings-wide">
        <div className="panel-heading"><div><h2>Configuration history</h2><p>Effective dates recorded for this company.</p></div></div>
        <div className="table-wrap"><table className="attendance-table"><thead><tr><th>Effective from</th><th>Saved by</th><th>Status</th></tr></thead><tbody>
          {revisions.map(row=><tr key={row.id}><td>{row.effective_from}</td><td>{row.created_by}</td><td><span className={'settings-status '+(row.effective_from<=todayIso?'on':'future')}>{row.effective_from<=todayIso?'Active / historical':'Scheduled'}</span></td></tr>)}
          {!revisions.length&&<tr><td colSpan={3} className="empty-cell">No configuration revisions available.</td></tr>}
        </tbody></table></div>
      </div>
    </div>}

    {tab==='accounts'&&<div className="settings-section-grid">
      <div className="panel settings-panel">
        <div className="panel-heading"><div><h2>My administrator account</h2><p>Update your sign-in identity and password.</p></div></div>
        <form className="settings-form" onSubmit={saveOwnUsername}>
          <label>Username<input value={username} onChange={e=>setUsername(e.target.value)} minLength={3} maxLength={80} required/></label>
          <button className="secondary-btn" disabled={busy}>Update username</button>
        </form>
        <form className="settings-form settings-password-form" onSubmit={saveOwnPassword}>
          <label>Current password<input type="password" value={currentPassword} onChange={e=>setCurrentPassword(e.target.value)} required/></label>
          <label>New password<input type="password" autoComplete="new-password" value={newPassword} onChange={e=>setNewPassword(e.target.value)} minLength={12} required/><small>At least 12 characters. Existing PBKDF2 password hashing is retained.</small></label>
          <label>Confirm new password<input type="password" autoComplete="new-password" value={confirmNewPassword} onChange={e=>setConfirmNewPassword(e.target.value)} minLength={12} required/></label>
          <button className="primary-btn" disabled={busy||newPassword.length<12||newPassword!==confirmNewPassword}>Change password</button>
        </form>
      </div>
      <div className="panel settings-panel">
        <div className="panel-heading"><div><h2>Create company account</h2><p>Add an Admin or restricted Terminal login to this company.</p></div></div>
        <form className="settings-form" onSubmit={createAccount}>
          <label>Username<input value={registerUsername} onChange={e=>setRegisterUsername(e.target.value)} minLength={3} maxLength={80} required/></label>
          <label>Role<select value={registerRole} onChange={e=>setRegisterRole(e.target.value as 'admin'|'terminal')}><option value="admin">Admin</option><option value="terminal">Terminal</option></select></label>
          <label>Password<input type="password" autoComplete="new-password" value={registerPassword} onChange={e=>setRegisterPassword(e.target.value)} minLength={12} required/></label>
          <label>Confirm password<input type="password" autoComplete="new-password" value={confirmRegisterPassword} onChange={e=>setConfirmRegisterPassword(e.target.value)} minLength={12} required/></label>
          <button className="primary-btn" disabled={busy||registerPassword.length<12||registerPassword!==confirmRegisterPassword}>Create account</button>
        </form>
      </div>
      <div className="panel settings-panel settings-wide">
        <div className="panel-heading"><div><h2>Company accounts</h2><p>Manage account access within this company. At least one active Admin must remain.</p></div><span className="event-count">{accounts.length} accounts</span></div>
        <div className="table-wrap"><table className="attendance-table"><thead><tr><th>Username</th><th>Role</th><th>Status</th><th>Created</th><th>Action</th></tr></thead><tbody>
          {accounts.map(row=><tr key={row.id}><td><strong>{row.username}</strong>{row.is_current&&<small>Signed in account</small>}</td><td><span className="settings-role">{row.role==='admin'?'Administrator':'Terminal'}</span></td><td><span className={'settings-status '+(row.is_active?'on':'off')}>{row.is_active?'Active':'Inactive'}</span></td><td>{row.created_at.slice(0,10)}</td><td>{row.is_current?'Current account':<button className="small-btn" type="button" onClick={()=>toggleAccount(row)}>{row.is_active?'Deactivate':'Reactivate'}</button>}</td></tr>)}
          {!accounts.length&&<tr><td colSpan={5} className="empty-cell">No company accounts found.</td></tr>}
        </tbody></table></div>
      </div>
    </div>}
  </section>
}

function TestingPage({employees}:{employees:Employee[]}) {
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
  async function load(){try{setRows(await adminApi.testingPunches(year,monthNum));setError('')}catch(e){setError(e instanceof Error?e.message:'Could not load test punches')}}
  useEffect(()=>{load()},[month])
  async function create(e:FormEvent){e.preventDefault();setBusy(true);setError('');setNotice('');try{await adminApi.createTestingPunch({employee_id:Number(employeeId),event_type:eventType,occurred_at:`${punchDate}T${punchTime}:00`});setNotice('Testing punch created.');await load()}catch(e){setError(e instanceof Error?e.message:'Could not create punch')}finally{setBusy(false)}}
  async function importVector(){setBusy(true);setError('');setNotice('');try{const rows=vector.split(/\r?\n/).map(x=>x.trim()).filter(Boolean).map((line,i)=>{const [stamp,type]=line.split(',').map(v=>v.trim());if(!stamp||!['IN','OUT'].includes((type||'').toUpperCase()))throw new Error(`Line ${i+1}: use YYYY-MM-DD HH:MM,IN or OUT`);return {occurred_at:stamp.replace(' ','T')+(stamp.length===16?':00':''),event_type:type.toUpperCase() as 'IN'|'OUT'}});const result=await adminApi.bulkTestingPunches({employee_id:Number(employeeId),rows});setNotice(result.message);await load()}catch(e){setError(e instanceof Error?e.message:'Could not import vector')}finally{setBusy(false)}}
  async function remove(id:number){const row=rows.find(x=>x.id===id);if(row)setDeleteCandidate(row)}
  async function confirmRemove(){if(!deleteCandidate)return;try{await adminApi.deleteTestingPunch(deleteCandidate.id);setDeleteCandidate(null);setNotice('Testing punch deleted.');await load()}catch(e){setError(e instanceof Error?e.message:'Could not delete test punch')}}
  return <section>
    <div className="page-heading"><div><div className="eyebrow">TEMPORARY ADMIN TOOL</div><h1>Testing</h1><p>Create controlled attendance events to verify shift rules and Excel reports. Test punches are labelled separately from camera punches.</p></div><span className="phase-pill">Phase 16</span></div>
    {error&&<div className="inline-error">{error}</div>}{notice&&<div className="report-notice">{notice}</div>}
    <div className="panel attendance-panel"><div className="panel-heading"><div><h2>Create test punch</h2><p>Select any employee, date, time and event type. This does not require face recognition.</p></div></div>
      <form className="calendar-form" onSubmit={create}>
        <label>Employee<select required value={employeeId} onChange={e=>setEmployeeId(e.target.value)}><option value="">Select employee</option>{employees.map(x=><option key={x.id} value={x.id}>{x.employee_code} · {x.full_name}</option>)}</select></label>
        <label>Event<select value={eventType} onChange={e=>setEventType(e.target.value as 'IN'|'OUT')}><option value="IN">IN</option><option value="OUT">OUT</option></select></label>
        <label>Date<input type="date" required value={punchDate} onChange={e=>setPunchDate(e.target.value)}/></label>
        <label>Time<input type="time" required value={punchTime} onChange={e=>setPunchTime(e.target.value)}/></label>
        <button className="primary-btn" disabled={busy||!employeeId}>{busy?'Saving…':'Create punch'}</button>
      </form>
    </div>
    <div className="panel attendance-panel"><div className="panel-heading"><div><h2>Bulk test vector</h2><p>Paste one punch per line in chronological or reverse order. Format: YYYY-MM-DD HH:MM,IN or OUT.</p></div></div><label>Test vector<textarea rows={7} value={vector} onChange={e=>setVector(e.target.value)} placeholder="2026-11-05 23:00,IN&#10;2026-11-06 09:00,OUT" /></label><button className="primary-btn" disabled={busy||!employeeId||!vector.trim()} onClick={importVector}>{busy?'Importing…':'Validate & import vector'}</button><p className="attendance-disclaimer">All rows are assigned to the selected employee. Review the text carefully before importing; imported events affect attendance calculations and reports.</p></div>
    <div className="panel attendance-panel"><div className="panel-heading"><div><h2>Test punches</h2><p>Only events created from this page are listed here. You can remove them without touching real camera punches.</p></div><input className="date-input" type="month" value={month} onChange={e=>setMonth(e.target.value)}/></div>
      <div className="table-wrap"><table className="attendance-table"><thead><tr><th>Date & time</th><th>Employee</th><th>Event</th><th></th></tr></thead><tbody>
        {rows.map(x=><tr key={x.id}><td>{x.occurred_at}</td><td><strong>{x.full_name}</strong><small>{x.employee_code}</small></td><td><span className={`punch-pill ${x.event_type.toLowerCase()}`}>{x.event_type}</span></td><td><button className="text-action danger" onClick={()=>remove(x.id)}>Delete</button></td></tr>)}
        {!rows.length&&<tr><td colSpan={4} className="empty-cell">No testing punches for this month.</td></tr>}
      </tbody></table></div>
    </div>
    <p className="attendance-disclaimer">Testing punches affect attendance summaries and exports just like other punch events. They are marked with source “testing” and can be deleted here. Do not use this page for live employee attendance.</p>
    {deleteCandidate&&<Modal title="Delete testing punch?" subtitle={`${deleteCandidate.employee_code} · ${deleteCandidate.full_name}`} onClose={()=>setDeleteCandidate(null)}>
      <div className="dialog-info"><span>Event</span><strong>{deleteCandidate.event_type} · {deleteCandidate.occurred_at}</strong></div>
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

  const companyName=data?.company_name||sessionStorage.getItem('attendease_company_name')||'your company'
  const hour=Number(new Intl.DateTimeFormat('en-IN',{
    hour:'2-digit',hourCycle:'h23',timeZone:'Asia/Kolkata',
  }).format(new Date()))
  const greeting=hour<12?'Good morning':hour<17?'Good afternoon':'Good evening'
  const todayLabel=data?.work_date
    ?new Date(data.work_date+'T12:00:00+05:30').toLocaleDateString('en-IN',{
      weekday:'long',day:'numeric',month:'long',year:'numeric',timeZone:'Asia/Kolkata',
    })
    :'Today'

  function formattedDate(value:string){
    const datePart=value.slice(0,10)
    return new Date(datePart+'T12:00:00+05:30').toLocaleDateString('en-IN',{
      day:'2-digit',month:'short',timeZone:'Asia/Kolkata',
    })
  }
  function formattedTime(value:string){
    const datePart=value.slice(0,10)
    const timePart=value.slice(11,19)||'00:00:00'
    return new Date(datePart+'T'+timePart+'+05:30').toLocaleTimeString('en-IN',{
      hour:'numeric',minute:'2-digit',hour12:true,timeZone:'Asia/Kolkata',
    })
  }

  const quickActions=[
    {label:'Add employee',description:'Register a team member',icon:Plus,action:onAddEmployee},
    {label:'Face terminal',description:'Open the attendance camera',icon:ScanFace,action:()=>onNavigate('Face terminal')},
    {label:'View attendance',description:'See today’s attendance records',icon:Clock3,action:()=>onNavigate('Attendance')},
    {label:'Review pending punches',description:'Resolve attendance reviews',icon:AlertCircle,action:()=>onNavigate('Session review')},
    {label:'Monthly reports',description:'View summaries and exports',icon:FileSpreadsheet,action:()=>onNavigate('Monthly reports')},
  ]

  const snapshot=[
    {label:'Present today',value:data?.snapshot.present_today,note:'Employees with valid attendance',icon:Users,tone:'blue'},
    {label:'Currently inside',value:data?.snapshot.currently_inside,note:'Open attendance sessions',icon:Clock3,tone:'green'},
    {label:'Absent today',value:data?.snapshot.absent_today,note:'Scheduled employees not yet present',icon:AlertCircle,tone:'amber'},
    {label:'Active employees',value:data?.snapshot.active_employees,note:'Active employee records',icon:Building2,tone:'violet'},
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
      <button className="overview-refresh" onClick={loadOverview} disabled={loading}><RefreshCw size={15}/> Refresh</button>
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
      {loading&&!data?<div className="overview-empty">Checking for pending actions…</div>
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
        {loading&&!data?<div className="overview-empty">Loading attendance trend…</div>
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
        {loading&&!data?<div className="overview-empty">Loading recent activity…</div>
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
        {selectedId !== null && <button className="secondary-btn" onClick={() => setSelectedId(null)}><ArrowLeft size={15}/> All departments</button>}
        <button className="primary-btn" onClick={() => openEditor(null)}><Plus size={16}/> Add department</button>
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
          <button className="icon-btn" onClick={refresh} disabled={loading}><RefreshCw size={15}/></button>
        </div>
        {loading ? <div className="department-empty">Loading departments…</div> : <div className="department-directory-grid">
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
          <button className="secondary-btn" onClick={() => openEditor(details)}><Pencil size={14}/> Rename</button>
          {details.is_active
            ? <button className="secondary-btn danger-outline-btn" onClick={() => { setDeactivateTarget(details); setReason(''); setDeactivateMode('unassign') }}>Deactivate</button>
            : <button className="primary-btn" disabled={busy} onClick={() => void reactivate(details)}><RotateCcw size={14}/> Reactivate</button>}
        </div>}
      </div>
      {!details ? <div className="department-empty">Loading department details…</div> : <>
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
              <td><div className="employee-row-actions"><button className="small-btn" onClick={() => onViewEmployee(employee)}><Eye size={13}/> View</button><button className="small-btn" onClick={() => onEditEmployee(employee)}>Edit</button><button className="text-btn" onClick={() => void showHistory(employee)}><History size={13}/> History</button></div></td>
            </tr>)}{!shownEmployees.length && <tr><td colSpan={6} className="empty-cell">No employees match these filters.</td></tr>}</tbody>
          </table></div>
          <div className="department-table-footer"><span>Showing {shownEmployees.length} employees</span><button className="secondary-btn" onClick={() => void loadDetails(details.id)}><RefreshCw size={14}/> Refresh</button></div>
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

function App() {
  const [sessionToken,setSessionToken] = useState(sessionStorage.getItem('attendease_admin_token') || '')
  const [page, setPage] = useState<Page>('Overview')
  const role = sessionStorage.getItem('attendease_admin_role') || 'admin'
  const visibleNav = role === 'terminal' ? nav.filter(x=>x.label==='Face terminal') : nav
  const [health, setHealth] = useState<Health | null>(null)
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
  const [editingEmployee,setEditingEmployee]=useState<Employee|null>(null)
  const [editEmployeeName,setEditEmployeeName]=useState('')
  const [editEmployeeDepartment,setEditEmployeeDepartment]=useState('')
  const [savingEmployeeEdit,setSavingEmployeeEdit]=useState(false)
  const [confirmEmployee,setConfirmEmployee]=useState<Employee|null>(null)
  const [loading, setLoading] = useState(false)
  const [dataRefreshVersion, setDataRefreshVersion] = useState(0)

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
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load employee data')
    } finally {
      setDataRefreshVersion(value => value + 1)
    }
  }

  useEffect(() => {
    fetch('/api/health').then(r => r.json()).then(setHealth).catch(() => setHealth(null))
  }, [])

  useEffect(() => { if(sessionToken && role === 'admin') refresh() }, [employeeDepartmentFilter, employeeStatusFilter, employeeFaceFilter, search, sessionToken, role])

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

  if (!sessionToken) return <AdminLogin onLogin={setSessionToken} />
  if (role === 'developer') return <DeveloperOverview onLogout={()=>{sessionStorage.clear();setSessionToken('')}} />
  if (role === 'terminal') return <div className="app-shell"><main className="main-content"><header className="topbar"><div>AttendEase / Face terminal</div><button className="logout-btn" onClick={()=>{sessionStorage.clear();setSessionToken('')}}>Sign out</button></header><FaceTerminal/><footer>AttendEase · Employee Attendance Management</footer></main></div>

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
      await api.createEmployee(payload)
      setEmployeeModal(false)
      setNotice('Employee created successfully.')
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
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark"><ScanFace size={23}/></div><div><strong>AttendEase</strong><span>Workforce management</span></div></div>
      <div className="nav-caption">WORKSPACE</div>
      <nav>{visibleNav.map(item => {
        const Icon = item.icon
        return <button key={item.label} onClick={() => setPage(item.label)} className={`nav-item ${page === item.label ? 'selected' : ''}`}>
          <Icon size={18}/><span>{item.label}</span>{page === item.label && <i/>}
        </button>
      })}</nav>
      <div className="sidebar-bottom"><button className="logout-btn" onClick={()=>{sessionStorage.clear();setSessionToken("")}}>Sign out</button><ShieldCheck size={17}/><div><strong>Private company workspace</strong><span>Restrict access to authorized staff</span></div></div>
    </aside>

    <main className="main-content">
      <header className="topbar">
        <div className="breadcrumb">{sessionStorage.getItem('attendease_company_name') || 'Company workspace'} <span>/</span> {page}</div>
        {page !== 'Overview' && <div className={`connection ${health?.status === 'ok' ? 'online' : 'offline'}`}>
          {health?.status === 'ok' ? <Wifi size={15}/> : <WifiOff size={15}/>}
          {health?.status === 'ok' ? 'API connected' : 'API disconnected'}
        </div>}
      </header>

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
        /> : selectedEmployee && profileLoading ? <div className="employee-profile-loading"><button className="secondary-btn" onClick={()=>setSelectedEmployee(null)}><ArrowLeft size={15}/> Back to employees</button><div className="panel empty-state">Loading employee profile…</div></div> : <>
          <div className="page-heading employee-page-heading">
            <div><div className="eyebrow">PEOPLE & WORKFORCE</div><h1>Employee directory</h1><p>Manage employee records, face enrollment and attendance profiles.</p></div>
            <div className="employee-header-actions">
              <button className="secondary-btn" onClick={()=>setEmployeeImportModal(true)}><Upload size={15}/> Import</button>
              <button className="secondary-btn" onClick={()=>downloadEmployeeFile('csv')}><Download size={15}/> CSV</button>
              <button className="secondary-btn" onClick={()=>downloadEmployeeFile('xlsx')}><FileSpreadsheet size={15}/> Excel</button>
              <button className="primary-btn" onClick={() => setEmployeeModal(true)}><Plus size={17}/> Add employee</button>
            </div>
          </div>

          <div className="employee-stat-grid">
            <EmployeeStat label="Total employees" value={employeeStats?.total_employees} note="All employee records"/>
            <EmployeeStat label="Active employees" value={employeeStats?.active_employees} note="Eligible for attendance"/>
            <EmployeeStat label="Inactive employees" value={employeeStats?.inactive_employees} note="Historical records retained"/>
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
              <button className="icon-btn" onClick={refresh} title="Refresh directory" aria-label="Refresh directory"><RefreshCw size={17}/></button>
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
                  <button className="small-btn" onClick={()=>setSelectedEmployee(employee)} title="View employee profile"><Eye size={14}/><span>View</span></button>
                  <button className="small-btn" onClick={()=>openEmployeeEdit(employee)} title="Edit employee details">Edit</button>
                  <button className="small-btn" disabled={!employee.is_active} onClick={() => setCameraEmployee(employee)} title="Manage face enrollment"><Camera size={14}/><span>Face</span></button>
                  <button className="text-btn" onClick={() => toggleActive(employee)}>{employee.is_active ? 'Deactivate' : 'Reactivate'}</button>
                </div></td>
              </tr>)}
              {employees.length === 0 && <tr><td colSpan={6} className="empty-cell">{search || employeeDepartmentFilter !== 'all' || employeeStatusFilter !== 'all' || employeeFaceFilter !== 'all' ? 'No employees match these filters.' : 'No employees yet. Add your first employee to get started.'}</td></tr>}
            </tbody></table></div>
          </div>
        </>}
      </section>}

      {page === 'Departments' && <DepartmentManagementPage
        onViewEmployee={employee => { setSelectedEmployee(employee); setPage('Employees') }}
        onEditEmployee={openEmployeeEdit}
        refreshKey={dataRefreshVersion}
        onDataChanged={refresh}
      />}

      {page === 'Face terminal' && <FaceTerminal />}

      {page === 'Attendance' && <AttendancePage onViewEmployee={(employeeId)=>{const employee=allEmployees.find(item=>item.id===employeeId);if(employee){setSelectedEmployee(employee);setPage('Employees')}}} />}
      {page === 'Monthly reports' && <MonthlyReportsPage />}
      {page === 'Settings' && <AdminSettingsPage />}
      {page === 'Session review' && <SessionReviewPage />}
      {page === 'Testing' && <TestingPage employees={employees.filter(e=>e.is_active)} />}

      <footer>AttendEase · Employee Attendance Management · Phase 16</footer>
    </main>

        {employeeImportModal && <EmployeeImportModal onClose={()=>setEmployeeImportModal(false)} onComplete={async()=>{await refresh();setNotice('Employee import completed.')}}/>}
    {employeeModal && <EmployeeModal departments={departments} employees={allEmployees} loading={loading} onClose={() => setEmployeeModal(false)} onSave={saveEmployee}/>} 
    {departmentModal && <DepartmentModal loading={loading} onClose={() => setDepartmentModal(false)} onSave={saveDepartment}/>}
        {cameraEmployee && <FaceCaptureModal employee={cameraEmployee} onClose={() => setCameraEmployee(null)} onComplete={async () => {
      const employeeId=cameraEmployee.id
      setCameraEmployee(null); setNotice('Face template created successfully. Employee is ready for recognition.')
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
  </div>
}

function formatEmployeeDate(value: string) {
  if (!value) return '—'
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value.slice(0,10) : parsed.toLocaleDateString('en-IN',{day:'2-digit',month:'short',year:'numeric'})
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
    <div className="employee-profile-topbar"><button className="secondary-btn" onClick={onBack}><ArrowLeft size={15}/> Back to employees</button><span>Employee profile</span></div>
    <section className="panel employee-profile-hero">
      <div className="employee-profile-identity"><div className="employee-profile-avatar">{employee.full_name.slice(0,1).toUpperCase()}</div><div><div className="eyebrow">EMPLOYEE RECORD</div><h1>{employee.full_name}</h1><p>{employee.employee_code} · {employee.department_name || 'Unassigned department'}</p><div className="employee-profile-badges"><span className={employee.is_active?'status-badge active':'status-badge inactive'}>{employee.is_active?'Active':'Inactive'}</span><FaceEnrollmentBadge status={employee.face_enrollment_status}/></div></div></div>
      <div className="employee-profile-actions"><button className="secondary-btn" onClick={onEdit}>Edit details</button><button className="secondary-btn" onClick={onEnroll} disabled={!employee.is_active}><Camera size={15}/>{employee.recognition_ready?'Update face':'Start enrollment'}</button><button className="secondary-btn" onClick={onToggleStatus}>{employee.is_active?'Deactivate':'Reactivate'}</button></div>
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
          <td>{row.first_in?.slice(11,16)||'—'}</td><td>{row.last_out?.slice(11,16)|| (row.open_session?'Open':'—')}</td>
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
    <div className="employee-import-help"><p><strong>Required columns:</strong> Employee ID and Employee Name. Department is optional and must match an existing active department.</p><button className="text-action" type="button" onClick={downloadTemplate} disabled={busy}><Download size={14}/> Download sample CSV template</button></div>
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

function EmployeeModal({departments,employees,loading,onClose,onSave}:{departments:Department[];employees:Employee[];loading:boolean;onClose:()=>void;onSave:(p:{employee_code:string;full_name:string;department_id:number|null})=>void}) {
  const [code,setCode] = useState('')
  const [name,setName] = useState('')
  const [department,setDepartment] = useState('')
  const nameMatches=employees.filter(employee=>employee.full_name.trim().toLocaleLowerCase()===name.trim().toLocaleLowerCase())
  return <Modal title="Add employee" subtitle="Create an employee record before face enrollment." onClose={onClose}>
    <form onSubmit={e => {e.preventDefault(); onSave({employee_code:code.trim(),full_name:name.trim(),department_id:department ? Number(department) : null})}}>
      <label>Employee ID<input required value={code} onChange={e=>setCode(e.target.value)} placeholder="e.g. EMP001" pattern="[A-Za-z0-9_-]+" /></label>
      <label>Employee full name<input required value={name} onChange={e=>setName(e.target.value)} placeholder="Enter employee name"/></label>
      {nameMatches.length>0&&<div className="employee-duplicate-warning"><strong>Similar employee name found</strong><span>{nameMatches.map(employee=>employee.employee_code).join(', ')} already use this name. Confirm this is a different person before continuing. Employee names can legitimately repeat; employee IDs must be unique.</span></div>}
      <label>Department<select value={department} onChange={e=>setDepartment(e.target.value)}><option value="">Unassigned</option>{departments.map(d=><option key={d.id} value={d.id}>{d.name}</option>)}</select></label>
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
function Modal({title,subtitle,children,onClose}:{title:string;subtitle:string;children:ReactNode;onClose:()=>void}) {
  return <div className="modal-backdrop" onMouseDown={e=>{if(e.target===e.currentTarget)onClose()}}><div className="modal"><div className="modal-heading"><div><h2>{title}</h2><p>{subtitle}</p></div><button className="icon-btn" onClick={onClose}><X size={18}/></button></div>{children}</div></div>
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
      setCameraError(err instanceof Error?err.message:'Face enrollment failed')
    } finally {setSaving(false)}
  }

  return <Modal title="Face enrollment" subtitle={`${employee.full_name} · ${employee.employee_code}`} onClose={onClose}>
    <div className="camera-help">Capture five clear images. Ask the employee to face the camera and make small natural head movements between captures.</div>
    <div className="camera-frame"><video ref={videoRef} autoPlay playsInline muted/><div className="camera-overlay"><ScanFace size={62}/><span>Position face inside the frame</span></div></div>
    {cameraError && <div className="inline-error"><AlertCircle size={15}/>{cameraError}</div>}
    <div className="capture-progress"><span>Captured images</span><strong>{captures.length} / 5</strong></div>
    <div className="capture-dots">{Array.from({length:5},(_,i)=><i key={i} className={i<captures.length?'done':''}/>)}</div>
    <div className="form-actions">
      <button className="secondary-btn" onClick={()=>setCaptures([])} disabled={!captures.length}><Trash2 size={15}/> Retake all</button>
      <button className="secondary-btn" onClick={capture} disabled={captures.length>=5}><Camera size={15}/> Capture image</button>
      <button className="primary-btn" onClick={submit} disabled={captures.length<5||saving}>{saving?'Uploading...':'Save 5 images'}</button>
    </div>
    <p className="privacy-note"><ShieldCheck size={14}/> Captures are processed into a recognition template and stored in the company’s private enrollment area. Obtain employee notice/authorization and restrict access.</p>
  </Modal>
}

export default App
