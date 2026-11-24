from datetime import datetime, time, timedelta
from io import StringIO
from types import SimpleNamespace

from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import main as api_main
from app import models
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


def add_company(db, name="Phase 18 Company"):
    company = models.Company(name=name)
    db.add(company)
    db.flush()
    db.info["company_id"] = company.id
    return company


def test_employee_statistics_filters_and_face_readiness_are_tenant_scoped():
    db = make_db()
    company = add_company(db)
    department = models.Department(name="Production")
    ready = models.Employee(
        employee_code="E18-001", full_name="Template Ready", department=department
    )
    attention = models.Employee(
        employee_code="E18-002", full_name="Images Only", department=department
    )
    missing = models.Employee(
        employee_code="E18-003", full_name="No Enrollment", department=department
    )
    inactive = models.Employee(
        employee_code="E18-004", full_name="Former Employee",
        is_active=False, department=department,
    )
    db.add_all([department, ready, attention, missing, inactive])
    db.flush()
    db.add(models.FaceTemplate(
        employee_id=ready.id, embedding_json="[0.1, 0.2]", model_version="test-sface"
    ))
    db.add_all([
        models.FaceEnrollmentImage(
            employee_id=attention.id, stored_filename="private/attention-1.jpg",
            content_type="image/jpeg", file_size=100,
        ),
        models.FaceEnrollmentImage(
            employee_id=attention.id, stored_filename="private/attention-2.jpg",
            content_type="image/jpeg", file_size=110,
        ),
    ])
    db.commit()

    other_company = models.Company(name="Phase 18 Other Tenant")
    db.add(other_company)
    db.flush()
    db.info["company_id"] = other_company.id
    other_employee = models.Employee(
        employee_code="OTHER-001", full_name="Other Tenant Employee"
    )
    db.add(other_employee)
    db.flush()
    db.add(models.FaceTemplate(
        employee_id=other_employee.id,
        embedding_json="[0.3, 0.4]",
        model_version="test-sface",
    ))
    db.commit()
    db.info["company_id"] = company.id
    admin = SimpleNamespace(company_id=company.id)

    stats = api_main.employee_statistics(db, admin)
    assert stats == {
        "total_employees": 4,
        "active_employees": 3,
        "inactive_employees": 1,
        "face_enrolled_employees": 1,
        "employees_requiring_face_enrollment": 2,
    }

    all_rows = api_main.list_employees(
        include_inactive=True, db=db, admin=admin
    )
    assert {row.employee_code for row in all_rows} == {
        "E18-001", "E18-002", "E18-003", "E18-004"
    }
    statuses = {row.employee_code: row.face_enrollment_status for row in all_rows}
    assert statuses == {
        "E18-001": "complete",
        "E18-002": "needs_attention",
        "E18-003": "not_enrolled",
        "E18-004": "not_enrolled",
    }
    assert next(row for row in all_rows if row.employee_code == "E18-001").recognition_ready

    needing_attention = api_main.list_employees(
        include_inactive=True,
        face_enrollment_status="needs_attention",
        db=db, admin=admin,
    )
    assert [row.employee_code for row in needing_attention] == ["E18-002"]

    search_results = api_main.list_employees(
        include_inactive=True,
        search="e18-003",
        db=db, admin=admin,
    )
    assert [row.employee_code for row in search_results] == ["E18-003"]

    inactive_results = api_main.list_employees(
        include_inactive=True,
        employment_status="inactive",
        db=db, admin=admin,
    )
    assert [row.employee_code for row in inactive_results] == ["E18-004"]

    department_results = api_main.list_employees(
        include_inactive=True,
        department_id=department.id,
        db=db, admin=admin,
    )
    assert len(department_results) == 4

    db.close()


def test_employee_import_preview_rejects_duplicate_ids_unknown_departments_and_missing_fields():
    db = make_db()
    company = add_company(db)
    db.add(models.Department(name="Production"))
    db.add(models.Employee(
        employee_code="E18-001", full_name="Existing Employee"
    ))
    db.commit()

    content = (
        "Employee ID,Employee Name,Department\n"
        "E18-010,Unique Person,Production\n"
        "E18-010,Duplicate Code,Production\n"
        "E18-011,Existing Employee,Production\n"
        "E18-012,Unknown Department,Unknown\n"
        ",Missing ID,Production\n"
    ).encode("utf-8")

    preview = api_main._preview_employee_import(
        content, "employees.csv", db, company.id
    )

    assert preview["total_rows"] == 5
    assert preview["valid_rows"] == 2
    assert preview["invalid_rows"] == 3
    assert preview["warning_rows"] == 1

    duplicate_code = next(row for row in preview["rows"] if row["row_number"] == 3)
    assert not duplicate_code["valid"]
    assert any("duplicated" in message for message in duplicate_code["errors"])

    duplicate_name = next(row for row in preview["rows"] if row["row_number"] == 4)
    assert duplicate_name["valid"]
    assert duplicate_name["warnings"]

    unknown_department = next(row for row in preview["rows"] if row["row_number"] == 5)
    assert not unknown_department["valid"]
    assert any("active department" in message for message in unknown_department["errors"])

    missing_id = next(row for row in preview["rows"] if row["row_number"] == 6)
    assert not missing_id["valid"]
    assert any("required" in message for message in missing_id["errors"])

    db.close()


def test_employee_profile_returns_company_scoped_attendance_summary_and_history():
    db = make_db()
    company = add_company(db)
    employee = models.Employee(
        employee_code="E18-HIST", full_name="History Employee",
        created_at=now_ist_naive() - timedelta(days=30),
    )
    settings = models.AttendanceSettings(
        standard_required_hours=8,
        attendance_day_start=time(0, 0),
    )
    db.add_all([employee, settings])
    db.commit()

    today = now_ist_naive().date()
    first_in = datetime.combine(today, time(8, 0))
    last_out = datetime.combine(today, time(17, 0))
    db.add_all([
        models.PunchEvent(
            employee_id=employee.id, event_type="IN", occurred_at=first_in,
            source="auto_face", confidence=0.98,
        ),
        models.PunchEvent(
            employee_id=employee.id, event_type="OUT", occurred_at=last_out,
            source="auto_face", confidence=0.98,
        ),
        # Testing punches must never be presented as employee attendance.
        models.PunchEvent(
            employee_id=employee.id, event_type="IN",
            occurred_at=datetime.combine(today, time(18, 0)),
            source="testing", confidence=None,
        ),
    ])
    db.commit()
    admin = SimpleNamespace(company_id=company.id)

    profile = api_main.employee_profile(
        employee.id, history_days=30, db=db, admin=admin
    )
    today_row = next(row for row in profile["history"] if row["work_date"] == today.isoformat())

    assert profile["employee"]["employee_code"] == "E18-HIST"
    assert len(profile["history"]) == 30
    assert today_row["status"] == "completed"
    assert today_row["first_in"].endswith("08:00")
    assert today_row["last_out"].endswith("17:00")
    assert today_row["worked_minutes"] == 540
    assert profile["attendance_summary"]["days_present"] == 1
    assert profile["attendance_summary"]["scheduled_days"] == 30
    assert profile["attendance_summary"]["total_worked_minutes"] == 540

    other_company = models.Company(name="Profile Isolation Tenant")
    db.add(other_company)
    db.flush()
    db.info["company_id"] = other_company.id
    hidden_employee = models.Employee(
        employee_code="OTHER-PROFILE", full_name="Private Employee"
    )
    db.add(hidden_employee)
    db.commit()
    db.info["company_id"] = company.id
    try:
        api_main.employee_profile(
            hidden_employee.id, history_days=30, db=db, admin=admin
        )
        assert False, "Cross-company employee profile should not be accessible"
    except api_main.HTTPException as exc:
        assert exc.status_code == 404

    db.close()
