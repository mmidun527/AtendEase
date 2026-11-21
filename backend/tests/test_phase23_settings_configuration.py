from datetime import date, datetime, time, timedelta

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import models
from app.database import Base
from app.attendance_service import calendar_day_info, employee_day_summary
from app.settings_service import (
    apply_weekly_schedule,
    assign_employee_shift,
    create_annual_holiday,
    deactivate_annual_holiday,
    ensure_settings_baseline,
    india_today,
    settings_for_date,
    settings_namespace,
    shift_assignment_for_date,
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


def setup_company(db, name="Phase 23 Test Company"):
    company = models.Company(name=name)
    db.add(company)
    db.flush()
    db.info["company_id"] = company.id
    settings = models.AttendanceSettings(company_id=company.id)
    employee = models.Employee(
        company_id=company.id,
        employee_code="P23-001",
        full_name="Phase 23 Employee",
        created_at=datetime(2026, 1, 1, 9, 0),
    )
    db.add_all([settings, employee])
    db.flush()
    return company, settings, employee


def test_attendance_settings_revisions_are_effective_dated():
    db = make_db()
    company, settings, _ = setup_company(db)
    ensure_settings_baseline(db, settings, "admin")
    future = india_today() + timedelta(days=14)
    values = {
        "standard_required_hours": 9,
        "night_required_hours": 8,
        "night_window_start": time(1, 30),
        "night_window_end": time(8, 30),
        "night_window_enabled": True,
        "ot_minimum_minutes": 90,
        "ot_half_hour_threshold": 30,
        "attendance_day_start": time(4, 0),
        "max_open_session_hours": 20,
        "punch_cooldown_minutes": 2,
        "face_stability_seconds": 2,
        "recognition_consistent_frames": 3,
        "face_rearm_seconds": 3,
        "manual_scan_button_enabled": True,
    }
    from app.settings_service import save_settings_revision

    save_settings_revision(db, settings, values, future, "admin")
    db.flush()

    before = settings_for_date(db, future - timedelta(days=1), company.id)
    after = settings_for_date(db, future, company.id)

    assert before.standard_required_hours == 8
    assert before.attendance_day_start == time(0, 0)
    assert after.standard_required_hours == 9
    assert after.attendance_day_start == time(4, 0)
    assert after.ot_minimum_minutes == 90
    db.close()


def test_employee_shift_assignment_is_effective_dated_and_snapshotted():
    db = make_db()
    company, _, employee = setup_company(db)
    first = models.ShiftRule(
        company_id=company.id,
        name="Day shift",
        required_hours=8,
        start_time=time(9, 0),
        end_time=time(18, 0),
        grace_period_minutes=10,
        is_active=True,
    )
    second = models.ShiftRule(
        company_id=company.id,
        name="Extended shift",
        required_hours=9,
        start_time=time(8, 0),
        end_time=time(18, 0),
        grace_period_minutes=15,
        is_active=True,
    )
    db.add_all([first, second])
    db.flush()

    start = india_today()
    later = start + timedelta(days=10)
    old_assignment = assign_employee_shift(
        db, employee.id, first.id, company.id, "admin", "Initial shift", start
    )
    new_assignment = assign_employee_shift(
        db, employee.id, second.id, company.id, "admin", "Shift changed", later
    )
    db.flush()

    # Updating the source rule never mutates the historical assignment snapshot.
    first.required_hours = 10
    db.flush()

    assert old_assignment.effective_to == later
    assert old_assignment.required_hours_snapshot == 8
    assert new_assignment.required_hours_snapshot == 9
    assert shift_assignment_for_date(db, employee.id, company.id, later - timedelta(days=1)).id == old_assignment.id
    assert shift_assignment_for_date(db, employee.id, company.id, later).id == new_assignment.id

    summary = employee_day_summary(db, employee, later)
    assert summary["required_minutes"] == 9 * 60
    db.close()


def test_weekly_schedule_generates_calendar_days_and_keeps_manual_override():
    db = make_db()
    company, _, _ = setup_company(db)
    effective = india_today() + timedelta(days=7)
    off_weekday = effective.weekday()
    manual_date = effective + timedelta(days=14)
    manual = models.AttendanceCalendarDay(
        company_id=company.id,
        calendar_date=manual_date,
        title="Special production day",
        day_type="working_day",
        source="manual",
        created_by="admin",
    )
    db.add(manual)
    db.flush()

    schedule = [
        {"weekday": weekday, "day_type": "weekly_off" if weekday == off_weekday else "working_day"}
        for weekday in range(7)
    ]
    result = apply_weekly_schedule(db, company.id, schedule, effective, "admin")
    db.flush()

    generated = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.company_id == company.id,
        models.AttendanceCalendarDay.source == "weekly_schedule",
        models.AttendanceCalendarDay.day_type == "weekly_off",
    ).all()
    assert result["generated"] > 50
    assert len(generated) > 50
    assert manual.source == "manual"
    assert calendar_day_info(db, manual_date)["is_scheduled_workday"] is True

    # A new pattern is future-effective and does not rewrite old materialized days.
    change_date = effective + timedelta(days=35)
    all_working = [
        {"weekday": weekday, "day_type": "working_day"}
        for weekday in range(7)
    ]
    apply_weekly_schedule(db, company.id, all_working, change_date, "admin")
    db.flush()
    assert db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.company_id == company.id,
        models.AttendanceCalendarDay.calendar_date == effective,
        models.AttendanceCalendarDay.source == "weekly_schedule",
    ).first() is not None
    assert db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.company_id == company.id,
        models.AttendanceCalendarDay.calendar_date >= change_date,
        models.AttendanceCalendarDay.source == "weekly_schedule",
    ).count() == 0
    db.close()


def test_annual_holiday_is_materialized_and_deactivation_preserves_past_records():
    db = make_db()
    company, _, _ = setup_company(db)
    effective = date(india_today().year + 1, 1, 1)
    holiday = create_annual_holiday(
        db, company.id, 1, 5, "Founders Day", effective, "admin"
    )
    db.flush()
    rows = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.company_id == company.id,
        models.AttendanceCalendarDay.source == "annual_holiday",
        models.AttendanceCalendarDay.source_record_id == holiday.id,
    ).all()
    assert len(rows) >= 5
    assert all(row.day_type == "holiday" for row in rows)

    removed = deactivate_annual_holiday(db, company.id, holiday.id, india_today())
    db.flush()
    assert removed == len(rows)
    assert holiday.is_active is False
    assert db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.company_id == company.id,
        models.AttendanceCalendarDay.source == "annual_holiday",
        models.AttendanceCalendarDay.source_record_id == holiday.id,
    ).count() == 0
    db.close()


def test_tenant_scoped_queries_isolate_settings_shift_and_calendar_rules():
    db = make_db()
    company_a, settings_a, employee_a = setup_company(db, "Company A")
    shift_a = models.ShiftRule(company_id=company_a.id, name="A shift", required_hours=8)
    db.add(shift_a)
    db.flush()

    company_b = models.Company(name="Company B")
    db.add(company_b)
    db.flush()
    settings_b = models.AttendanceSettings(company_id=company_b.id)
    employee_b = models.Employee(
        company_id=company_b.id,
        employee_code="P23-B",
        full_name="Company B employee",
    )
    db.add_all([settings_b, employee_b])
    db.flush()
    db.info["company_id"] = company_b.id

    assert db.query(models.Employee).filter(models.Employee.id == employee_a.id).first() is None
    assert db.query(models.ShiftRule).filter(models.ShiftRule.id == shift_a.id).first() is None
    assert db.query(models.AttendanceSettings).filter(models.AttendanceSettings.id == settings_a.id).first() is None
    db.close()


def test_shift_assignment_rejects_cross_company_employee_and_inactive_shift():
    db = make_db()
    company, _, employee = setup_company(db)
    other_company = models.Company(name="Other company")
    db.add(other_company)
    db.flush()
    inactive_shift = models.ShiftRule(
        company_id=company.id, name="Inactive", required_hours=8, is_active=False
    )
    db.add(inactive_shift)
    db.flush()

    with pytest.raises(LookupError):
        assign_employee_shift(
            db, employee.id, inactive_shift.id, company.id, "admin", "Invalid", india_today()
        )
    with pytest.raises(LookupError):
        assign_employee_shift(
            db, employee.id, inactive_shift.id, other_company.id, "admin", "Cross tenant", india_today()
        )
    db.close()


def test_calendar_working_day_override_is_still_a_scheduled_workday():
    db = make_db()
    company, _, employee = setup_company(db)
    work_date = india_today() + timedelta(days=1)
    db.add(models.AttendanceCalendarDay(
        company_id=company.id,
        calendar_date=work_date,
        title="Special working day",
        day_type="working_day",
        source="manual",
        created_by="admin",
    ))
    db.flush()

    info = calendar_day_info(db, work_date)
    summary = employee_day_summary(db, employee, work_date, day_info_override=info)
    assert info["is_scheduled_workday"] is True
    assert summary["status"] == "absent"
    db.close()


def test_settings_namespace_fills_fields_missing_from_older_snapshots():
    settings = settings_namespace({
        "standard_required_hours": 9,
        "night_window_start": "02:00:00",
        "night_window_end": None,
    })

    assert settings.standard_required_hours == 9
    assert settings.night_required_hours == 7
    assert settings.night_window_start == time(2, 0)
    assert settings.night_window_end == time(8, 30)
    assert settings.attendance_day_start == time(0, 0)
    assert settings.ot_minimum_minutes == 60
    assert settings.manual_scan_button_enabled is True
