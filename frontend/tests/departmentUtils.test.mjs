import test from 'node:test'
import assert from 'node:assert/strict'
import {
  filterDepartmentEmployees,
  getDepartmentMetrics,
  getSelectedEmployeeCounts,
  validateAssignmentReason,
  validateDepartmentName,
} from '../src/departmentUtils.js'

const employees = [
  { id: 1, employee_code: 'EMP02', full_name: 'Bala Kumar', department_id: 5, is_active: true, face_enrollment_status: 'complete' },
  { id: 2, employee_code: 'EMP01', full_name: 'Arun Kumar', department_id: 5, is_active: false, face_enrollment_status: 'not_enrolled' },
  { id: 3, employee_code: 'EMP03', full_name: 'Anu Devi', department_id: null, is_active: true, face_enrollment_status: 'needs_attention' },
]

test('department metrics count active, inactive, face enrollment and unassigned staff', () => {
  assert.deepEqual(getDepartmentMetrics(employees), {
    total: 3,
    active: 2,
    inactive: 1,
    faceEnrolled: 1,
    faceNeedsAttention: 2,
    unassigned: 1,
    activeAssigned: 1,
  })
})

test('department employee filters search by code/name and apply employment/face status', () => {
  assert.deepEqual(
    filterDepartmentEmployees(employees, {
      search: 'arun',
      status: 'inactive',
      faceStatus: 'not_enrolled',
      sortBy: 'employee_code',
    }).map(employee => employee.id),
    [2],
  )
  assert.deepEqual(
    filterDepartmentEmployees(employees, { status: 'active' }).map(employee => employee.id),
    [1, 3],
  )
})

test('department selection counts active and inactive employees', () => {
  assert.deepEqual(getSelectedEmployeeCounts(employees, [1, 2, 999]), {
    total: 2,
    active: 1,
    inactive: 1,
  })
})

test('department name validation trims and enforces the 100 character limit', () => {
  assert.equal(validateDepartmentName('  Production  '), null)
  assert.equal(validateDepartmentName('   '), 'Department name is required.')
  assert.equal(validateDepartmentName('x'.repeat(101)), 'Department name must be 100 characters or fewer.')
})

test('allocation reason validation rejects blank and too-short reasons', () => {
  assert.ok(validateAssignmentReason(' '))
  assert.ok(validateAssignmentReason('no'))
  assert.equal(validateAssignmentReason('Staffing update'), null)
})
