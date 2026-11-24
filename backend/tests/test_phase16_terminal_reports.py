from datetime import date, datetime, timedelta
import hashlib
import secrets
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.database import Base
from app import models
from app.attendance_service import employee_day_summary, now_ist_naive
from app.report_service import build_monthly_report
from app.report_export import create_monthly_workbook
from app import main as api_main


def make_db():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    Base.metadata.create_all(engine)
    return factory()


def make_employee(db, code="EMP16"):
    company = models.Company(name="Phase 16 Test Co")
    db.add(company)
    db.flush()
    db.info["company_id"] = company.id
    employee = models.Employee(employee_code=code, full_name="Phase Sixteen Employee", created_at=datetime(2020, 1, 1))
    settings = models.AttendanceSettings(
        standard_required_hours=8,
        max_open_session_hours=20,
        punch_cooldown_minutes=2,
    )
    db.add_all([employee, settings])
    db.commit()
    return company, employee, settings


def add_event(db, employee, event_type, stamp, source="testing"):
    event = models.PunchEvent(
        employee_id=employee.id,
        event_type=event_type,
        occurred_at=stamp,
        source=source,
        confidence=0.9,
    )
    db.add(event)
    db.commit()
    return event


def make_stale_session(db, employee, started_at):
    in_event = add_event(db, employee, "IN", started_at, "auto_face")
    session = models.AttendanceSession(
        employee_id=employee.id,
        in_event_id=in_event.id,
        started_at=started_at,
        status="stale_pending_review",
    )
    db.add(session)
    db.commit()
    return session, in_event


def add_grant(db, employee, confidence=0.94):
    token = secrets.token_urlsafe(32)
    db.add(models.FaceRecognitionGrant(
        token_hash=hashlib.sha256(token.encode()).hexdigest(),
        employee_id=employee.id,
        confidence=confidence,
        expires_at=now_ist_naive() + timedelta(minutes=2),
    ))
    db.commit()
    return token


def capture_stale_punch(db, employee, token, confidence=0.94):
    return api_main.create_automatic_attendance_punch(
        api_main.AutoPunchPayload(
            employee_id=employee.id,
            confidence=confidence,
            punch_token=token,
        ),
        db,
        SimpleNamespace(username="terminal-admin"),
    )


def resolve_pending(db, pending_id, action, reason, previous_out_at=None):
    payload = api_main.PendingPunchResolutionPayload(
        action=action,
        previous_out_at=previous_out_at,
        reason=reason,
    )
    pending = db.query(models.PendingAttendancePunch).filter(
        models.PendingAttendancePunch.id == pending_id
    ).first()
    return api_main.resolve_pending_attendance_punch(
        pending_id, payload, db,
        SimpleNamespace(username="admin16", company_id=pending.company_id),
    )


def test_stale_scan_is_persisted_with_original_capture_time_without_creating_punch_event():
    db = make_db()
    _, employee, _ = make_employee(db)
    started = datetime(2026, 5, 4, 8, 30)
    stale_session, in_event = make_stale_session(db, employee, started)
    token = add_grant(db, employee)
    result = capture_stale_punch(db, employee, token)

    pending = db.query(models.PendingAttendancePunch).one()
    assert result["status"] == "pending_admin_review"
    assert result["pending_punch_id"] == pending.id
    assert pending.captured_at.isoformat(sep=" ") == result["observed_at"]
    assert pending.employee_id == employee.id
    assert pending.session_id == stale_session.id
    assert pending.status == "pending_admin_review"
    assert db.query(models.PunchEvent).filter_by(employee_id=employee.id).count() == 1
    assert db.get(models.AttendanceSession, stale_session.id).status == "stale_pending_review"
    db.close()


def test_admin_sets_previous_missing_out_then_saved_scan_becomes_next_day_in():
    db = make_db()
    _, employee, _ = make_employee(db)
    started = datetime(2026, 5, 4, 8, 30)
    stale_session, original_in = make_stale_session(db, employee, started)
    token = add_grant(db, employee)
    pending_result = capture_stale_punch(db, employee, token)
    captured_at = datetime.fromisoformat(pending_result["observed_at"])
    pending_id = pending_result["pending_punch_id"]
    previous_out = datetime(2026, 5, 4, 17, 15)

    result = resolve_pending(
        db, pending_id, "close_previous_and_start_new",
        "Employee confirmed they left at the end of shift.",
        previous_out,
    )

    pending = db.get(models.PendingAttendancePunch, pending_id)
    old_session = db.get(models.AttendanceSession, stale_session.id)
    out_event = db.get(models.PunchEvent, pending.previous_out_event_id)
    new_in = db.get(models.PunchEvent, pending.new_in_event_id)
    new_session = db.query(models.AttendanceSession).filter(
        models.AttendanceSession.employee_id == employee.id,
        models.AttendanceSession.status == "open",
    ).one()

    assert result["action"] == "close_previous_and_start_new"
    assert pending.status == "resolved"
    assert pending.captured_at == captured_at
    assert out_event.event_type == "OUT" and out_event.occurred_at == previous_out
    assert new_in.event_type == "IN" and new_in.occurred_at == captured_at
    assert old_session.status == "resolved"
    assert old_session.out_event_id == out_event.id
    assert new_session.in_event_id == new_in.id
    assert new_session.started_at == captured_at
    assert db.query(models.PunchEvent).filter_by(employee_id=employee.id).count() == 3
    assert db.query(models.AuditLog).filter_by(action="attendance.pending_punch_resolved").count() == 1
    db.close()


def test_admin_uses_pending_capture_time_as_previous_session_out_without_new_in():
    db = make_db()
    _, employee, _ = make_employee(db)
    started = datetime(2026, 5, 4, 8, 30)
    stale_session, _ = make_stale_session(db, employee, started)
    token = add_grant(db, employee)
    pending_result = capture_stale_punch(db, employee, token)
    captured_at = datetime.fromisoformat(pending_result["observed_at"])

    result = resolve_pending(
        db, pending_result["pending_punch_id"], "use_pending_as_previous_out",
        "Employee confirmed this late scan is their prior shift OUT.",
    )

    pending = db.get(models.PendingAttendancePunch, pending_result["pending_punch_id"])
    old_session = db.get(models.AttendanceSession, stale_session.id)
    out_event = db.get(models.PunchEvent, pending.previous_out_event_id)

    assert result["action"] == "use_pending_as_previous_out"
    assert pending.status == "resolved"
    assert out_event.event_type == "OUT"
    assert out_event.occurred_at == captured_at
    assert old_session.status == "resolved"
    assert old_session.ended_at == captured_at
    assert pending.new_in_event_id is None
    assert db.query(models.AttendanceSession).filter_by(employee_id=employee.id, status="open").count() == 0
    db.close()


def test_second_scan_cannot_create_a_second_pending_approval():
    db = make_db()
    _, employee, _ = make_employee(db)
    stale_session, _ = make_stale_session(db, employee, datetime(2026, 5, 4, 8, 30))
    first_token = add_grant(db, employee)
    first = capture_stale_punch(db, employee, first_token)

    second_token = add_grant(db, employee)
    second = capture_stale_punch(db, employee, second_token)

    assert second["status"] == "pending_admin_review"
    assert second["pending_punch_id"] == first["pending_punch_id"]
    assert db.query(models.PendingAttendancePunch).filter_by(status="pending_admin_review").count() == 1
    db.close()


def test_open_daily_session_extra_minutes_is_zero_but_closed_day_can_be_negative():
    db = make_db()
    _, employee, _ = make_employee(db)
    day = date(2026, 5, 5)
    add_event(db, employee, "IN", datetime(2026, 5, 5, 9, 0))
    open_row = employee_day_summary(db, employee, day)
    assert open_row["open_session"] is True
    assert open_row["extra_minutes"] == 0

    add_event(db, employee, "OUT", datetime(2026, 5, 5, 15, 30))
    closed_row = employee_day_summary(db, employee, day)
    assert closed_row["open_session"] is False
    assert closed_row["extra_minutes"] == -90
    db.close()


def test_monthly_summary_sums_only_positive_closed_day_extra_minutes():
    db = make_db()
    _, employee, _ = make_employee(db)
    # Closed day with negative extra time (-60 minutes).
    add_event(db, employee, "IN", datetime(2026, 5, 4, 9, 0))
    add_event(db, employee, "OUT", datetime(2026, 5, 4, 16, 0))
    # Closed day with positive extra time (+60 minutes).
    add_event(db, employee, "IN", datetime(2026, 5, 5, 8, 0))
    add_event(db, employee, "OUT", datetime(2026, 5, 5, 17, 0))
    # Open day: extra minutes must be exactly zero.
    add_event(db, employee, "IN", datetime(2026, 5, 6, 9, 0))

    report = build_monthly_report(db, 2026, 5)
    summary = report["summary"][0]
    assert report["daily"][[x["work_date"] for x in report["daily"]].index("2026-05-04")]["extra_minutes"] == -60
    assert report["daily"][[x["work_date"] for x in report["daily"]].index("2026-05-05")]["extra_minutes"] == 60
    assert report["daily"][[x["work_date"] for x in report["daily"]].index("2026-05-06")]["extra_minutes"] == 0
    assert summary["total_extra_minutes"] == 60
    db.close()


def test_excel_daily_details_uses_signed_closed_extra_and_zero_open_extra():
    report = {
        "month_name": "May", "year": 2026,
        "summary": [{
            "employee_id": 1, "employee_code": "EMP16", "full_name": "Test",
            "department": "", "scheduled_workdays": 3, "days_present": 3,
            "days_present_excluding_short": 2, "absent_days": 0,
            "calendar_off_days": 0, "worked_on_off_days": 0,
            "days_with_extra_time": 1, "incomplete_days": 1,
            "total_worked_minutes": 900, "total_worked_hours": 15,
            "total_extra_minutes": 60, "total_ot_hours": 1,
        }],
        "daily": [
            {"work_date":"2026-05-04","employee_id":1,"employee_code":"EMP16","full_name":"Test",
             "calendar_day_type":"working_day","calendar_title":None,"first_in":"2026-05-04 09:00",
             "last_out":"2026-05-04 16:00","sessions":[{"in_at":"2026-05-04 09:00","out_at":"2026-05-04 16:00"}],
             "total_minutes":420,"required_minutes":480,"extra_minutes":-60,"ot_hours":0,"status":"short_hours","has_punch":True},
            {"work_date":"2026-05-05","employee_id":1,"employee_code":"EMP16","full_name":"Test",
             "calendar_day_type":"working_day","calendar_title":None,"first_in":"2026-05-05 08:00",
             "last_out":"2026-05-05 17:00","sessions":[{"in_at":"2026-05-05 08:00","out_at":"2026-05-05 17:00"}],
             "total_minutes":540,"required_minutes":480,"extra_minutes":60,"ot_hours":1,"status":"completed","has_punch":True},
            {"work_date":"2026-05-06","employee_id":1,"employee_code":"EMP16","full_name":"Test",
             "calendar_day_type":"working_day","calendar_title":None,"first_in":"2026-05-06 09:00",
             "last_out":None,"sessions":[{"in_at":"2026-05-06 09:00","out_at":None}],
             "total_minutes":0,"required_minutes":480,"extra_minutes":0,"ot_hours":0,"status":"in_progress","open_session":True,"has_punch":True},
        ],
    }
    workbook = create_monthly_workbook(report, [])
    from openpyxl import load_workbook
    wb = load_workbook(workbook, data_only=True)
    daily = wb["Daily Details"]
    assert [daily.cell(row, 15).value for row in range(5, 8)] == [-60, 60, 0]
    assert wb["Monthly Summary"].cell(5, 13).value == 60


def test_manual_scan_button_setting_defaults_to_enabled_and_can_be_disabled():
    db = make_db()
    _, _, _ = make_employee(db)
    settings = db.query(models.AttendanceSettings).one()
    db.refresh(settings)
    assert settings.manual_scan_button_enabled is True

    from app import main as api_main
    terminal_config = api_main.terminal_config(db, SimpleNamespace(username="terminal-admin"))
    assert terminal_config["manual_scan_button_enabled"] is True

    settings.manual_scan_button_enabled = False
    db.commit()
    terminal_config = api_main.terminal_config(db, SimpleNamespace(username="terminal-admin"))
    assert terminal_config["manual_scan_button_enabled"] is False
    db.close()


def test_monthly_report_endpoint_includes_daily_details_and_punch_log():
    db = make_db()
    _, employee, _ = make_employee(db)
    add_event(db, employee, "IN", datetime(2026, 5, 4, 9, 0))
    add_event(db, employee, "OUT", datetime(2026, 5, 4, 18, 0))

    from app import main as api_main
    payload = api_main.monthly_attendance_report(
        2026, 5, db, SimpleNamespace(username="admin16")
    )

    assert payload["summary"][0]["total_extra_minutes"] == 60
    assert payload["daily"][0]["department"] == ""
    assert len(payload["daily"]) == 31
    assert len(payload["punch_log"]) == 2
    assert payload["punch_log"][0]["event_type"] == "IN"
    assert payload["punch_log"][1]["event_type"] == "OUT"
    db.close()
