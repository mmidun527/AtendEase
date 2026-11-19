import base64
import hashlib
import hmac
import json
import os
import secrets
from datetime import datetime, timedelta, timezone
from fastapi import Depends, HTTPException
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from sqlalchemy.orm import Session
from .database import get_db
from . import models

TOKEN_SECRET = os.getenv("ATTENDEASE_TOKEN_SECRET", "")
TOKEN_TTL_HOURS = int(os.getenv("ATTENDEASE_TOKEN_TTL_HOURS", "8"))
bearer = HTTPBearer(auto_error=False)


def hash_password(password: str) -> str:
    if len(password) < 12:
        raise ValueError("Password must be at least 12 characters.")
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


def issue_token(username: str, role: str, company_id: int) -> str:
    if len(TOKEN_SECRET) < 32:
        raise HTTPException(status_code=503, detail="Set ATTENDEASE_TOKEN_SECRET to a random secret of at least 32 characters.")
    now = datetime.now(timezone.utc)
    payload = {"sub": username, "role": role, "company_id": company_id, "iat": int(now.timestamp()),
               "exp": int((now + timedelta(hours=TOKEN_TTL_HOURS)).timestamp())}
    body = _b64(json.dumps(payload, separators=(",", ":")).encode())
    signature = _b64(hmac.new(TOKEN_SECRET.encode(), body.encode(), hashlib.sha256).digest())
    return body + "." + signature


def get_current_admin(
    credentials: HTTPAuthorizationCredentials | None = Depends(bearer),
    db: Session = Depends(get_db),
):
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise HTTPException(status_code=401, detail="Administrator login required.", headers={"WWW-Authenticate": "Bearer"})
    try:
        body, signature = credentials.credentials.split(".", 1)
        expected = _b64(hmac.new(TOKEN_SECRET.encode(), body.encode(), hashlib.sha256).digest())
        if len(TOKEN_SECRET) < 32 or not hmac.compare_digest(signature, expected):
            raise ValueError("bad signature")
        payload = json.loads(base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        if int(payload["exp"]) <= int(datetime.now(timezone.utc).timestamp()):
            raise ValueError("expired")
        username = str(payload["sub"])
        user = db.query(models.AdminUser).filter(
            models.AdminUser.username == username,
            models.AdminUser.is_active.is_(True)
        ).first()
        if user is None or user.role != payload.get("role") or user.company_id != int(payload.get("company_id", 0)):
            raise ValueError("revoked")
        company = db.get(models.Company, user.company_id)
        if company is None or not company.is_active:
            raise HTTPException(status_code=403, detail="This company workspace is suspended. Contact AttendEase support.")
        if company.subscription_expires_at and company.subscription_expires_at <= datetime.utcnow():
            raise HTTPException(status_code=403, detail="This company's subscription has expired. Contact AttendEase support.")
        db.info["company_id"] = user.company_id
        return user
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=401, detail="Login token is invalid or expired.", headers={"WWW-Authenticate": "Bearer"}) from exc


def require_admin(user=Depends(get_current_admin)):
    if user.role != "admin":
        raise HTTPException(status_code=403, detail="Administrator role required.")
    return user
