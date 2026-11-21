"""Shared business rules for effective-dated employee department assignments."""

from datetime import date, datetime
from zoneinfo import ZoneInfo

from sqlalchemy.orm import Session

from . import models


IST = ZoneInfo("Asia/Kolkata")


def india_business_date() -> date:
    """Return the current business date in the company's India timezone."""
    return datetime.now(IST).date()


def ensure_initial_assignment(
    db: Session,
    employee: models.Employee,
    *,
    actor: str = "system",
    reason: str = "Initial department assignment",
    effective_from: date | None = None,
) -> models.EmployeeDepartmentAssignment:
    """Create the first assignment only when this employee has no history."""
    existing = (
        db.query(models.EmployeeDepartmentAssignment)
        .filter(models.EmployeeDepartmentAssignment.employee_id == employee.id)
        .order_by(
            models.EmployeeDepartmentAssignment.effective_from.desc(),
            models.EmployeeDepartmentAssignment.id.desc(),
        )
        .first()
    )
    if existing is not None:
        return existing

    start_date = effective_from
    if start_date is None:
        start_date = (
            employee.created_at.date()
            if employee.created_at is not None
            else india_business_date()
        )
    assignment = models.EmployeeDepartmentAssignment(
        employee_id=employee.id,
        department_id=employee.department_id,
        effective_from=start_date,
        effective_to=None,
        created_by=actor,
        reason=reason,
    )
    db.add(assignment)
    db.flush()
    return assignment


def change_employee_department(
    db: Session,
    employee: models.Employee,
    department_id: int | None,
    *,
    actor: str,
    reason: str,
    effective_from: date | None = None,
) -> models.EmployeeDepartmentAssignment | None:
    """Close the current half-open period and open its successor atomically.

    Assignment periods use [effective_from, effective_to): the start is
    inclusive and the end date is exclusive. A second change on the same
    India-local business date updates that day's open row rather than
    creating a zero-length range.
    """
    reason = (reason or "").strip()
    if not reason:
        raise ValueError("A reason is required for department changes")

    effective_date = effective_from or india_business_date()
    current = (
        db.query(models.EmployeeDepartmentAssignment)
        .filter(
            models.EmployeeDepartmentAssignment.employee_id == employee.id,
            models.EmployeeDepartmentAssignment.effective_to.is_(None),
        )
        .order_by(
            models.EmployeeDepartmentAssignment.effective_from.desc(),
            models.EmployeeDepartmentAssignment.id.desc(),
        )
        .with_for_update()
        .first()
    )

    if current is None:
        baseline_date = (
            employee.created_at.date()
            if employee.created_at is not None
            else effective_date
        )
        if baseline_date > effective_date:
            baseline_date = effective_date
        current = models.EmployeeDepartmentAssignment(
            employee_id=employee.id,
            department_id=employee.department_id,
            effective_from=baseline_date,
            effective_to=None,
            created_by="phase22_baseline",
            reason="Baseline created before first recorded department change",
        )
        db.add(current)
        db.flush()

    if current.department_id == department_id and employee.department_id == department_id:
        return None

    if current.effective_from > effective_date:
        raise ValueError("A future department assignment already exists")

    # Reject malformed overlapping history rather than silently rewriting it.
    overlapping = (
        db.query(models.EmployeeDepartmentAssignment)
        .filter(
            models.EmployeeDepartmentAssignment.employee_id == employee.id,
            models.EmployeeDepartmentAssignment.id != current.id,
            models.EmployeeDepartmentAssignment.effective_from <= effective_date,
        )
        .all()
    )
    for row in overlapping:
        if row.effective_to is None or row.effective_to > effective_date:
            raise ValueError("Existing department assignment history overlaps this effective date")

    if current.effective_from == effective_date:
        current.department_id = department_id
        current.created_by = actor
        current.reason = reason
        assignment = current
    else:
        current.effective_to = effective_date
        db.flush()
        assignment = models.EmployeeDepartmentAssignment(
            employee_id=employee.id,
            department_id=department_id,
            effective_from=effective_date,
            effective_to=None,
            created_by=actor,
            reason=reason,
        )
        db.add(assignment)

    employee.department_id = department_id
    db.flush()
    return assignment
