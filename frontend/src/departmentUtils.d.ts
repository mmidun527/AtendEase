import type { Employee } from './api'

export type DepartmentEmployeeFilters = {
  search?: string
  status?: 'all' | 'active' | 'inactive'
  faceStatus?: 'all' | Employee['face_enrollment_status']
  sortBy?: 'employee_code' | 'full_name'
}

export function getDepartmentMetrics(employees?: Employee[]): {
  total: number
  active: number
  inactive: number
  faceEnrolled: number
  faceNeedsAttention: number
  unassigned: number
  activeAssigned: number
}
export function filterDepartmentEmployees(
  employees?: Employee[],
  filters?: DepartmentEmployeeFilters,
): Employee[]
export function getSelectedEmployeeCounts(employees?: Employee[], selectedIds?: number[]): {
  total: number
  active: number
  inactive: number
}
export function validateDepartmentName(name: string): string | null
export function validateAssignmentReason(reason: string): string | null
