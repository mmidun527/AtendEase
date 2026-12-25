from datetime import datetime, timedelta, time

import pytest
from sqlalchemy import create_engine
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.database import Base
from app import models
from app.attendance_service import employee_day_summary, next_punch_for_employee
from app.session_service import (
    duplicate_cooldown_remaining_seconds,
    get_or_reconcile_session,
    last_valid_punch,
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


def company_employee(db, name="Session Co", code="EMP01"):
    company = models.Company(name=name)
    db.add(company)
    db.flush()
    db.info["company_id"] = company.id
    employee = models.Employee(employee_code=code, full_name="Test Employee")
    settings = models.AttendanceSettings(
        max_open_session_hours=20,
        punch_cooldown_minutes=2,
        face_stability_seconds=2,
        recognition_consistent_frames=3,
        face_rearm_seconds=3,
    )
    db.add_all([employee, settings])
    db.commit()
    return company, employee, settings


def add_punch(db, employee, event_type, occurred_at, source="auto_face"):
    event = models.PunchEvent(
        employee_id=employee.id,
        event_type=event_type,
        occurred_at=occurred_at,
        source=source,
        confidence=0.9,
    )
    db.add(event)
    db.commit()
    return event


def test_first_in_creates_open_attendance_session():
    db = make_db()
    _, employee, settings = company_employee(db)
    start = datetime(2026, 11, 17, 9, 0)
    punch = add_punch(db, employee, "IN", start)

    session = get_or_reconcile_session(db, employee, settings, start)

    assert session is not None
    assert session.in_event_id == punch.id
    assert session.status == "open"
    assert session.started_at == start
    assert session.out_event_id is None
    db.close()


def test_open_session_under_20_hours_remains_eligible_for_out():
    db = make_db()
    _, employee, settings = company_employee(db)
    start = datetime(2026, 11, 17, 9, 0)
    punch = add_punch(db, employee, "IN", start)
    now = start + timedelta(hours=19, minutes=59)

    session = get_or_reconcile_session(db, employee, settings, now)

    assert session is not None
    assert session.status == "open"
    assert session.in_event_id == punch.id
    db.close()


def test_open_session_at_20_hours_becomes_stale_without_inventing_out():
    db = make_db()
    _, employee, settings = company_employee(db)
    start = datetime(2026, 11, 17, 9, 0)
    punch = add_punch(db, employee, "IN", start)

    session = get_or_reconcile_session(db, employee, settings, start + timedelta(hours=20))

    assert session is not None
    assert session.status == "stale_pending_review"
    assert session.in_event_id == punch.id
    assert session.out_event_id is None
    assert db.query(models.PunchEvent).filter(models.PunchEvent.employee_id == employee.id).count() == 1
    db.close()


def test_out_event_closes_the_existing_session():
    db = make_db()
    _, employee, settings = company_employee(db)
    start = datetime(2026, 11, 17, 9, 0)
    add_punch(db, employee, "IN", start)
    session = get_or_reconcile_session(db, employee, settings, start + timedelta(minutes=1))
    out_time = start + timedelta(hours=8)
    out_event = add_punch(db, employee, "OUT", out_time)

    current = get_or_reconcile_session(db, employee, settings, out_time)

    assert current is None
    closed = db.query(models.AttendanceSession).filter_by(in_event_id=session.in_event_id).one()
    assert closed.status == "closed"
    assert closed.out_event_id == out_event.id
    assert closed.ended_at == out_time
    db.close()


def test_legacy_in_without_session_is_reconstructed_for_review():
    db = make_db()
    _, employee, settings = company_employee(db)
    start = datetime(2026, 11, 16, 8, 30)
    legacy_in = add_punch(db, employee, "IN", start, source="mobile_camera")

    current = get_or_reconcile_session(db, employee, settings, start + timedelta(hours=21))

    assert current is not None
    assert current.in_event_id == legacy_in.id
    assert current.status == "stale_pending_review"
    db.close()


def test_duplicate_cooldown_has_exact_two_minute_boundary():
    db = make_db()
    _, employee, _ = company_employee(db)
    stamp = datetime(2026, 11, 17, 9, 0)
    event = add_punch(db, employee, "IN", stamp)

    assert duplicate_cooldown_remaining_seconds(event, stamp + timedelta(seconds=119), 2) == 1
    assert duplicate_cooldown_remaining_seconds(event, stamp + timedelta(minutes=2), 2) == 0
    assert duplicate_cooldown_remaining_seconds(event, stamp + timedelta(seconds=1), 0) == 0
    db.close()


def test_voided_in_is_excluded_from_next_punch_and_daily_summary():
    db = make_db()
    _, employee, _ = company_employee(db)
    stamp = datetime(2026, 11, 17, 9, 0)
    event = add_punch(db, employee, "IN", stamp)
    event.is_voided = True
    event.voided_at = stamp + timedelta(hours=1)
    event.voided_by = "admin"
    event.void_reason = "Erroneous test punch"
    db.commit()

    assert next_punch_for_employee(db, employee.id) == "IN"
    summary = employee_day_summary(db, employee, stamp.date())
    assert summary["has_punch"] is False
    assert summary["status"] == "absent"
    db.close()


def test_only_one_active_session_per_employee_is_allowed():
    db = make_db()
    _, employee, _ = company_employee(db)
    stamp = datetime(2026, 11, 17, 9, 0)
    first_in = add_punch(db, employee, "IN", stamp)
    db.add(models.AttendanceSession(employee_id=employee.id, in_event_id=first_in.id, started_at=stamp, status="open"))
    db.commit()

    second_in = add_punch(db, employee, "IN", stamp + timedelta(hours=1))
    db.add(models.AttendanceSession(employee_id=employee.id, in_event_id=second_in.id, started_at=second_in.occurred_at, status="open"))
    with pytest.raises(IntegrityError):
        db.commit()
    db.rollback()
    db.close()


def test_attendance_terminal_settings_are_company_scoped():
    db = make_db()
    a = models.Company(name="A")
    b = models.Company(name="B")
    db.add_all([a, b])
    db.flush()
    db.info["company_id"] = a.id
    db.add(models.AttendanceSettings(max_open_session_hours=20, punch_cooldown_minutes=2))
    db.commit()
    db.info["company_id"] = b.id
    db.add(models.AttendanceSettings(max_open_session_hours=12, punch_cooldown_minutes=5))
    db.commit()
    db.info["company_id"] = a.id
    assert db.query(models.AttendanceSettings).one().max_open_session_hours == 20
    db.info["company_id"] = b.id
    assert db.query(models.AttendanceSettings).one().max_open_session_hours == 12
    db.close()


def test_second_in_without_out_is_flagged_for_review_not_auto_resolved():
    db = make_db()
    _, employee, settings = company_employee(db)
    first_in = add_punch(db, employee, "IN", datetime(2026, 11, 17, 8, 0))
    current = get_or_reconcile_session(db, employee, settings, datetime(2026, 11, 17, 8, 1))
    second_in = add_punch(db, employee, "IN", datetime(2026, 11, 17, 9, 0))

    reconciled = get_or_reconcile_session(db, employee, settings, datetime(2026, 11, 17, 9, 1))

    assert reconciled is not None
    assert reconciled.id == current.id
    assert reconciled.in_event_id == first_in.id
    assert reconciled.status == "stale_pending_review"
    assert reconciled.out_event_id is None
    assert last_valid_punch(db, employee.id).id == second_in.id
    db.close()


def test_auto_punch_endpoint_derives_in_then_out_from_server_session(monkeypatch):
    import hashlib
    import secrets
    from types import SimpleNamespace
    from fastapi import HTTPException
    from app import main as api_main

    db = make_db()
    _, employee, settings = company_employee(db)
    from app.attendance_service import now_ist_naive
    now = now_ist_naive()
    admin = SimpleNamespace(username="test-admin")

    in_token = secrets.token_urlsafe(32)
    db.add(models.FaceRecognitionGrant(
        token_hash=hashlib.sha256(in_token.encode()).hexdigest(),
        employee_id=employee.id,
        confidence=0.93,
        expires_at=now + timedelta(minutes=2),
    ))
    db.commit()

    first = api_main.create_automatic_attendance_punch(
        api_main.AutoPunchPayload(employee_id=employee.id, confidence=0.93, punch_token=in_token),
        db, admin,
    )
    assert first["event_type"] == "IN"
    assert first["next_punch"] == "OUT"
    session = db.query(models.AttendanceSession).filter_by(employee_id=employee.id, status="open").one()

    # Set the company cooldown to zero for this test, then advance the
    # app clock beyond the immutable two-second concurrency guard to verify
    # that the already-consumed one-time proof is still rejected.
    settings.punch_cooldown_minutes = 0
    db.commit()
    test_now = now + timedelta(seconds=3)
    with monkeypatch.context() as patch:
        patch.setattr(api_main, "now_ist_naive", lambda: test_now)
        with pytest.raises(HTTPException) as duplicate_proof:
            api_main.create_automatic_attendance_punch(
                api_main.AutoPunchPayload(employee_id=employee.id, confidence=0.93, punch_token=in_token),
                db, admin,
            )
        assert duplicate_proof.value.status_code == 403
        assert 'already used' in duplicate_proof.value.detail.lower()

        out_token = secrets.token_urlsafe(32)
        db.add(models.FaceRecognitionGrant(
            token_hash=hashlib.sha256(out_token.encode()).hexdigest(),
            employee_id=employee.id,
            confidence=0.94,
            expires_at=test_now + timedelta(minutes=2),
        ))
        db.commit()
        second = api_main.create_automatic_attendance_punch(
            api_main.AutoPunchPayload(employee_id=employee.id, confidence=0.94, punch_token=out_token),
            db, admin,
        )
    assert second["event_type"] == "OUT"
    assert second["next_punch"] == "IN"
    db.refresh(session)
    assert session.status == "closed"
    assert session.out_event_id == second["event_id"]
    db.close()


def test_auto_punch_after_stale_session_closes_previous_session_automatically():
    import hashlib
    import secrets
    from types import SimpleNamespace
    from app import main as api_main
    from app.attendance_service import now_ist_naive

    db = make_db()
    _, employee, _ = company_employee(db)
    old_in = now_ist_naive() - timedelta(hours=21)
    in_event = add_punch(db, employee, "IN", old_in)
    old_session = models.AttendanceSession(
        employee_id=employee.id, in_event_id=in_event.id,
        started_at=old_in, status="open",
    )
    db.add(old_session)
    token = secrets.token_urlsafe(32)
    now = now_ist_naive()
    db.add(models.FaceRecognitionGrant(
        token_hash=hashlib.sha256(token.encode()).hexdigest(),
        employee_id=employee.id,
        confidence=0.9,
        expires_at=now + timedelta(minutes=2),
    ))
    db.commit()

    result = api_main.create_automatic_attendance_punch(
        api_main.AutoPunchPayload(employee_id=employee.id, confidence=0.9, punch_token=token),
        db, SimpleNamespace(username="test-admin"),
    )

    db.refresh(old_session)
    inferred_out = db.query(models.PunchEvent).filter(
        models.PunchEvent.employee_id == employee.id,
        models.PunchEvent.id == result["event_id"],
    ).one()
    assert result["event_type"] == "OUT"
    assert result["next_punch"] == "IN"
    assert inferred_out.event_type == "OUT"
    assert inferred_out.occurred_at >= old_in
    assert old_session.status == "closed_pending_review"
    assert old_session.out_event_id == inferred_out.id
    assert db.query(models.PendingAttendancePunch).filter(
        models.PendingAttendancePunch.employee_id == employee.id
    ).count() == 0
    db.close()


def test_status_reports_out_for_stale_session_so_attendance_can_continue():
    from types import SimpleNamespace
    from app import main as api_main
    from app.attendance_service import now_ist_naive

    db = make_db()
    _, employee, settings = company_employee(db)
    old_in = now_ist_naive() - timedelta(hours=21)
    in_event = add_punch(db, employee, "IN", old_in)
    db.add(models.AttendanceSession(
        employee_id=employee.id, in_event_id=in_event.id,
        started_at=old_in, status="open",
    ))
    db.commit()

    result = api_main.attendance_status(
        employee.id, db, SimpleNamespace(company_id=employee.company_id)
    )
    assert result["session_status"] == "stale_pending_review"
    assert result["next_punch"] == "OUT"
    db.close()



def test_stale_out_closes_live_session_but_keeps_review_flag():
    db = make_db()
    _, employee, settings = company_employee(db)
    started = datetime(2026, 11, 17, 9, 0)
    in_event = add_punch(db, employee, "IN", started)
    session = models.AttendanceSession(
        employee_id=employee.id, in_event_id=in_event.id,
        started_at=started, status="stale_pending_review",
    )
    db.add(session)
    db.commit()
    out_at = started + timedelta(days=1)
    out_event = add_punch(db, employee, "OUT", out_at)

    current = get_or_reconcile_session(db, employee, settings, out_at)
    db.flush()

    db.refresh(session)
    assert current is None
    assert session.status == "closed_pending_review"
    assert session.out_event_id == out_event.id
    assert next_punch_for_employee(db, employee.id) == "IN"
    db.close()
