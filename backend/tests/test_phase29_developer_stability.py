from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import auth_service, main as api_main, models
from app.database import Base


def make_db():
    engine = create_engine(
        "sqlite://",
        connect_args={"check_same_thread": False},
        poolclass=StaticPool,
    )
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)
    return factory()


def make_admin(db, company, username="phase29-admin"):
    user = models.AdminUser(
        company_id=company.id,
        username=username,
        password_hash="test-password-hash",
        role="admin",
        company_name=company.name,
        is_active=True,
        token_version=0,
        failed_login_attempts=0,
    )
    db.add(user)
    db.flush()
    return user


def set_developer_secret(monkeypatch):
    monkeypatch.setattr(auth_service, "TOKEN_SECRET", "phase29-test-secret-" + "x" * 40)
    monkeypatch.setenv("ATTENDEASE_DEVELOPER_USERNAME", "phase29-developer")


def test_developer_guard_requires_bearer_scheme_and_developer_claims(monkeypatch):
    set_developer_secret(monkeypatch)
    valid_token = auth_service.issue_token("phase29-developer", "developer", 0)

    valid = HTTPAuthorizationCredentials(scheme="Bearer", credentials=valid_token)
    assert api_main._require_developer(valid)["role"] == "developer"

    wrong_scheme = HTTPAuthorizationCredentials(scheme="Basic", credentials=valid_token)
    with pytest.raises(HTTPException) as scheme_error:
        api_main._require_developer(wrong_scheme)
    assert scheme_error.value.status_code == 401
    assert scheme_error.value.headers["WWW-Authenticate"] == "Bearer"

    company_admin_token = auth_service.issue_token("company-admin", "admin", 1)
    wrong_role = HTTPAuthorizationCredentials(scheme="Bearer", credentials=company_admin_token)
    with pytest.raises(HTTPException) as role_error:
        api_main._require_developer(wrong_role)
    assert role_error.value.status_code == 401


def test_developer_guard_rejects_expired_tokens(monkeypatch):
    set_developer_secret(monkeypatch)
    monkeypatch.setattr(auth_service, "TOKEN_TTL_HOURS", -1)
    expired_token = auth_service.issue_token("phase29-developer", "developer", 0)
    credentials = HTTPAuthorizationCredentials(scheme="Bearer", credentials=expired_token)

    with pytest.raises(HTTPException) as error:
        api_main._require_developer(credentials)
    assert error.value.status_code == 401


def test_legacy_company_suspend_requires_reason_and_preserves_data():
    db = make_db()
    company = models.Company(name="Phase 29 Retained Company")
    db.add(company)
    db.flush()
    employee = models.Employee(
        company_id=company.id,
        employee_code="P29-001",
        full_name="Retained Employee",
    )
    db.add(employee)
    db.commit()

    developer = {"sub": "phase29-developer"}
    with pytest.raises(HTTPException) as missing_reason:
        api_main.developer_update_company(
            company.id,
            api_main.DeveloperCompanyUpdate(is_active=False),
            developer,
            db,
        )
    assert missing_reason.value.status_code == 422
    assert db.get(models.Company, company.id).is_active is True

    suspended = api_main.developer_update_company(
        company.id,
        api_main.DeveloperCompanyUpdate(is_active=False, reason="Policy review"),
        developer,
        db,
    )
    assert suspended["is_active"] is False
    assert db.query(models.Employee).filter(
        models.Employee.company_id == company.id,
        models.Employee.id == employee.id,
    ).count() == 1

    history = db.query(models.CompanySuspensionHistory).filter_by(company_id=company.id).one()
    assert history.action == "company_suspended"
    assert history.previous_status == "active"
    assert history.new_status == "suspended"
    assert history.reason == "Policy review"
    assert history.actor_username == "phase29-developer"

    api_main.developer_update_company(
        company.id,
        api_main.DeveloperCompanyUpdate(is_active=True, reason="Review completed"),
        developer,
        db,
    )
    restored = db.get(models.Company, company.id)
    assert restored.is_active is True
    assert restored.suspension_reason is None
    assert db.query(models.CompanySuspensionHistory).filter_by(company_id=company.id).count() == 2
    assert db.query(models.DeveloperAuditLog).filter_by(entity_id=str(company.id)).count() >= 2
    db.close()


def test_expired_company_suspension_restores_access_and_records_history():
    db = make_db()
    company = models.Company(
        name="Phase 29 Expired Suspension",
        is_active=False,
        suspension_reason="Temporary suspension",
        suspended_at=datetime.utcnow() - timedelta(days=2),
        suspended_by="phase29-developer",
        suspension_expires_at=datetime.utcnow() - timedelta(minutes=1),
    )
    db.add(company)
    db.commit()

    restored_count = api_main._phase28_restore_expired_companies(db)
    db.refresh(company)

    assert restored_count == 1
    assert company.is_active is True
    assert company.suspension_reason is None
    assert company.suspended_at is None
    assert company.suspension_expires_at is None
    history = db.query(models.CompanySuspensionHistory).filter_by(company_id=company.id).one()
    assert history.action == "suspension_expired"
    assert history.is_automatic is True
    assert history.actor_role == "system"
    db.close()


def test_company_usage_aggregates_are_correct_and_grouped_per_company():
    db = make_db()
    first = models.Company(name="Phase 29 Aggregate A")
    second = models.Company(name="Phase 29 Aggregate B")
    db.add_all([first, second])
    db.flush()

    employee_a = models.Employee(
        company_id=first.id, employee_code="P29-A1", full_name="A One", is_active=True
    )
    employee_a2 = models.Employee(
        company_id=first.id, employee_code="P29-A2", full_name="A Two", is_active=False
    )
    employee_b = models.Employee(
        company_id=second.id, employee_code="P29-B1", full_name="B One", is_active=True
    )
    db.add_all([employee_a, employee_a2, employee_b])
    db.flush()
    admin_a = make_admin(db, first, "phase29-a-admin")
    make_admin(db, second, "phase29-b-admin")
    db.add_all([
        models.PunchEvent(company_id=first.id, employee_id=employee_a.id,
            event_type="IN", occurred_at=datetime(2026, 11, 23, 9, 0)),
        models.PunchEvent(company_id=first.id, employee_id=employee_a.id,
            event_type="OUT", occurred_at=datetime(2026, 11, 23, 17, 0)),
        models.PunchEvent(company_id=second.id, employee_id=employee_b.id,
            event_type="IN", occurred_at=datetime(2026, 11, 23, 9, 0)),
        models.FaceEnrollmentImage(company_id=first.id, employee_id=employee_a.id,
            stored_filename="p29-a.jpg", content_type="image/jpeg", file_size=1024),
        models.FaceEnrollmentImage(company_id=first.id, employee_id=employee_a2.id,
            stored_filename="p29-a2.jpg", content_type="image/jpeg", file_size=2048),
    ])
    db.commit()

    usage = api_main._company_usage_map(db, [first.id, second.id])
    assert usage[first.id] == {
        "employees": 2, "active_employees": 1, "admins": 1, "accounts": 1,
        "punch_events": 2, "storage_bytes": 3072, "storage_mb": round(3072 / 1048576, 2),
    }
    assert usage[second.id]["employees"] == 1
    assert usage[second.id]["active_employees"] == 1
    assert usage[second.id]["admins"] == 1
    assert usage[second.id]["punch_events"] == 1
    assert usage[second.id]["storage_bytes"] == 0

    # The helper must not depend on, or alter, the caller's active tenant scope.
    db.info["company_id"] = first.id
    previous = api_main._developer_unscoped(db)
    try:
        _ = api_main._company_usage_map(db, [first.id, second.id])
    finally:
        api_main._restore_scope(db, previous)
    assert db.info["company_id"] == first.id
    db.close()


def test_session_revocation_updates_rows_and_increments_token_version():
    db = make_db()
    company = models.Company(name="Phase 29 Session Company")
    db.add(company)
    db.flush()
    user = make_admin(db, company)
    now = datetime.utcnow()
    active = models.UserSession(
        session_id="phase29-active-session", user_id=user.id, company_id=company.id,
        username=user.username, token_version=0, created_at=now,
        expires_at=now + timedelta(hours=1),
    )
    expired = models.UserSession(
        session_id="phase29-expired-session", user_id=user.id, company_id=company.id,
        username=user.username, token_version=0, created_at=now - timedelta(days=1),
        expires_at=now - timedelta(minutes=1),
    )
    db.add_all([active, expired])
    db.commit()

    revoked = api_main._phase28_revoke_sessions(
        db, user, "phase29-developer", "Security review",
    )
    db.commit()
    db.refresh(user)
    db.refresh(active)
    db.refresh(expired)

    assert revoked == 1
    assert user.token_version == 1
    assert active.revoked_at is not None
    assert active.revoked_by == "phase29-developer"
    assert active.revocation_reason == "Security review"
    assert expired.revoked_at is None
    db.close()


def test_auth_activity_timestamps_are_not_written_on_every_request(monkeypatch):
    set_developer_secret(monkeypatch)
    db = make_db()
    company = models.Company(name="Phase 29 Auth Company")
    db.add(company)
    db.flush()
    user = make_admin(db, company, username="phase29-auth-user")
    baseline = datetime(2026, 11, 23, 10, 0, 0)
    user.last_activity_at = baseline
    session = models.UserSession(
        session_id="phase29-auth-session",
        user_id=user.id,
        company_id=company.id,
        username=user.username,
        token_version=0,
        created_at=baseline,
        last_activity_at=baseline,
        expires_at=baseline + timedelta(hours=8),
    )
    db.add(session)
    db.commit()

    token = auth_service.issue_token(
        user.username, user.role, company.id, session.session_id, user.token_version,
    )
    credentials = HTTPAuthorizationCredentials(scheme="Bearer", credentials=token)

    class FrozenDateTime(datetime):
        @classmethod
        def utcnow(cls):
            return baseline + timedelta(minutes=1)

        @classmethod
        def now(cls, tz=None):
            current = baseline + timedelta(minutes=1)
            return current.replace(tzinfo=tz) if tz is not None else current

    monkeypatch.setattr(auth_service, "datetime", FrozenDateTime)
    authenticated = auth_service.authenticate_admin_token(credentials, db)

    db.refresh(authenticated)
    db.refresh(session)
    assert authenticated.last_activity_at == baseline
    assert session.last_activity_at == baseline
    assert db.info["company_id"] == company.id
    assert db.info["current_session_id"] == session.session_id
    db.close()
