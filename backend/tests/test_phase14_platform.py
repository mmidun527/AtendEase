from datetime import datetime, timedelta

import pytest
from fastapi import HTTPException
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from app import auth_service, models
from app.database import Base


def make_session():
    engine = create_engine("sqlite:///:memory:")
    Base.metadata.create_all(engine)
    factory = sessionmaker(bind=engine, autoflush=False, autocommit=False)
    return factory()


def auth_fixture(monkeypatch, active=True, expires_at=None):
    monkeypatch.setattr(auth_service, "TOKEN_SECRET", "phase14-test-secret-" + "x" * 40)
    db = make_session()
    company = models.Company(
        name="Phase 14 Test Co",
        is_active=active,
        subscription_expires_at=expires_at,
    )
    db.add(company)
    db.flush()
    user = models.AdminUser(
        company_id=company.id,
        username="phase14-admin",
        password_hash="test-hash",
        role="admin",
        company_name=company.name,
        is_active=True,
    )
    db.add(user)
    db.commit()
    token = auth_service.issue_token(user.username, user.role, company.id)
    credentials = HTTPAuthorizationCredentials(scheme="Bearer", credentials=token)
    return db, user, credentials


def test_subscription_plan_and_company_limits_persist():
    db = make_session()
    plan = models.SubscriptionPlan(
        name="Test Growth",
        monthly_price=999,
        annual_price=9990,
        max_employees=75,
        max_admins=5,
        storage_limit_mb=1000,
        features_json='["Reports"]',
    )
    db.add(plan)
    db.flush()
    company = models.Company(
        name="Plan Company",
        plan_id=plan.id,
        max_employees=plan.max_employees,
        max_admins=plan.max_admins,
        storage_limit_mb=plan.storage_limit_mb,
    )
    db.add(company)
    db.commit()

    saved = db.get(models.Company, company.id)
    assert saved is not None
    assert saved.is_active is True
    assert saved.max_employees == 75
    assert saved.max_admins == 5
    assert saved.storage_limit_mb == 1000
    assert saved.plan_id == plan.id
    db.close()


def test_active_company_token_sets_tenant_scope(monkeypatch):
    db, user, credentials = auth_fixture(monkeypatch, active=True)
    authenticated = auth_service.get_current_admin(credentials, db)
    assert authenticated.id == user.id
    assert db.info["company_id"] == user.company_id
    db.close()


def test_suspended_company_token_is_rejected(monkeypatch):
    db, _, credentials = auth_fixture(monkeypatch, active=False)
    with pytest.raises(HTTPException) as error:
        auth_service.get_current_admin(credentials, db)
    assert error.value.status_code == 403
    assert "suspended" in error.value.detail.lower()
    db.close()


def test_expired_subscription_enters_grace_period(monkeypatch):
    db, _, credentials = auth_fixture(
        monkeypatch,
        active=True,
        expires_at=datetime.utcnow() - timedelta(minutes=1),
    )
    authenticated = auth_service.get_current_admin(credentials, db)
    assert authenticated.username == "phase14-admin"
    company = db.get(models.Company, authenticated.company_id)
    state = auth_service.subscription_access_state(company)
    assert state["status"] == "grace_period"
    assert 1 <= state["grace_days_remaining"] <= 7
    db.close()


def test_subscription_is_rejected_after_grace_period(monkeypatch):
    db, _, credentials = auth_fixture(
        monkeypatch,
        active=True,
        expires_at=datetime.utcnow() - timedelta(days=7, minutes=1),
    )
    with pytest.raises(HTTPException) as error:
        auth_service.get_current_admin(credentials, db)
    assert error.value.status_code == 403
    assert error.value.detail["code"] == "subscription_expired"
    db.close()


def test_developer_audit_is_separate_from_tenant_audit():
    db = make_session()
    db.add(models.DeveloperAuditLog(
        actor_username="operator",
        action="developer.login_succeeded",
        entity_type="session",
    ))
    db.commit()
    assert db.query(models.DeveloperAuditLog).count() == 1
    assert db.query(models.AuditLog).count() == 0
    db.close()
