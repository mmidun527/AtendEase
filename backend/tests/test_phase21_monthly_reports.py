from datetime import date, datetime, time, timedelta

import pytest
from openpyxl import load_workbook
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import models
from app.database import Base
from app.report_service import (
    _filter_monthly_report,
    aggregate_monthly_analytics,
    build_advanced_monthly_report,
    build_monthly_report,
)
from app.report_export import create_monthly_workbook


def make_db():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    return factory()


def setup_company(db, name="Phase 21 Reports"):
    company = models.Company(name=name)
    db.add(company)
    db.flush()
    db.info["company_id"] = company.id
    department = models.Department(name="Production")
    settings = models.AttendanceSettings(
        standard_required_hours=8,
        night_required_hours=7,
        night_window_start=time(1, 30),
        night_window_end=time(8, 30),
        ot_minimum_minutes=60,
        ot_half_hour_threshold=30,
        attendance_day_start=time(0, 0),
    )
    db.add_all([department, settings])
    db.flush()
    return company, department


def add_employee(db, code, name, department=None, *, active=True):
    employee = models.Employee(
        employee_code=code,
        full_name=name,
        department_id=department.id if department else None,
        is_active=active,
        created_at=datetime(2020, 1, 1),
    )
    db.add(employee)
    db.flush()
    return employee


def add_punch(db, employee, event_type, stamp, *, voided=False):
    event = models.PunchEvent(
        employee_id=employee.id,
        event_type=event_type,
        occurred_at=stamp,
        source="phase21_test",
        confidence=0.98,
        is_voided=voided,
    )
    db.add(event)
    db.flush()
    return event


def test_monthly_report_reuses_canonical_day_logic_for_calendar_future_and_open_sessions():
    db = make_db()
    _, production = setup_company(db)
    complete = add_employee(db, "P21-001", "Completed", production)
    unassigned = add_employee(db, "P21-002", "Unassigned", None)
    open_session = add_employee(db, "P21-003", "In progress", production)
    inactive = add_employee(db, "P21-004", "Inactive", production, active=False)

    # June 2 is an explicit weekly off; weekday inference is intentionally not used.
    db.add(models.AttendanceCalendarDay(
        calendar_date=date(2026, 6, 2),
        title="Scheduled weekly off",
        day_type="weekly_off",
        created_by="admin",
    ))
    add_punch(db, complete, "IN", datetime(2026, 6, 1, 9, 0))
    add_punch(db, complete, "OUT", datetime(2026, 6, 1, 17, 0))
    add_punch(db, complete, "IN", datetime(2026, 6, 2, 9, 0))
    add_punch(db, complete, "OUT", datetime(2026, 6, 2, 17, 0))
    add_punch(db, unassigned, "IN", datetime(2026, 6, 3, 9, 0))
    add_punch(db, unassigned, "OUT", datetime(2026, 6, 3, 17, 0))
    add_punch(db, open_session, "IN", datetime(2026, 6, 3, 10, 0))
    # Voided events must not affect the calculation.
    add_punch(db, inactive, "IN", datetime(2026, 6, 1, 8, 0), voided=True)
    add_punch(db, inactive, "OUT", datetime(2026, 6, 1, 18, 0), voided=True)
    db.commit()

    report = build_monthly_report(db, 2026, 6, as_of_date=date(2026, 6, 3))
    by_code = {row["employee_code"]: row for row in report["summary"]}
    assert set(by_code) == {"P21-001", "P21-002", "P21-003"}

    assert by_code["P21-001"]["scheduled_workdays"] == 2
    assert by_code["P21-001"]["present_scheduled_days"] == 1
    assert by_code["P21-001"]["worked_on_off_days"] == 1
    assert by_code["P21-001"]["absent_days"] == 1
    assert by_code["P21-002"]["department"] == ""
    assert by_code["P21-002"]["days_present"] == 1
    assert by_code["P21-003"]["incomplete_days"] == 1
    assert by_code["P21-003"]["total_extra_minutes"] == 0


    future_row = next(
        row for row in report["daily"]
        if row["employee_code"] == "P21-001" and row["work_date"] == "2026-06-04"
    )
    assert future_row["status"] == "upcoming"
    assert future_row["is_upcoming"] is True
    assert future_row["is_absent"] is False
    db.close()



def test_monthly_report_excludes_employees_created_after_period_end():
    db = make_db()
    _, production = setup_company(db)
    created_after_period = add_employee(
        db, "P21-FUTURE", "Created After Month", production,
        active=True,
    )
    created_after_period.created_at = datetime(2026, 7, 1)
    db.commit()

    report = build_monthly_report(db, 2026, 6, as_of_date=date(2026, 6, 30))
    assert "P21-FUTURE" not in {row["employee_code"] for row in report["summary"]}
    assert not any(row["employee_code"] == "P21-FUTURE" for row in report["daily"])
    db.close()


def test_monthly_analytics_aggregates_departments_and_unassigned_without_dropping_company_totals():
    summary = [
        {
            "employee_id": 1, "employee_code": "A", "full_name": "A",
            "department_id": 10, "department": "Production", "is_active": True,
            "scheduled_workdays": 2, "present_scheduled_days": 1,
            "days_present": 1, "absent_days": 1, "short_hours_days": 1,
            "days_with_records": 1, "total_worked_minutes": 420,
            "total_ot_minutes": 0, "total_ot_hours": 0, "attendance_percentage": 50,
            "total_short_minutes": 60,
        },
        {
            "employee_id": 2, "employee_code": "B", "full_name": "B",
            "department_id": None, "department": "", "is_active": True,
            "scheduled_workdays": 2, "present_scheduled_days": 2,
            "days_present": 2, "absent_days": 0, "short_hours_days": 0,
            "days_with_records": 2, "total_worked_minutes": 960,
            "total_ot_minutes": 60, "total_ot_hours": 1, "attendance_percentage": 100,
            "total_short_minutes": 0,
        },
        {
            "employee_id": 3, "employee_code": "C", "full_name": "C",
            "department_id": 10, "department": "Production", "is_active": False,
            "scheduled_workdays": 2, "present_scheduled_days": 2,
            "days_present": 2, "absent_days": 0, "short_hours_days": 0,
            "days_with_records": 2, "total_worked_minutes": 960,
            "total_ot_minutes": 0, "total_ot_hours": 0, "attendance_percentage": 100,
            "total_short_minutes": 0,
        },
    ]
    daily = [
        {
            "employee_id": employee_id, "work_date": "2026-06-01",
            "is_scheduled_workday": True, "has_punch": present,
            "is_absent": not present, "ot_hours": 0,
        }
        for employee_id, present in [(1, True), (2, True)]
    ]
    result = aggregate_monthly_analytics(summary, daily, 2026, 6, date(2026, 6, 1))

    assert result["company_summary"]["active_employee_count"] == 2
    assert result["company_summary"]["scheduled_workdays"] == 4
    assert result["company_summary"]["present_days"] == 3
    assert result["company_summary"]["absent_days"] == 1
    assert result["company_summary"]["attendance_percentage"] == 75.0
    assert result["company_summary"]["short_hours_occurrences"] == 1

    unassigned = next(row for row in result["departments"] if row["department_id"] is None)
    assert unassigned["department"] == "Unassigned"
    assert unassigned["total_employees"] == 1
    assert unassigned["attendance_percentage"] == 100.0
    assert len(result["daily_trend"]) == 1


def test_monthly_filter_validation_and_tenant_scope():
    db = make_db()
    company, production = setup_company(db)
    worker = add_employee(db, "P21-010", "Company Worker", production)
    foreign = models.Company(name="Foreign company")
    db.add(foreign)
    db.flush()
    db.info["company_id"] = foreign.id
    foreign_department = models.Department(name="Foreign department")
    foreign_employee = add_employee(db, "P21-999", "Foreign Worker", foreign_department)
    db.commit()

    db.info["company_id"] = company.id
    report = build_monthly_report(db, 2026, 6, as_of_date=date(2026, 6, 1))
    assert [row["employee_id"] for row in report["summary"]] == [worker.id]

    filtered = _filter_monthly_report(db, report, production.id, None)
    assert [row["employee_id"] for row in filtered["summary"]] == [worker.id]
    unassigned = _filter_monthly_report(db, report, 0, None)
    assert unassigned["summary"] == []
    with pytest.raises(ValueError, match="positive integer"):
        _filter_monthly_report(db, report, None, 0)
    with pytest.raises(LookupError, match="Department not found"):
        _filter_monthly_report(db, report, 99999, None)
    with pytest.raises(LookupError, match="Employee not found"):
        _filter_monthly_report(db, report, None, foreign_employee.id)
    db.close()


def test_advanced_monthly_report_includes_previous_month_and_export_sheets():
    db = make_db()
    company, production = setup_company(db)
    employee = add_employee(db, "P21-020", "Monthly Employee", production)
    add_punch(db, employee, "IN", datetime(2026, 6, 1, 9, 0))
    add_punch(db, employee, "OUT", datetime(2026, 6, 1, 17, 0))
    add_punch(db, employee, "IN", datetime(2026, 5, 1, 9, 0))
    add_punch(db, employee, "OUT", datetime(2026, 5, 1, 17, 0))
    db.commit()

    report = build_advanced_monthly_report(db, 2026, 6)
    assert report["company_name"] == company.name
    assert report["previous_month"]["year"] == 2026
    assert report["previous_month"]["month"] == 5
    assert "company_summary" in report["previous_month"]
    assert report["company_summary"]["present_days"] == 1

    workbook_stream = create_monthly_workbook(report, [])
    workbook = load_workbook(workbook_stream, data_only=True)
    assert workbook.sheetnames == [
        "Monthly Overview",
        "Department Summary",
        "Employee Summary",
        "Daily Attendance",
        "Monthly Summary",
        "Daily Details",
        "Punch Log",
    ]
    assert workbook["Monthly Overview"].cell(1, 1).value == "MONTHLY ATTENDANCE OVERVIEW"
    assert workbook["Employee Summary"].max_row >= 5
    assert workbook["Daily Attendance"].cell(5, 12).value == "00:00"
    assert workbook["Punch Log"].cell(5, 1).value == "No punch events in this reporting period."
    db.close()
