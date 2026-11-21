from datetime import date, datetime

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import models
from app.database import Base
from app.department_service import (
    change_employee_department,
    ensure_initial_assignment,
)
from app.report_service import (
    _filter_monthly_report,
    build_monthly_report,
)


def make_db():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    return factory()


def setup_company(db):
    company = models.Company(name="Phase 22 Test Company")
    db.add(company)
    db.flush()
    db.info["company_id"] = company.id
    production = models.Department(name="Production")
    assembly = models.Department(name="Assembly")
    inspection = models.Department(name="Inspection")
    db.add_all([production, assembly, inspection, models.AttendanceSettings()])
    db.flush()
    return company, production, assembly, inspection


def add_employee(db, code="P22-001", department=None):
    employee = models.Employee(
        employee_code=code,
        full_name="Test Employee",
        department_id=department.id if department else None,
        created_at=datetime(2026, 6, 1, 9, 0),
    )
    db.add(employee)
    db.flush()
    return employee


def test_initial_assignment_is_idempotent_and_uses_employment_start_date():
    db = make_db()
    _, production, _, _ = setup_company(db)
    employee = add_employee(db, department=production)

    first = ensure_initial_assignment(db, employee, actor="admin")
    second = ensure_initial_assignment(db, employee, actor="admin")

    assert first.id == second.id
    assert first.department_id == production.id
    assert first.effective_from == date(2026, 6, 1)
    assert first.effective_to is None
    assert db.query(models.EmployeeDepartmentAssignment).filter(
        models.EmployeeDepartmentAssignment.employee_id == employee.id
    ).count() == 1
    db.close()


def test_transfer_closes_previous_period_and_opens_new_period_exclusively():
    db = make_db()
    _, production, assembly, _ = setup_company(db)
    employee = add_employee(db, department=production)
    baseline = ensure_initial_assignment(db, employee, actor="admin")

    moved = change_employee_department(
        db, employee, assembly.id, actor="admin",
        reason="Department transfer", effective_from=date(2026, 6, 16),
    )

    assert baseline.effective_to == date(2026, 6, 16)
    assert moved.effective_from == date(2026, 6, 16)
    assert moved.effective_to is None
    assert employee.department_id == assembly.id
    assert baseline.effective_from <= date(2026, 6, 15) < baseline.effective_to
    assert not (baseline.effective_from <= date(2026, 6, 16) < baseline.effective_to)
    assert moved.effective_from <= date(2026, 6, 16)
    db.close()


def test_same_day_transfer_updates_the_open_period_without_zero_length_ranges():
    db = make_db()
    _, production, assembly, inspection = setup_company(db)
    employee = add_employee(db, department=production)
    ensure_initial_assignment(db, employee, actor="admin")

    change_employee_department(
        db, employee, assembly.id, actor="admin",
        reason="First move", effective_from=date(2026, 6, 16),
    )
    same_day = change_employee_department(
        db, employee, inspection.id, actor="admin",
        reason="Corrected same-day allocation", effective_from=date(2026, 6, 16),
    )

    rows = db.query(models.EmployeeDepartmentAssignment).filter(
        models.EmployeeDepartmentAssignment.employee_id == employee.id
    ).order_by(models.EmployeeDepartmentAssignment.effective_from).all()
    assert len(rows) == 2
    assert rows[0].department_id == production.id
    assert rows[0].effective_to == date(2026, 6, 16)
    assert rows[1].department_id == inspection.id
    assert rows[1].effective_from == date(2026, 6, 16)
    assert rows[1].effective_to is None
    assert same_day.id == rows[1].id
    assert employee.department_id == inspection.id
    db.close()


def test_department_change_requires_a_reason_and_preserves_current_assignment():
    db = make_db()
    _, production, assembly, _ = setup_company(db)
    employee = add_employee(db, department=production)
    baseline = ensure_initial_assignment(db, employee, actor="admin")

    with pytest.raises(ValueError, match="reason is required"):
        change_employee_department(
            db, employee, assembly.id, actor="admin",
            reason="   ", effective_from=date(2026, 6, 16),
        )

    assert employee.department_id == production.id
    assert baseline.effective_to is None
    db.close()


def test_monthly_daily_rows_use_department_on_each_work_date():
    db = make_db()
    _, production, assembly, _ = setup_company(db)
    employee = add_employee(db, department=production)
    ensure_initial_assignment(db, employee, actor="admin")
    change_employee_department(
        db, employee, assembly.id, actor="admin",
        reason="Moved to Assembly", effective_from=date(2026, 6, 16),
    )
    db.commit()

    report = build_monthly_report(
        db, 2026, 6, as_of_date=date(2026, 6, 16)
    )
    employee_days = {
        row["work_date"]: row for row in report["daily"]
        if row["employee_id"] == employee.id
    }

    assert employee_days["2026-06-15"]["department_id"] == production.id
    assert employee_days["2026-06-15"]["department"] == "Production"
    assert employee_days["2026-06-16"]["department_id"] == assembly.id
    assert employee_days["2026-06-16"]["department"] == "Assembly"
    assert report["summary"][0]["department"] == "Multiple departments"
    db.close()


def test_monthly_department_filter_selects_only_matching_historical_days():
    db = make_db()
    _, production, assembly, _ = setup_company(db)
    employee = add_employee(db, department=production)
    ensure_initial_assignment(db, employee, actor="admin")
    change_employee_department(
        db, employee, assembly.id, actor="admin",
        reason="Moved to Assembly", effective_from=date(2026, 6, 16),
    )
    report = build_monthly_report(
        db, 2026, 6, as_of_date=date(2026, 6, 16)
    )

    production_report = _filter_monthly_report(db, report, production.id, None)
    assembly_report = _filter_monthly_report(db, report, assembly.id, None)

    assert production_report["employee_count"] == 1
    assert {row["work_date"] for row in production_report["daily"]} == {
        f"2026-06-{day:02d}" for day in range(1, 16)
    }
    assert assembly_report["employee_count"] == 1
    assert {row["work_date"] for row in assembly_report["daily"]} == {
        f"2026-06-{day:02d}" for day in range(16, 31)
    }
    db.close()


def test_assignment_history_and_employee_queries_remain_company_scoped():
    db = make_db()
    company, production, _, _ = setup_company(db)
    employee = add_employee(db, department=production)
    ensure_initial_assignment(db, employee, actor="admin")

    foreign_company = models.Company(name="Other Company")
    db.add(foreign_company)
    db.flush()
    db.info["company_id"] = foreign_company.id
    foreign_department = models.Department(name="Foreign")
    db.add(foreign_department)
    foreign_employee = add_employee(db, code="P22-999", department=foreign_department)
    ensure_initial_assignment(db, foreign_employee, actor="foreign_admin")
    db.commit()

    db.info["company_id"] = company.id
    visible_employees = db.query(models.Employee).all()
    visible_assignments = db.query(models.EmployeeDepartmentAssignment).all()
    assert [row.id for row in visible_employees] == [employee.id]
    assert all(row.company_id == company.id for row in visible_assignments)
    db.close()
