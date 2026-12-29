from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app import main as api_main, models, auth_service
from app.database import Base


def make_db():
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    Base.metadata.create_all(engine)
    return sessionmaker(bind=engine, autoflush=False, expire_on_commit=False)()


def test_developer_login_bootstraps_persistent_account_and_revocable_session(monkeypatch):
    monkeypatch.setenv("ATTENDEASE_DEVELOPER_USERNAME", "developer-test")
    monkeypatch.setenv("ATTENDEASE_DEVELOPER_PASSWORD", "Initial-Strong-Password-123")
    monkeypatch.setattr(auth_service, "TOKEN_SECRET", "test-token-secret-that-is-at-least-32-characters-long")
    db = make_db()
    request = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"))
    result = api_main.developer_login(
        api_main.DeveloperLoginPayload(username="developer-test", password="Initial-Strong-Password-123"),
        request, db,
    )
    account = db.query(models.DeveloperAccount).filter_by(id=1).one()
    assert account.username == "developer-test"
    assert result["expires_in"] == account.session_ttl_hours * 3600
    session = db.query(models.DeveloperSession).one()
    assert session.ip_address == "127.0.0.1"
    credentials = HTTPAuthorizationCredentials(scheme="Bearer", credentials=result["access_token"])
    payload = api_main._require_developer(credentials, db)
    assert payload["sub"] == "developer-test"
    assert db.query(models.DeveloperSession).one().last_activity_at is not None
    db.close()


def test_developer_logout_all_revokes_existing_tokens(monkeypatch):
    monkeypatch.setenv("ATTENDEASE_DEVELOPER_USERNAME", "developer-test")
    monkeypatch.setenv("ATTENDEASE_DEVELOPER_PASSWORD", "Initial-Strong-Password-123")
    monkeypatch.setattr(auth_service, "TOKEN_SECRET", "test-token-secret-that-is-at-least-32-characters-long")
    db = make_db()
    request = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"))
    result = api_main.developer_login(api_main.DeveloperLoginPayload(username="developer-test", password="Initial-Strong-Password-123"), request, db)
    credentials = HTTPAuthorizationCredentials(scheme="Bearer", credentials=result["access_token"])
    developer = api_main._require_developer(credentials, db)
    revoked = api_main.developer_settings_logout_all(developer, db)
    assert revoked["revoked_count"] == 1
    with pytest.raises(api_main.HTTPException) as exc:
        api_main._require_developer(credentials, db)
    assert exc.value.status_code == 401
    db.close()


def test_developer_security_settings_validate_current_password(monkeypatch):
    monkeypatch.setenv("ATTENDEASE_DEVELOPER_USERNAME", "developer-test")
    monkeypatch.setenv("ATTENDEASE_DEVELOPER_PASSWORD", "Initial-Strong-Password-123")
    monkeypatch.setattr(auth_service, "TOKEN_SECRET", "test-token-secret-that-is-at-least-32-characters-long")
    db = make_db()
    request = SimpleNamespace(client=SimpleNamespace(host="127.0.0.1"))
    result = api_main.developer_login(api_main.DeveloperLoginPayload(username="developer-test", password="Initial-Strong-Password-123"), request, db)
    credentials = HTTPAuthorizationCredentials(scheme="Bearer", credentials=result["access_token"])
    developer = api_main._require_developer(credentials, db)
    saved = api_main.developer_settings_security(api_main.DeveloperSecuritySettingsPayload(current_password="Initial-Strong-Password-123", session_ttl_hours=4), developer, db)
    assert saved["session_ttl_hours"] == 4
    assert db.query(models.DeveloperAccount).one().session_ttl_hours == 4
    db.close()