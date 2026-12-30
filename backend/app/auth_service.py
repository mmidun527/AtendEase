import base64
import hashlib
import hmac
import json
import os
import secrets
from datetime import datetime, timedelta, timezone
from fastapi import Depends, HTTPException, Request
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from sqlalchemy.orm import Session
from .database import get_db
from . import models

TOKEN_SECRET = os.getenv("ATTENDEASE_TOKEN_SECRET", "")
TOKEN_TTL_HOURS = int(os.getenv("ATTENDEASE_TOKEN_TTL_HOURS", "8"))
bearer = HTTPBearer(auto_error=False)


def hash_password(password: str, min_length: int = 12) -> str:
    if len(password) < min_length:
        raise ValueError(f"Password must be at least {min_length} characters.")
    salt = secrets.token_bytes(16)
    derived = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 310_000)
    return "pbkdf2_sha256$310000$" + base64.urlsafe_b64encode(salt).decode() + "$" + base64.urlsafe_b64encode(derived).decode()


def verify_password(password: str, stored: str) -> bool:
    try:
        scheme, rounds, salt_b64, hash_b64 = stored.split("$")
        if scheme != "pbkdf2_sha256":
            return False
        salt = base64.urlsafe_b64decode(salt_b64.encode())
        expected = base64.urlsafe_b64decode(hash_b64.encode())
        actual = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, int(rounds))
        return hmac.compare_digest(actual, expected)
    except Exception:
        return False


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode().rstrip("=")


def issue_token(username: str, role: str, company_id: int, session_id: str | None = None,
               token_version: int = 0, ttl_hours: int | None = None,
               client_type: str | None = None, device_id: str | None = None) -> str:
    if len(TOKEN_SECRET) < 32:
        raise HTTPException(status_code=503, detail="Set ATTENDEASE_TOKEN_SECRET to a random secret of at least 32 characters.")
    now = datetime.now(timezone.utc)
    effective_ttl_hours = int(ttl_hours if ttl_hours is not None else TOKEN_TTL_HOURS)
    payload = {"sub": username, "role": role, "company_id": company_id, "ver": int(token_version),
               "iat": int(now.timestamp()), "exp": int((now + timedelta(hours=effective_ttl_hours)).timestamp())}
    if session_id:
        payload["sid"] = session_id
    if client_type == "android_terminal" and device_id:
        payload["client"] = "android_terminal"
        payload["device_id"] = device_id
    body = _b64(json.dumps(payload, separators=(",", ":")).encode())
    signature = _b64(hmac.new(TOKEN_SECRET.encode(), body.encode(), hashlib.sha256).digest())
    return body + "." + signature


SUBSCRIPTION_GRACE_DAYS = 7
GRACE_PERIOD_PUNCH_PATHS = {
    "/api/attendance/auto-punch",
    "/api/attendance/punch",
    "/api/terminal/offline-punches/sync",
}


def subscription_access_state(company, now: datetime | None = None) -> dict:
    """Return the effective subscription state, including the fixed seven-day grace window."""
    now = now or datetime.utcnow()
    expires_at = company.subscription_expires_at
    if expires_at is None or expires_at > now:
        return {"status": "active", "grace_days_remaining": 0, "grace_ends_at": None}
    grace_ends_at = expires_at + timedelta(days=SUBSCRIPTION_GRACE_DAYS)
    if now < grace_ends_at:
        remaining = max(1, (grace_ends_at.date() - now.date()).days)
        return {"status": "grace_period", "grace_days_remaining": min(SUBSCRIPTION_GRACE_DAYS, remaining),
                "grace_ends_at": grace_ends_at.isoformat()}
    return {"status": "expired", "grace_days_remaining": 0, "grace_ends_at": grace_ends_at.isoformat()}


def authenticate_admin_token(credentials: HTTPAuthorizationCredentials | None, db: Session,
                              allow_password_reset: bool = False,
                              allow_terminal_client: bool = False,
                              require_terminal_client: bool = False,
                              request: Request | None = None):
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise HTTPException(status_code=401, detail="Administrator login required.", headers={"WWW-Authenticate": "Bearer"})
    try:
        body, signature = credentials.credentials.split(".", 1)
        expected = _b64(hmac.new(TOKEN_SECRET.encode(), body.encode(), hashlib.sha256).digest())
        if len(TOKEN_SECRET) < 32 or not hmac.compare_digest(signature, expected):
            raise ValueError("bad signature")
        payload = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        is_terminal_client = payload.get("client") == "android_terminal"
        if is_terminal_client and not allow_terminal_client:
            raise ValueError("terminal-scoped token cannot access administrator APIs")
        if require_terminal_client and not is_terminal_client:
            raise ValueError("Android terminal token required")
        now_epoch = int(datetime.now(timezone.utc).timestamp())
        if int(payload["exp"]) <= now_epoch:
            raise ValueError("expired")
        username = str(payload["sub"])
        user = db.query(models.AdminUser).filter(
            models.AdminUser.username == username,
            models.AdminUser.is_active.is_(True)
        ).first()
        if user is None or user.role != payload.get("role") or user.company_id != int(payload.get("company_id", 0)):
            raise ValueError("revoked")
        now = datetime.utcnow()
        if int(getattr(user, "token_version", 0) or 0) != int(payload.get("ver", 0)):
            raise ValueError("session revoked")
        # Enforce temporary locks even for already-issued tokens. Expiry is
        # evaluated against the database on every protected request.
        if user.locked_until and user.locked_until <= now:
            user.locked_until = None
            user.locked_at = None
            user.lock_reason = None
            db.add(models.PlatformUserEvent(user_id=user.id, company_id=user.company_id, username=user.username,
                role=user.role, event_type="account.unlocked", result="success",
                reason="Temporary account lock expired.", actor_username="system", actor_role="system"))
            db.commit()
        if user.locked_until and user.locked_until > now:
            raise HTTPException(status_code=423, detail="This account is temporarily locked. Contact your company administrator.")
        sid = payload.get("sid")
        session = None
        if sid:
            session = db.query(models.UserSession).filter(
                models.UserSession.session_id == sid,
                models.UserSession.user_id == user.id,
                models.UserSession.token_version == int(payload.get("ver", 0)),
                models.UserSession.revoked_at.is_(None),
                models.UserSession.expires_at > now,
            ).first()
            if session is None:
                raise ValueError("session revoked")
            db.info["current_session_id"] = sid
        elif int(getattr(user, "token_version", 0) or 0) != 0:
            raise ValueError("legacy token revoked")
        if is_terminal_client:
            if user.role not in ("admin", "terminal"):
                raise ValueError("Android terminal account role is not permitted")
            device_id = str(payload.get("device_id") or "")
            device = db.query(models.TerminalDevice).filter(
                models.TerminalDevice.user_id == user.id,
                models.TerminalDevice.company_id == user.company_id,
                models.TerminalDevice.device_id == device_id,
                models.TerminalDevice.is_active.is_(True),
            ).first()
            if device is None:
                raise ValueError("Android terminal device revoked")
            device.last_seen_at = now
        if user.force_password_reset and not allow_password_reset:
            raise HTTPException(status_code=403, detail={"code": "password_reset_required", "message": "You must change your password before continuing."})
        company = db.get(models.Company, user.company_id)
        if company is None:
            raise HTTPException(status_code=403, detail="Company workspace is unavailable.")
        if company.suspension_expires_at and company.suspension_expires_at <= now and not company.is_active:
            company.is_active = True
            history = models.CompanySuspensionHistory(
                company_id=company.id, company_name_snapshot=company.name,
                previous_status="suspended", new_status="active", action="suspension_expired",
                reason=company.suspension_reason or "Temporary company suspension expired.",
                actor_username="system", actor_role="system", suspension_expires_at=company.suspension_expires_at,
                is_automatic=True,
            )
            db.add(history)
            db.add(models.DeveloperAuditLog(actor_username="system", action="company.suspension_expired",
                entity_type="company", entity_id=str(company.id),
                details=json.dumps({"company_name": company.name, "reason": history.reason}, ensure_ascii=False)))
            company.suspension_reason = None
            company.suspended_at = None
            company.suspended_by = None
            company.suspension_expires_at = None
            db.commit()
        if not company.is_active:
            raise HTTPException(
                status_code=403,
                detail=company.suspension_reason or "This company workspace is suspended. Contact AttendEase support.",
            )
        if company.subscription_starts_at and company.subscription_starts_at > now:
            raise HTTPException(status_code=403, detail="This company's subscription has not started yet. Contact AttendEase support.")
        access_state = subscription_access_state(company, now)
        if access_state["status"] == "expired":
            raise HTTPException(status_code=403, detail={
                "code": "subscription_expired",
                "message": "Your subscription and 7-day grace period have ended. Renew your subscription to continue.",
                "grace_ends_at": access_state["grace_ends_at"],
            })
        if access_state["status"] == "grace_period":
            method = request.method.upper() if request is not None else "GET"
            path = request.url.path if request is not None else ""
            # Grace period is deliberately read-only except for live and offline
            # attendance capture/synchronization. Employee and settings mutations
            # remain blocked until the subscription is renewed.
            if method not in ("GET", "HEAD", "OPTIONS") and path not in GRACE_PERIOD_PUNCH_PATHS:
                raise HTTPException(status_code=403, detail={
                    "code": "subscription_grace_read_only",
                    "message": "Your subscription has expired. During the 7-day grace period, attendance punching and viewing existing records remain available. Renew to manage employees and settings.",
                    "grace_days_remaining": access_state["grace_days_remaining"],
                    "grace_ends_at": access_state["grace_ends_at"],
                })
        db.info["company_id"] = user.company_id
        activity_interval = timedelta(minutes=5)
        user_activity_due = (
            user.last_activity_at is None
            or now - user.last_activity_at >= activity_interval
        )
        session_activity_due = bool(
            session and (
                session.last_activity_at is None
                or now - session.last_activity_at >= activity_interval
            )
        )
        if user_activity_due or session_activity_due:
            user.last_activity_at = now
            if session is not None:
                session.last_activity_at = now
            db.commit()
        return user
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=401, detail="Login token is invalid, expired, or revoked.", headers={"WWW-Authenticate": "Bearer"}) from exc


def get_current_admin(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    db: Session = Depends(get_db),
    request: Request = None,
):
    allow_reset = bool(request and request.url.path == "/api/auth/change-password")
    return authenticate_admin_token(credentials, db, allow_password_reset=allow_reset, request=request)


def get_current_session_user(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    db: Session = Depends(get_db),
    request: Request = None,
):
    """Validate either a normal web session or a device-bound Android session."""
    return authenticate_admin_token(credentials, db, allow_terminal_client=True, request=request)


def get_current_terminal(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    db: Session = Depends(get_db),
    request: Request = None,
):
    """Validate an explicitly scoped, registered Android terminal session."""
    user = authenticate_admin_token(
        credentials, db, allow_terminal_client=True, require_terminal_client=True, request=request
    )
    if user.role not in ("admin", "terminal"):
        raise HTTPException(status_code=403, detail="Authorized company account required.")
    return user


def require_admin(user=Depends(get_current_admin)):
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="Administrator role required.")
    return user
