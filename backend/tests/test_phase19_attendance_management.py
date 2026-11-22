from datetime import date, datetime, time, timedelta
from io import BytesIO, StringIO

from openpyxl import load_workbook
import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import main as api_main, models
from app.attendance_management import (
    build_attendance_analytics,
    build_attendance_rows,
    export_rows,
    query_punch_events,
)
from app.attendance_service import now_ist_naive
from app.database import Base


def make_db():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    Base.metadata.create_all(engine)
    return factory()


def setup_company(db):
    company = models.Company(name="Phase 19 Test Company")
    db.add(company)
    db.flush()
    db.info["company_id"] = company.id
    production = models.Department(name="Production")
    assembly = models.Department(name="Assembly")
    settings = models.AttendanceSettings(
        standard_required_hours=8,
        night_required_hours=7,
        night_window_start=time(1, 30),
        night_window_end=time(8, 30),
        ot_minimum_minutes=0,
        ot_half_hour_threshold=30,
        attendance_day_start=time(4, 0),
    )
    db.add_all([production, assembly, settings])
    db.flush()
    return company, production, assembly


def add_employee(db, code, name, department):
    employee = models.Employee(
        employee_code=code,
        full_name=name,
        department_id=department.id if department else None,
        created_at=datetime(2020, 1, 1),
    )
    db.add(employee)
    db.flush()
    return employee


def add_punch(db, employee, event_type, at, *, voided=False, source="auto_face"):
    event = models.PunchEvent(
        employee_id=employee.id,
        event_type=event_type,
        occurred_at=at,
        source=source,
        confidence=0.95,
        is_voided=voided,
        voided_at=at if voided else None,
        voided_by="admin" if voided else None,
        void_reason="Duplicate scan" if voided else None,
    )
    db.add(event)
    db.flush()
    return event


def test_daily_rows_use_existing_calculator_department_labels_and_date_boundary():
    db = make_db()
    _, production, assembly = setup_company(db)
    target = now_ist_naive().date() - timedelta(days=1)
    worker = add_employee(db, "P19-001", "Completed Worker", production)
    short = add_employee(db, "P19-002", "Short Hours Worker", production)
    open_worker = add_employee(db, "A19-001", "Open Session Worker", assembly)
    absent = add_employee(db, "A19-002", "Absent Worker", assembly)

    # The configured work-date boundary is 04:00. These events belong to target.
    add_punch(db, worker, "IN", datetime.combine(target, time(8, 0)))
    add_punch(db, worker, "OUT", datetime.combine(target, time(16, 30)))
    add_punch(db, short, "IN", datetime.combine(target, time(9, 0)))
    add_punch(db, short, "OUT", datetime.combine(target, time(15, 0)))
    add_punch(db, open_worker, "IN", datetime.combine(target, time(10, 0)))

    rows = build_attendance_rows(db, target, target)
    by_code = {row["employee_code"]: row for row in rows}
    assert set(by_code) == {"P19-001", "P19-002", "A19-001", "A19-002"}
    assert by_code["P19-001"]["department"] == "Production"
    assert by_code["P19-001"]["total_minutes"] == 510
    assert by_code["P19-001"]["extra_minutes"] == 30
    assert by_code["P19-001"]["ot_hours"] == 0.5
    assert by_code["P19-001"]["status"] == "completed"
    assert by_code["P19-002"]["extra_minutes"] == -120
    assert by_code["P19-002"]["status"] == "short_hours"
    assert by_code["A19-001"]["open_session"] is True
    assert by_code["A19-001"]["extra_minutes"] == 0
    assert by_code["A19-001"]["status"] == "in_progress"
    assert by_code["A19-002"]["is_absent"] is True
    assert by_code["A19-002"]["status"] == "absent"

    filtered = build_attendance_rows(db, target, target, department_id=production.id)
    assert {row["employee_code"] for row in filtered} == {"P19-001", "P19-002"}
    searched = build_attendance_rows(db, target, target, search="open session")
    assert [row["employee_code"] for row in searched] == ["A19-001"]
    short_rows = build_attendance_rows(db, target, target, status="short_hours")
    assert [row["employee_code"] for row in short_rows] == ["P19-002"]
    db.close()


def test_attendance_analytics_counts_only_scheduled_employee_days_and_excludes_other_tenant():
    db = make_db()
    company, production, assembly = setup_company(db)
    target = now_ist_naive().date() - timedelta(days=1)
    present = add_employee(db, "AN-001", "Present", production)
    short = add_employee(db, "AN-002", "Short", production)
    absent = add_employee(db, "AN-003", "Absent", assembly)
    add_punch(db, present, "IN", datetime.combine(target, time(8, 0)))
    add_punch(db, present, "OUT", datetime.combine(target, time(16, 0)))
    add_punch(db, short, "IN", datetime.combine(target, time(9, 0)))
    add_punch(db, short, "OUT", datetime.combine(target, time(15, 0)))

    other = models.Company(name="Other tenant")
    db.add(other)
    db.flush()
    db.info["company_id"] = other.id
    foreign_department = models.Department(name="Foreign")
    foreign_employee = add_employee(db, "FOREIGN-1", "Foreign Employee", foreign_department)
    add_punch(db, foreign_employee, "IN", datetime.combine(target, time(7, 0)))
    add_punch(db, foreign_employee, "OUT", datetime.combine(target, time(17, 0)))
    db.commit()
    db.info["company_id"] = company.id

    report = build_attendance_analytics(db, target, target)
    assert report["summary"]["active_employees"] == 3
    assert report["summary"]["scheduled_employee_days"] == 3
    assert report["summary"]["present_employee_days"] == 2
    assert report["summary"]["absent_employee_days"] == 1
    assert report["summary"]["short_hours_employee_days"] == 1
    assert report["summary"]["attendance_percentage"] == 66.7
    assert report["summary"]["total_overtime_hours"] == 0.0
    assert len(report["employees"]) == 3
    assert all(item["employee_code"] != "FOREIGN-1" for item in report["employees"])

    scoped = build_attendance_analytics(db, target, target, department_id=production.id)
    assert scoped["summary"]["scheduled_employee_days"] == 2
    assert scoped["summary"]["present_employee_days"] == 2
    assert all(item["department"] == "Production" for item in scoped["departments"])
    db.close()


def test_punch_log_filters_keep_valid_and_voided_records_and_order_by_timestamp():
    db = make_db()
    _, production, assembly = setup_company(db)
    target = now_ist_naive().date() - timedelta(days=1)
    employee = add_employee(db, "PL-001", "Punch Log Person", production)
    other = add_employee(db, "PL-002", "Other Person", assembly)
    valid_in = add_punch(db, employee, "IN", datetime.combine(target, time(8, 0)))
    add_punch(db, employee, "OUT", datetime.combine(target, time(16, 0)))
    voided = add_punch(
        db, employee, "IN", datetime.combine(target, time(8, 1)), voided=True
    )
    add_punch(db, other, "IN", datetime.combine(target, time(7, 0)))

    records = query_punch_events(
        db, work_date=target, search="Punch Log", department_id=production.id,
        event_type="IN", record_status="valid", sort="asc",
    )
    assert len(records) == 1
    assert records[0]["id"] == valid_in.id
    assert records[0]["record_status"] == "valid"
    assert records[0]["department"] == "Production"

    time_filtered = query_punch_events(
        db, work_date=target, employee_id=employee.id,
        time_from=time(7, 30), time_to=time(8, 30),
        event_type="IN", record_status="valid",
    )
    assert len(time_filtered) == 1
    assert time_filtered[0]["id"] == valid_in.id
    with pytest.raises(ValueError, match="Time To"):
        query_punch_events(
            db, work_date=target, time_from=time(17, 0), time_to=time(8, 0)
        )

    voided_records = query_punch_events(
        db, work_date=target, employee_id=employee.id, record_status="voided"
    )
    assert len(voided_records) == 1
    assert voided_records[0]["id"] == voided.id
    assert voided_records[0]["is_voided"] is True

    descending = query_punch_events(db, work_date=target, employee_id=employee.id, sort="desc")
    assert descending[0]["occurred_at"] >= descending[-1]["occurred_at"]
    db.close()


def test_employee_creation_date_excludes_pre_creation_attendance_rows():
    db = make_db()
    _, production, _ = setup_company(db)
    employee = models.Employee(
        employee_code="CREATED-001",
        full_name="Newly Created Employee",
        department_id=production.id,
        created_at=datetime(2026, 6, 3, 12, 0),
    )
    db.add(employee)
    db.commit()

    rows = build_attendance_rows(db, date(2026, 6, 1), date(2026, 6, 4))
    employee_rows = [row for row in rows if row["employee_code"] == "CREATED-001"]
    assert [row["work_date"] for row in employee_rows] == ["2026-06-03", "2026-06-04"]
    db.close()


def test_future_day_is_upcoming_not_absent_and_preserves_calendar_status():
    db = make_db()
    _, production, _ = setup_company(db)
    future = now_ist_naive().date() + timedelta(days=2)
    employee = add_employee(db, "FUT-001", "Future Employee", production)
    result = api_main.attendance_day(future, db, type("Admin", (), {"company_id": 1})())
    assert result["employees"][0]["status"] == "upcoming"
    assert result["employees"][0]["is_absent"] is False
    assert result["totals"]["absent"] == 0

    db.add(models.AttendanceCalendarDay(
        calendar_date=future, title="Company Holiday", day_type="holiday",
        created_by="admin",
    ))
    db.commit()
    result = api_main.attendance_day(future, db, type("Admin", (), {"company_id": 1})())
    assert result["employees"][0]["status"] == "holiday"
    assert result["employees"][0]["is_calendar_off"] is True
    db.close()


def test_night_shift_required_hours_still_use_the_existing_continuous_window_rule():
    db = make_db()
    _, production, _ = setup_company(db)
    target = now_ist_naive().date() - timedelta(days=1)
    employee = add_employee(db, "NIGHT-001", "Night Shift Employee", production)
    add_punch(db, employee, "IN", datetime.combine(target, time(23, 0)))
    add_punch(db, employee, "OUT", datetime.combine(target + timedelta(days=1), time(8, 30)))

    row = build_attendance_rows(db, target, target)[0]
    assert row["required_minutes"] == 7 * 60
    assert row["total_minutes"] == 9 * 60 + 30
    assert row["extra_minutes"] == 150
    assert row["ot_hours"] == 2.5
    db.close()


def test_csv_and_xlsx_export_helpers_create_readable_files():
    headers = ["Employee ID", "Working Hours", "Extra Minutes"]
    rows = [["EXP-001", "08:30", -30]]
    csv_file, csv_type, csv_name = export_rows([], "csv", headers, rows, "attendance", "Daily")
    assert isinstance(csv_file, BytesIO)
    assert csv_type.startswith("text/csv")
    assert csv_name == "attendance.csv"
    assert b"EXP-001" in csv_file.getvalue()
    assert b"-30" in csv_file.getvalue()

    xlsx_file, xlsx_type, xlsx_name = export_rows([], "xlsx", headers, rows, "attendance", "Daily")
    workbook = load_workbook(xlsx_file, data_only=True)
    sheet = workbook["Daily"]
    assert sheet.cell(2, 1).value == "EXP-001"
    assert sheet.cell(2, 2).value == "08:30"
    assert sheet.cell(2, 3).value == -30
    assert "spreadsheetml" in xlsx_type
    assert xlsx_name == "attendance.xlsx"
