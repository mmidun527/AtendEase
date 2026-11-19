from datetime import datetime, timedelta
from types import SimpleNamespace

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import models
from app.database import Base
from app.attendance_service import now_ist_naive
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


def test_overview_uses_attendance_sessions_templates_and_company_scope():
    db = make_db()
    company = models.Company(name="Phase 17 Test Co")
    db.add(company)
    db.flush()
    db.info["company_id"] = company.id

    department = models.Department(name="Production")
    settings = models.AttendanceSettings(
        standard_required_hours=8,
        attendance_day_start=datetime.min.time(),
        max_open_session_hours=20,
    )
    present_left = models.Employee(employee_code="P17-001", full_name="Present Left")
    present_inside = models.Employee(employee_code="P17-002", full_name="Present Inside")
    stale_employee = models.Employee(employee_code="P17-003", full_name="Stale Employee")
    absent_employee = models.Employee(employee_code="P17-004", full_name="Absent Employee")
    db.add_all([
        department, settings, present_left, present_inside, stale_employee, absent_employee,
    ])
    db.commit()

    now = now_ist_naive()
    today = now.date()

    left_in = models.PunchEvent(
        employee_id=present_left.id, event_type="IN",
        occurred_at=datetime.combine(today, datetime.min.time()) + timedelta(hours=8),
        source="auto_face", confidence=0.95,
    )
    left_out = models.PunchEvent(
        employee_id=present_left.id, event_type="OUT",
        occurred_at=datetime.combine(today, datetime.min.time()) + timedelta(hours=8, minutes=45),
        source="auto_face", confidence=0.95,
    )
    inside_in = models.PunchEvent(
        employee_id=present_inside.id, event_type="IN",
        occurred_at=datetime.combine(today, datetime.min.time()) + timedelta(hours=9),
        source="auto_face", confidence=0.96,
    )
    stale_in = models.PunchEvent(
        employee_id=stale_employee.id, event_type="IN",
        occurred_at=now - timedelta(hours=25),
        source="auto_face", confidence=0.94,
    )
    test_only_in = models.PunchEvent(
        employee_id=absent_employee.id, event_type="IN",
        occurred_at=datetime.combine(today, datetime.min.time()) + timedelta(hours=10),
        source="testing", confidence=None,
    )
    db.add_all([left_in, left_out, inside_in, stale_in, test_only_in])
    db.flush()

    db.add_all([
        models.AttendanceSession(
            employee_id=present_left.id, in_event_id=left_in.id,
            out_event_id=left_out.id, started_at=left_in.occurred_at,
            ended_at=left_out.occurred_at, status="closed",
        ),
        models.AttendanceSession(
            employee_id=present_inside.id, in_event_id=inside_in.id,
            started_at=inside_in.occurred_at, status="open",
        ),
        models.AttendanceSession(
            employee_id=stale_employee.id, in_event_id=stale_in.id,
            started_at=stale_in.occurred_at, status="stale_pending_review",
        ),
    ])
    db.add(models.FaceTemplate(
        employee_id=present_inside.id,
        embedding_json="[0.1, 0.2]",
        model_version="test-sface",
    ))
    # Stored enrollment photos alone must not mark the employee recognition-ready.
    db.add(models.FaceEnrollmentImage(
        employee_id=absent_employee.id,
        stored_filename="private-test-enrollment.jpg",
        content_type="image/jpeg",
        file_size=1024,
    ))
    grant = models.FaceRecognitionGrant(
        token_hash="a" * 64,
        employee_id=stale_employee.id,
        confidence=0.94,
        expires_at=now + timedelta(minutes=2),
    )
    db.add(grant)
    db.flush()
    stale_session = db.query(models.AttendanceSession).filter_by(
        employee_id=stale_employee.id
    ).one()
    db.add(models.PendingAttendancePunch(
        employee_id=stale_employee.id,
        session_id=stale_session.id,
        recognition_grant_id=grant.id,
        captured_at=now,
        confidence=0.94,
        source="auto_face",
        status="pending_admin_review",
    ))

    # Create another tenant's employee and punches, then restore the requesting
    # tenant scope. The overview must never include that other company's data.
    other_company = models.Company(name="Other Tenant")
    db.add(other_company)
    db.flush()
    db.info["company_id"] = other_company.id
    other_employee = models.Employee(employee_code="OTHER-001", full_name="Other Tenant")
    db.add(other_employee)
    db.flush()
    db.add(models.PunchEvent(
        employee_id=other_employee.id, event_type="IN",
        occurred_at=datetime.combine(today, datetime.min.time()) + timedelta(hours=7),
        source="auto_face", confidence=0.99,
    ))
    db.commit()
    db.info["company_id"] = company.id

    result = api_main.admin_overview(db, SimpleNamespace(company_id=company.id))

    assert result["company_name"] == "Phase 17 Test Co"
    assert result["snapshot"] == {
        "present_today": 2,
        "currently_inside": 1,
        "absent_today": 2,
        "active_employees": 4,
    }
    assert result["action_required"]["pending_punch_approvals"] == 1
    assert result["action_required"]["stale_or_unclosed_sessions"] == 1
    assert result["action_required"]["employees_without_face_enrollment"] == 3
    assert result["action_required"]["total"] == 5
    assert len(result["trend"]) == 7
    assert result["trend"][-1]["work_date"] == today.isoformat()
    assert result["trend"][-1]["present"] == 2
    assert result["trend"][-1]["absent"] == 2
    assert result["setup"] == {
        "departments_complete": True,
        "employees_complete": True,
        "face_enrollment_complete": False,
        "show_checklist": True,
    }

    recent_ids = [event["id"] for event in result["recent_activity"]]
    assert test_only_in.id not in recent_ids
    assert all(event["employee_code"] != "OTHER-001" for event in result["recent_activity"])
    assert len(recent_ids) == 4  # only the four non-test punch events from this company

    db.close()


def test_overview_omits_setup_checklist_after_all_templates_exist():
    db = make_db()
    company = models.Company(name="Ready Company")
    db.add(company)
    db.flush()
    db.info["company_id"] = company.id
    db.add(models.Department(name="Operations"))
    db.add(models.AttendanceSettings())
    employees = [
        models.Employee(employee_code="READY-1", full_name="Ready One"),
        models.Employee(employee_code="READY-2", full_name="Ready Two"),
    ]
    db.add_all(employees)
    db.flush()
    for employee in employees:
        db.add(models.FaceTemplate(
            employee_id=employee.id,
            embedding_json="[0.1, 0.2]",
            model_version="test-sface",
        ))
    db.commit()

    result = api_main.admin_overview(db, SimpleNamespace(company_id=company.id))

    assert result["setup"] == {
        "departments_complete": True,
        "employees_complete": True,
        "face_enrollment_complete": True,
        "show_checklist": False,
    }
    assert result["action_required"]["employees_without_face_enrollment"] == 0
    db.close()
