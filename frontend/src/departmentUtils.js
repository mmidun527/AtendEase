export function getDepartmentMetrics(employees = []) {
  const rows = Array.isArray(employees) ? employees : []
  return {
    total: rows.length,
    active: rows.filter(employee => employee.is_active).length,
    inactive: rows.filter(employee => !employee.is_active).length,
    faceEnrolled: rows.filter(employee => employee.face_enrollment_status === 'complete').length,
    faceNeedsAttention: rows.filter(employee => employee.face_enrollment_status !== 'complete').length,
    unassigned: rows.filter(employee => employee.department_id == null).length,
    activeAssigned: rows.filter(employee => employee.is_active && employee.department_id != null).length,
  }
}

export function filterDepartmentEmployees(employees = [], filters = {}) {
  const search = String(filters.search || '').trim().toLocaleLowerCase()
  const status = filters.status || 'all'
  const faceStatus = filters.faceStatus || 'all'
  const sortBy = filters.sortBy || 'employee_code'
  return (Array.isArray(employees) ? employees : [])
    .filter(employee => !search ||
      String(employee.employee_code || '').toLocaleLowerCase().includes(search) ||
      String(employee.full_name || '').toLocaleLowerCase().includes(search))
    .filter(employee => status === 'all' ||
      (status === 'active' ? employee.is_active : !employee.is_active))
    .filter(employee => faceStatus === 'all' || employee.face_enrollment_status === faceStatus)
    .slice()
    .sort((a, b) => sortBy === 'full_name'
      ? String(a.full_name || '').localeCompare(String(b.full_name || ''))
      : String(a.employee_code || '').localeCompare(String(b.employee_code || '')))
}

export function getSelectedEmployeeCounts(employees = [], selectedIds = []) {
  const selected = new Set(selectedIds)
  const rows = (Array.isArray(employees) ? employees : [])
    .filter(employee => selected.has(employee.id))
  const active = rows.filter(employee => employee.is_active).length
  return { total: rows.length, active, inactive: rows.length - active }
}

export function validateDepartmentName(name) {
  const value = String(name || '').trim()
  if (!value) return 'Department name is required.'
  if (value.length > 100) return 'Department name must be 100 characters or fewer.'
  return null
}

export function validateAssignmentReason(reason) {
  return String(reason || '').trim().length < 3
    ? 'Enter a reason with at least 3 characters.'
    : null
}
