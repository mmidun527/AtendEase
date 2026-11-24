from datetime import date, datetime, timedelta

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.database import Base
from app import main as api_main, models


def make_db():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    return engine, factory()


def seed_employee_and_history(db, company, code, name, directory):
    db.info["company_id"] = company.id
    department = models.Department(
        company_id=company.id,
        name="Production",
        is_active=True,
    )
    db.add(department)
    db.flush()

    employee = models.Employee(
        company_id=company.id,
        employee_code=code,
        full_name=name,
        department_id=department.id,
        is_active=True,
    )
    db.add(employee)
    db.flush()

    punch = models.PunchEvent(
        company_id=company.id,
        employee_id=employee.id,
        event_type="IN",
        occurred_at=datetime(2026, 11, 24, 9, 0),
        source="mobile_camera",
        confidence=0.98,
    )
    db.add(punch)
    db.flush()

    session = models.AttendanceSession(
        company_id=company.id,
        employee_id=employee.id,
        in_event_id=punch.id,
        started_at=datetime(2026, 11, 24, 9, 0),
        status="open",
    )
    db.add(session)
    db.flush()

    pending = models.PendingAttendancePunch(
        company_id=company.id,
        employee_id=employee.id,
        session_id=session.id,
        recognition_grant_id=9000 + employee.id,
        captured_at=datetime(2026, 11, 24, 18, 0),
        confidence=0.9,
        status="pending_admin_review",
    )
    assignment = models.EmployeeDepartmentAssignment(
        company_id=company.id,
        employee_id=employee.id,
        department_id=department.id,
        effective_from=date(2026, 1, 1),
        created_by="admin",
        reason="Initial assignment",
    )
    template = models.FaceTemplate(
        company_id=company.id,
        employee_id=employee.id,
        embedding_json="[0.1, 0.2]",
        model_version="test-model",
    )
    image = models.FaceEnrollmentImage(
        company_id=company.id,
        employee_id=employee.id,
        stored_filename=f"face_enrollment/{employee.id}/capture.jpg",
        content_type="image/jpeg",
        file_size=1234,
    )
    daily = models.DailyAttendance(
        company_id=company.id,
        employee_id=employee.id,
        work_date=date(2026, 11, 24),
        total_minutes=480,
        required_minutes=480,
        calculation_status="completed",
    )
    grant = models.FaceRecognitionGrant(
        company_id=company.id,
        employee_id=employee.id,
        token_hash=f"test-grant-{employee.id}",
        confidence=0.98,
        expires_at=datetime.utcnow() + timedelta(minutes=5),
    )
    db.add_all([pending, assignment, template, image, daily, grant])
    db.commit()

    employee_dir = directory / str(employee.id)
    employee_dir.mkdir(parents=True, exist_ok=True)
    (employee_dir / "capture.jpg").write_bytes(b"test-image-bytes")
    return employee, department, punch, session


def test_developer_permanent_delete_requires_exact_employee_code(monkeypatch, tmp_path):
    engine, db = make_db()
    company = models.Company(name="Delete Confirmation Company")
    db.add(company)
    db.flush()
    enrollment_root = tmp_path / "face_enrollment"
    enrollment_root.mkdir()
    employee, department, punch, session = seed_employee_and_history(
        db, company, "D-001", "Delete Candidate", enrollment_root
    )
    monkeypatch.setattr(api_main, "ENROLLMENT_DIR", enrollment_root)

    with pytest.raises(HTTPException) as error:
        api_main.developer_permanently_delete_employee(
            company.id,
            employee.id,
            api_main.DeveloperEmployeePermanentDeletePayload(
                confirm_employee_code="D-002",
                reason="Reuse employee code",
            ),
            {"sub": "developer"},
            db,
        )
    assert error.value.status_code == 422
    assert db.query(models.Employee).filter_by(id=employee.id).count() == 1
    assert db.query(models.PunchEvent).filter_by(id=punch.id).count() == 1
    assert (enrollment_root / str(employee.id) / "capture.jpg").exists()
    db.close()
    engine.dispose()


def test_developer_permanent_delete_removes_employee_history_and_frees_code(monkeypatch, tmp_path):
    engine, db = make_db()
    company = models.Company(name="Delete Main Company")
    other_company = models.Company(name="Other Tenant")
    db.add_all([company, other_company])
    db.flush()

    enrollment_root = tmp_path / "face_enrollment"
    enrollment_root.mkdir()
    employee, department, punch, session = seed_employee_and_history(
        db, company, "003", "Real Employee Candidate", enrollment_root
    )
    db.info["company_id"] = other_company.id
    other_employee = models.Employee(
        company_id=other_company.id,
        employee_code="003",
        full_name="Other Company Employee",
    )
    db.add(other_employee)
    db.commit()
    db.info["company_id"] = company.id
    monkeypatch.setattr(api_main, "ENROLLMENT_DIR", enrollment_root)

    developer = {"sub": "developer"}
    db.info["company_id"] = company.id
    preview = api_main.developer_employee_permanent_delete_preview(
        company.id, employee.id, developer, db
    )
    assert preview["employee"]["employee_code"] == "003"
    assert preview["related_record_counts"] == {
        "department_assignments": 1,
        "face_templates": 1,
        "face_enrollment_images": 1,
        "punch_events": 1,
        "attendance_sessions": 1,
        "pending_attendance_punches": 1,
        "daily_attendance": 1,
        "face_recognition_grants": 1,
    }
    assert preview["enrollment_folder_exists"] is True

    result = api_main.developer_permanently_delete_employee(
        company.id,
        employee.id,
        api_main.DeveloperEmployeePermanentDeletePayload(
            confirm_employee_code="003",
            reason="Replace test employee with actual staff member",
        ),
        developer,
        db,
    )
    assert result["audit_recorded"] is True
    assert result["biometric_files_removed"] is True
    assert not (enrollment_root / str(employee.id)).exists()

    assert db.query(models.Employee).filter(
        models.Employee.id == employee.id,
        models.Employee.company_id == company.id,
    ).count() == 0
    assert db.query(models.EmployeeDepartmentAssignment).filter_by(employee_id=employee.id).count() == 0
    assert db.query(models.FaceTemplate).filter_by(employee_id=employee.id).count() == 0
    assert db.query(models.FaceEnrollmentImage).filter_by(employee_id=employee.id).count() == 0
    assert db.query(models.PunchEvent).filter_by(employee_id=employee.id).count() == 0
    assert db.query(models.AttendanceSession).filter_by(employee_id=employee.id).count() == 0
    assert db.query(models.PendingAttendancePunch).filter_by(employee_id=employee.id).count() == 0
    assert db.query(models.DailyAttendance).filter_by(employee_id=employee.id).count() == 0
    assert db.query(models.FaceRecognitionGrant).filter_by(employee_id=employee.id).count() == 0

    # The department remains in the original company.
    assert db.query(models.Department).filter_by(id=department.id, company_id=company.id).count() == 1
    audit = db.query(models.DeveloperAuditLog).filter_by(
        actor_username="developer",
        action="developer.employee_permanently_deleted",
        entity_id=str(employee.id),
    ).one()
    assert "003" in audit.details
    assert "Replace test employee" in audit.details

    # The same employee code can now be reused in the same company.
    db.add(models.Employee(
        company_id=company.id,
        employee_code="003",
        full_name="Actual Employee",
    ))
    db.commit()
    assert db.query(models.Employee).filter(
        models.Employee.company_id == company.id,
        models.Employee.employee_code == "003",
    ).count() == 1

    # Other tenants and their same-code employee are untouched.
    db.info["company_id"] = other_company.id
    assert db.query(models.Employee).filter(
        models.Employee.company_id == other_company.id,
        models.Employee.employee_code == "003",
    ).count() == 1
    db.close()
    engine.dispose()


def test_developer_cannot_delete_employee_from_another_company():
    engine, db = make_db()
    company_a = models.Company(name="Delete Tenant A")
    company_b = models.Company(name="Delete Tenant B")
    db.add_all([company_a, company_b])
    db.flush()
    employee = models.Employee(
        company_id=company_a.id,
        employee_code="A-001",
        full_name="Company A Employee",
    )
    db.add(employee)
    db.commit()

    with pytest.raises(HTTPException) as error:
        api_main.developer_permanently_delete_employee(
            company_b.id,
            employee.id,
            api_main.DeveloperEmployeePermanentDeletePayload(
                confirm_employee_code="A-001",
                reason="Wrong tenant should not be able to delete this",
            ),
            {"sub": "developer"},
            db,
        )
    assert error.value.status_code == 404
    db.info["company_id"] = company_a.id
    assert db.query(models.Employee).filter_by(id=employee.id).count() == 1
    db.close()
    engine.dispose()
