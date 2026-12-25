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


def test_stale_scan_automatically_closes_previous_session(monkeypatch):
    db = make_db()
    _, employee, settings = make_employee(db)
    settings.punch_cooldown_minutes = 0
    started = datetime(2026, 5, 4, 8, 30)
    stale_session, _ = make_stale_session(db, employee, started)
    token = add_grant(db, employee)

    base_time = now_ist_naive()
    monkeypatch.setattr(api_main, "now_ist_naive", lambda: base_time + timedelta(seconds=3))
    result = capture_stale_punch(db, employee, token)

    closed = db.get(models.AttendanceSession, stale_session.id)
    out_event = db.get(models.PunchEvent, result["event_id"])
    assert result["event_type"] == "OUT"
    assert result["next_punch"] == "IN"
    assert out_event.event_type == "OUT"
    assert closed.status == "closed_pending_review"
    assert closed.out_event_id == out_event.id
    assert db.query(models.PendingAttendancePunch).count() == 0
    db.close()


def test_following_physical_scan_starts_next_session_after_stale_out(monkeypatch):
    db = make_db()
    _, employee, settings = make_employee(db)
    settings.punch_cooldown_minutes = 0
    stale_session, _ = make_stale_session(db, employee, datetime(2026, 5, 4, 8, 30))
    first_token = add_grant(db, employee)
    second_token = add_grant(db, employee)

    base_time = now_ist_naive()
    clock = iter([base_time + timedelta(seconds=3), base_time + timedelta(seconds=6)])
    monkeypatch.setattr(api_main, "now_ist_naive", lambda: next(clock))

    first = capture_stale_punch(db, employee, first_token)
    second = capture_stale_punch(db, employee, second_token)

    assert first["event_type"] == "OUT"
    assert second["event_type"] == "IN"
    assert second["next_punch"] == "OUT"
    assert db.get(models.AttendanceSession, stale_session.id).status == "closed_pending_review"
    new_session = db.query(models.AttendanceSession).filter_by(
        employee_id=employee.id, status="open"
    ).one()
    assert new_session.in_event_id == second["event_id"]
    assert db.query(models.PendingAttendancePunch).count() == 0
    db.close()


def test_duplicate_scan_protection_remains_active_for_stale_session(monkeypatch):
    db = make_db()
    _, employee, settings = make_employee(db)
    settings.punch_cooldown_minutes = 2
    stale_session, _ = make_stale_session(db, employee, datetime(2026, 5, 4, 8, 30))
    first_token = add_grant(db, employee)
    second_token = add_grant(db, employee)

    base_time = now_ist_naive()
    monkeypatch.setattr(api_main, "now_ist_naive", lambda: base_time + timedelta(seconds=3))
    first = capture_stale_punch(db, employee, first_token)
    with pytest.raises(HTTPException) as error:
        capture_stale_punch(db, employee, second_token)

    assert first["event_type"] == "OUT"
    assert error.value.status_code == 429
    assert db.get(models.AttendanceSession, stale_session.id).status == "closed_pending_review"
    assert db.query(models.PendingAttendancePunch).count() == 0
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



def test_admin_missing_out_reclassifies_all_later_punches_in_alternating_order():
    db = make_db()
    company, employee, _ = make_employee(db, code="RESEQ01")
    day1_in_at = datetime(2026, 5, 4, 9, 0)
    day1_in = add_event(db, employee, "IN", day1_in_at, "auto_face")
    day2_morning_at = datetime(2026, 5, 5, 9, 0)
    day2_morning = add_event(db, employee, "OUT", day2_morning_at, "android_offline_face")
    day2_evening_at = datetime(2026, 5, 5, 18, 0)
    day2_evening = add_event(db, employee, "IN", day2_evening_at, "android_offline_face")
    day3_morning_at = datetime(2026, 5, 6, 9, 0)
    day3_morning = add_event(db, employee, "OUT", day3_morning_at, "android_offline_face")
    day3_evening_at = datetime(2026, 5, 6, 18, 0)
    day3_evening = add_event(db, employee, "IN", day3_evening_at, "android_offline_face")

    stale = models.AttendanceSession(
        employee_id=employee.id, in_event_id=day1_in.id,
        started_at=day1_in_at, ended_at=day2_morning_at,
        out_event_id=day2_morning.id, status="closed_pending_review",
    )
    day2_session = models.AttendanceSession(
        employee_id=employee.id, in_event_id=day2_evening.id,
        started_at=day2_evening_at, ended_at=day3_morning_at,
        out_event_id=day3_morning.id, status="closed",
    )
    day3_session = models.AttendanceSession(
        employee_id=employee.id, in_event_id=day3_evening.id,
        started_at=day3_evening_at, status="open",
    )
    db.add_all([stale, day2_session, day3_session])
    db.commit()

    result = api_main.resolve_stale_attendance_session(
        stale.id,
        api_main.SessionResolutionPayload(
            action="record_out",
            occurred_at=datetime(2026, 5, 4, 18, 0),
            reason="Employee forgot to punch out",
        ),
        db,
        SimpleNamespace(username="admin16", company_id=company.id),
    )

    ordered = db.query(models.PunchEvent).filter(
        models.PunchEvent.employee_id == employee.id,
        models.PunchEvent.is_voided.is_(False),
    ).order_by(models.PunchEvent.occurred_at.asc(), models.PunchEvent.id.asc()).all()
    assert [event.event_type for event in ordered] == ["IN", "OUT", "IN", "OUT", "IN", "OUT"]
    assert result["reclassified_event_count"] == 4
    db.refresh(stale)
    assert stale.status == "resolved"
    assert stale.ended_at == datetime(2026, 5, 4, 18, 0)
    assert db.query(models.AttendanceSession).filter(
        models.AttendanceSession.employee_id == employee.id,
        models.AttendanceSession.status == "open",
    ).count() == 0
    for selected_day in (date(2026, 5, 4), date(2026, 5, 5), date(2026, 5, 6)):
        summary = employee_day_summary(db, employee, selected_day)
        assert summary["total_minutes"] == 540
        assert summary["status"] == "completed"
    db.close()


def test_accept_existing_stale_sequence_does_not_change_any_punch_or_calculation():
    db = make_db()
    company, employee, _ = make_employee(db, code="ACCEPT01")
    start = datetime(2026, 5, 4, 9, 0)
    in_event = add_event(db, employee, "IN", start, "auto_face")
    out_event = add_event(db, employee, "OUT", datetime(2026, 5, 5, 9, 0), "android_offline_face")
    stale = models.AttendanceSession(
        employee_id=employee.id, in_event_id=in_event.id,
        started_at=start, ended_at=out_event.occurred_at,
        out_event_id=out_event.id, status="closed_pending_review",
    )
    db.add(stale)
    db.commit()
    before = [(x.id, x.event_type, x.occurred_at) for x in db.query(models.PunchEvent).filter(
        models.PunchEvent.employee_id == employee.id
    ).order_by(models.PunchEvent.occurred_at.asc(), models.PunchEvent.id.asc()).all()]
    before_summary = employee_day_summary(db, employee, date(2026, 5, 4))

    api_main.resolve_stale_attendance_session(
        stale.id,
        api_main.SessionResolutionPayload(
            action="accept_existing", reason="Existing sequence is correct",
        ),
        db,
        SimpleNamespace(username="admin16", company_id=company.id),
    )

    after = [(x.id, x.event_type, x.occurred_at) for x in db.query(models.PunchEvent).filter(
        models.PunchEvent.employee_id == employee.id
    ).order_by(models.PunchEvent.occurred_at.asc(), models.PunchEvent.id.asc()).all()]
    after_summary = employee_day_summary(db, employee, date(2026, 5, 4))
    db.refresh(stale)
    assert stale.status == "resolved"
    assert after == before
    assert after_summary["total_minutes"] == before_summary["total_minutes"]
    assert after_summary["last_out"] == before_summary["last_out"]
    db.close()


def test_monthly_excel_export_warns_about_stale_sessions_but_allows_confirmed_download():
    db = make_db()
    company, employee, _ = make_employee(db, code="EXPORT01")
    start = datetime(2026, 5, 4, 9, 0)
    in_event = add_event(db, employee, "IN", start, "auto_face")
    db.add(models.AttendanceSession(
        employee_id=employee.id, in_event_id=in_event.id,
        started_at=start, status="stale_pending_review",
    ))
    db.commit()
    admin = SimpleNamespace(company_id=company.id)

    warning = api_main.monthly_export_stale_warning(2026, 5, db, admin)
    assert warning == {"stale_session_count": 1, "has_stale_sessions": True}

    with pytest.raises(HTTPException) as error:
        api_main.export_monthly_attendance_report(2026, 5, db, admin)
    assert error.value.status_code == 409
    assert "explicitly confirm the export" in error.value.detail

    response = api_main.export_monthly_attendance_report(
        2026, 5, db, admin, allow_stale=True,
    )
    assert response.media_type == "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    db.close()



def test_offline_sync_derives_sequence_from_server_and_accepts_older_queued_punches():
    from uuid import uuid4
    from zoneinfo import ZoneInfo
    from app.schemas import OfflinePunchSyncPayload

    db = make_db()
    company, employee, _ = make_employee(db, code="OFFLINESEQ")
    terminal_user = models.AdminUser(
        company_id=company.id, username="terminal-sequence",
        password_hash="not-used-in-test", role="terminal",
        company_name=company.name,
    )
    db.add(terminal_user)
    db.flush()
    device = models.TerminalDevice(
        company_id=company.id, user_id=terminal_user.id,
        username=terminal_user.username, device_id="device-sequence-123456",
        device_name="Test Android", is_active=True,
    )
    db.add(device)

    now = now_ist_naive()
    day1_in_at = now - timedelta(days=5)
    old_in = add_event(db, employee, "IN", day1_in_at, "auto_face")
    stale = models.AttendanceSession(
        employee_id=employee.id, in_event_id=old_in.id,
        started_at=day1_in_at, status="stale_pending_review",
    )
    db.add(stale)
    db.commit()

    first_at = day1_in_at + timedelta(days=1)
    second_at = first_at + timedelta(hours=8)
    payload = OfflinePunchSyncPayload(events=[
        {
            "event_id": str(uuid4()), "employee_id": employee.id,
            "event_type": "IN", "captured_at": first_at.replace(tzinfo=ZoneInfo("Asia/Kolkata")),
            "confidence": 0.95,
        },
        {
            "event_id": str(uuid4()), "employee_id": employee.id,
            "event_type": "OUT", "captured_at": second_at.replace(tzinfo=ZoneInfo("Asia/Kolkata")),
            "confidence": 0.95,
        },
    ])

    result = api_main.sync_terminal_offline_punches(
        payload, db,
        SimpleNamespace(id=terminal_user.id, company_id=company.id),
    )

    assert [row["event_type"] for row in result["results"]] == ["OUT", "IN"]
    assert [row["device_event_type"] for row in result["results"]] == ["IN", "OUT"]
    db.refresh(stale)
    assert stale.status == "closed_pending_review"
    accepted = db.query(models.PunchEvent).filter(
        models.PunchEvent.employee_id == employee.id,
        models.PunchEvent.id != old_in.id,
    ).order_by(models.PunchEvent.occurred_at.asc(), models.PunchEvent.id.asc()).all()
    assert [event.event_type for event in accepted] == ["OUT", "IN"]
    db.close()
