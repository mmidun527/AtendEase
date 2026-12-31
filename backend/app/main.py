import json
import os
import base64
import hmac
import uuid
import csv
import io
import re
import asyncio
import logging
import secrets
import hashlib
from pathlib import Path
from dotenv import load_dotenv
load_dotenv(Path(__file__).resolve().parents[1] / ".env")
from datetime import time, datetime, date, timedelta, timezone
from zoneinfo import ZoneInfo
from math import ceil
from contextlib import asynccontextmanager

import cv2
import numpy as np
from fastapi import FastAPI, Depends, HTTPException, UploadFile, File, Form, Request, BackgroundTasks
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import text, inspect, update, func, case, or_
from sqlalchemy.orm import Session
from sqlalchemy.exc import IntegrityError

from .database import Base, engine, get_db, SessionLocal
from .subscription_pricing import ensure_pricing_plans, get_pricing_quote, validate_employee_capacity
from . import models
from .report_service import build_monthly_report, build_advanced_monthly_report
from .report_export import create_monthly_workbook
from .attendance_management import build_attendance_rows, build_attendance_analytics, query_punch_events, export_rows
from fastapi.responses import Response, StreamingResponse, JSONResponse
from pydantic import BaseModel, Field
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from .attendance_service import now_ist_naive, next_punch_for_employee, employee_day_summary, refresh_daily_record, attendance_work_date
from .face_service import build_template, recognize, detect_face_count, FaceModelUnavailable, FaceProcessingError, MODEL_VERSION, SIMILARITY_THRESHOLD
from .auth_service import get_current_admin, get_current_session_user, get_current_terminal, require_admin, verify_password, issue_token, hash_password, subscription_access_state, SUBSCRIPTION_GRACE_DAYS
from .department_service import ensure_initial_assignment, change_employee_department, india_business_date
from .schemas import (
    HealthResponse, DepartmentCreate, DepartmentRead, DepartmentUpdate, DepartmentDeactivate, EmployeeDepartmentAssignmentRequest,
    EmployeeCreate, EmployeeUpdate, EmployeeRead, PunchCreate, AutoPunchPayload, PendingPunchResolutionPayload, OfflinePunchSyncPayload
)

APP_VERSION = "0.16.0"
BASE_DIR = Path(__file__).resolve().parents[1]
PRIVATE_DATA_DIR = Path(os.getenv("PRIVATE_DATA_DIR", str(BASE_DIR / "private_data")))
ENROLLMENT_DIR = PRIVATE_DATA_DIR / "face_enrollment"
MAX_IMAGE_BYTES = 5 * 1024 * 1024

class PushSubscriptionPayload(BaseModel):
    endpoint: str = Field(min_length=20, max_length=4000)
    keys: dict[str, str]

class DeveloperNotificationPayload(BaseModel):
    title: str = Field(min_length=3, max_length=160)
    message: str = Field(min_length=3, max_length=500)
MAX_IMAGES_PER_EMPLOYEE = 10
ALLOWED_CONTENT_TYPES = {"image/jpeg", "image/png", "image/webp"}

logger = logging.getLogger("attendease.phase15")


def _prepare_vapid_private_key_for_pywebpush() -> str:
    """Validate the configured PEM pair and return py_vapid's expected base64url DER key."""
    public_key_text = os.getenv("ATTENDEASE_VAPID_PUBLIC_KEY", "").strip()
    private_key_pem = os.getenv("ATTENDEASE_VAPID_PRIVATE_KEY", "")
    if not public_key_text or not private_key_pem:
        raise ValueError("VAPID public/private key environment variables are missing.")

    # Render commonly stores multiline PEM values with literal backslash-n sequences.
    private_key_pem = private_key_pem.replace("\\n", "\n").strip()
    private_key = serialization.load_pem_private_key(
        private_key_pem.encode("utf-8"),
        password=None,
    )
    if not isinstance(private_key, ec.EllipticCurvePrivateKey) or not isinstance(
        private_key.curve, ec.SECP256R1
    ):
        raise ValueError("VAPID private key must be an EC P-256 key.")

    derived_public_key = private_key.public_key().public_bytes(
        encoding=serialization.Encoding.X962,
        format=serialization.PublicFormat.UncompressedPoint,
    )
    try:
        padded_public_key = public_key_text + ("=" * (-len(public_key_text) % 4))
        configured_public_key = base64.urlsafe_b64decode(padded_public_key.encode("ascii"))
    except Exception as exc:
        raise ValueError("VAPID public key is not valid base64url.") from exc

    if not hmac.compare_digest(derived_public_key, configured_public_key):
        raise ValueError("VAPID public and private keys do not match.")

    # pywebpush/py_vapid expects a base64url-encoded DER key string, not PEM text.
    private_der = private_key.private_bytes(
        encoding=serialization.Encoding.DER,
        format=serialization.PrivateFormat.PKCS8,
        encryption_algorithm=serialization.NoEncryption(),
    )
    return base64.urlsafe_b64encode(private_der).decode("ascii").rstrip("=")


NOTIFICATION_HISTORY_LIMIT = 50


def _notification_timestamp_utc(value: datetime | None):
    """Serialize database UTC timestamps with an explicit UTC offset for browser clients."""
    if value is None:
        return None
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    else:
        value = value.astimezone(timezone.utc)
    return value.isoformat().replace("+00:00", "Z")


def _prune_notification_history(db: Session, company_id: int, recipient_user_id: int) -> int:
    """Keep only the newest notification events for one company administrator."""
    stale_ids = db.query(models.NotificationEvent.id).filter(
        models.NotificationEvent.company_id == company_id,
        models.NotificationEvent.recipient_user_id == recipient_user_id,
    ).order_by(
        models.NotificationEvent.created_at.desc(),
        models.NotificationEvent.id.desc(),
    ).offset(NOTIFICATION_HISTORY_LIMIT).subquery()
    return db.query(models.NotificationEvent).filter(
        models.NotificationEvent.company_id == company_id,
        models.NotificationEvent.recipient_user_id == recipient_user_id,
        models.NotificationEvent.id.in_(stale_ids),
    ).delete(synchronize_session=False)


def _deliver_company_notification(company_id: int, event_type: str, title: str, body: str):
    """Persist and deliver one company notification to active Admin accounts with subscriptions."""
    with SessionLocal() as db:
        admins = db.query(models.AdminUser).filter(
            models.AdminUser.company_id == company_id,
            models.AdminUser.role == "admin",
            models.AdminUser.is_active.is_(True),
        ).all()
        for admin_user in admins:
            recent = db.query(models.NotificationEvent.id).filter(
                models.NotificationEvent.company_id == company_id,
                models.NotificationEvent.recipient_user_id == admin_user.id,
                models.NotificationEvent.event_type == event_type,
                models.NotificationEvent.body == body[:500],
                models.NotificationEvent.created_at >= datetime.utcnow() - timedelta(hours=24),
            ).first()
            if recent:
                continue
            event = models.NotificationEvent(
                company_id=company_id,
                recipient_user_id=admin_user.id,
                event_type=event_type,
                title=title[:160],
                body=body[:500],
            )
            db.add(event)
            db.flush()
            _prune_notification_history(db, company_id, admin_user.id)
            subscriptions = db.query(models.NotificationSubscription).filter(
                models.NotificationSubscription.company_id == company_id,
                models.NotificationSubscription.user_id == admin_user.id,
                models.NotificationSubscription.enabled.is_(True),
            ).all()
            if not subscriptions:
                logger.info("No active push subscriptions for notification recipient user %s", admin_user.id)
                continue
            try:
                vapid_private_key = _prepare_vapid_private_key_for_pywebpush()
            except Exception as exc:
                logger.error(
                    "Push notification configuration invalid; delivery skipped for user %s (%s): %s",
                    admin_user.id, type(exc).__name__, exc,
                )
                continue

            subject = os.getenv("ATTENDEASE_VAPID_SUBJECT", "mailto:support@attendease.com")
            for subscription in subscriptions:
                try:
                    from pywebpush import webpush
                    webpush(
                        subscription_info={
                            "endpoint": subscription.endpoint,
                            "keys": {"p256dh": subscription.p256dh, "auth": subscription.auth},
                        },
                        data=json.dumps({"title": title, "body": body, "event_type": event_type,
                                         "event_id": event.id, "url": "/"}),
                        vapid_private_key=vapid_private_key,
                        vapid_claims={"sub": subject},
                        ttl=60 * 60 * 24,
                    )
                    subscription.last_success_at = datetime.utcnow()
                    event.delivered_at = datetime.utcnow()
                    logger.info("Push notification delivered to user %s", admin_user.id)
                except Exception as exc:
                    status_code = getattr(getattr(exc, "response", None), "status_code", None)
                    if status_code in (404, 410):
                        db.delete(subscription)
                        logger.warning("Removed expired push subscription for user %s (HTTP %s)",
                                       admin_user.id, status_code)
                    else:
                        logger.warning("Push notification delivery failed for user %s: %s",
                                       admin_user.id, exc)
        db.commit()




def _reconcile_stale_sessions_once():
    """Reconcile session timers for every active employee across all companies."""
    from .session_service import get_or_reconcile_session
    now = now_ist_naive()
    with SessionLocal() as db:
        employee_refs = db.query(models.Employee.id, models.Employee.company_id).filter(
            models.Employee.is_active.is_(True)
        ).all()
        for employee_id, company_id in employee_refs:
            try:
                db.info["company_id"] = company_id
                employee = db.query(models.Employee).filter(
                    models.Employee.id == employee_id,
                    models.Employee.is_active.is_(True),
                ).with_for_update().first()
                if employee is None:
                    db.rollback()
                    continue
                settings = db.query(models.AttendanceSettings).first()
                if settings is None:
                    settings = models.AttendanceSettings()
                get_or_reconcile_session(db, employee, settings, now)
                db.commit()
            except Exception:
                db.rollback()
                logger.exception("Could not reconcile attendance session for employee %s", employee_id)
        db.info.pop("company_id", None)


async def _stale_session_monitor():
    """Run the stale-session timer without blocking the FastAPI event loop."""
    interval = max(30, int(os.getenv("ATTENDEASE_SESSION_MONITOR_INTERVAL_SECONDS", "60")))
    while True:
        try:
            await asyncio.to_thread(_reconcile_stale_sessions_once)
        except Exception:
            logger.exception("Phase 16 stale-session monitor failed")
        await asyncio.sleep(interval)


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Development convenience. Production should use Alembic migrations.
    Base.metadata.create_all(bind=engine)
    # Additive tenant migration: legacy data is assigned to a single legacy company.
    with engine.begin() as connection:
        tables = inspect(engine).get_table_names()
        if "notification_events" in tables:
            notification_columns = {c["name"] for c in inspect(engine).get_columns("notification_events")}
            if "read_at" not in notification_columns:
                connection.execute(text("ALTER TABLE notification_events ADD COLUMN read_at TIMESTAMP NULL"))
        if "companies" in tables and connection.execute(text("SELECT COUNT(*) FROM companies")).scalar() == 0:
            legacy_rows = 0
            for legacy_table in ("admin_users", "employees", "departments", "punch_events", "attendance_settings"):
                if legacy_table in tables:
                    legacy_rows += int(connection.execute(text(f"SELECT COUNT(*) FROM {legacy_table}")).scalar() or 0)
            if legacy_rows:
                connection.execute(text("INSERT INTO companies (id, name, created_at) VALUES (1, 'Default Company', CURRENT_TIMESTAMP)"))
        tenant_tables = ["departments", "employees", "shift_rules", "face_templates", "face_enrollment_images", "punch_events", "daily_attendance", "admin_users", "audit_logs", "face_recognition_grants", "attendance_calendar_days", "attendance_settings"]
        for table in tenant_tables:
            if table in tables:
                cols = {c["name"] for c in inspect(engine).get_columns(table)}
                if "company_id" not in cols:
                    connection.execute(text(f"ALTER TABLE {table} ADD COLUMN company_id INTEGER NOT NULL DEFAULT 1"))
        if "companies" in tables:
            company_columns = {c["name"] for c in inspect(engine).get_columns("companies")}
            additions = {"email":"VARCHAR(254) NULL","contact_number":"VARCHAR(30) NULL","address":"TEXT NULL","gstin":"VARCHAR(15) NULL","is_active":"BOOLEAN NOT NULL DEFAULT TRUE","plan_id":"INTEGER", "max_employees":"INTEGER NOT NULL DEFAULT 25", "max_admins":"INTEGER NOT NULL DEFAULT 1", "storage_limit_mb":"INTEGER NOT NULL DEFAULT 250", "subscription_starts_at":"TIMESTAMP NULL", "subscription_expires_at":"TIMESTAMP NULL", "suspension_reason":"TEXT NULL", "suspended_at":"TIMESTAMP NULL", "suspension_expires_at":"TIMESTAMP NULL", "suspended_by":"VARCHAR(80) NULL"}
            for column, definition in additions.items():
                if column not in company_columns:
                    connection.execute(text(f"ALTER TABLE companies ADD COLUMN {column} {definition}"))
            connection.execute(text("CREATE UNIQUE INDEX IF NOT EXISTS ix_companies_email ON companies (email)"))
        if "company_suspension_history" in tables:
            history_columns = {c["name"] for c in inspect(engine).get_columns("company_suspension_history")}
            history_additions = {
                "company_name_snapshot": "VARCHAR(160) NULL",
                "previous_status": "VARCHAR(30) NULL",
                "new_status": "VARCHAR(30) NULL",
                "actor_role": "VARCHAR(30) NOT NULL DEFAULT 'developer'",
                "suspension_expires_at": "TIMESTAMP NULL",
                "is_automatic": "BOOLEAN NOT NULL DEFAULT FALSE",
            }
            for column, definition in history_additions.items():
                if column not in history_columns:
                    connection.execute(text(f"ALTER TABLE company_suspension_history ADD COLUMN {column} {definition}"))
        if "admin_users" in tables:
            user_columns = {c["name"] for c in inspect(engine).get_columns("admin_users")}
            user_additions = {
                "locked_at": "TIMESTAMP NULL",
                "locked_until": "TIMESTAMP NULL",
                "lock_reason": "TEXT NULL",
                "deactivated_at": "TIMESTAMP NULL",
                "force_password_reset": "BOOLEAN NOT NULL DEFAULT FALSE",
                "password_reset_requested_at": "TIMESTAMP NULL",
                "token_version": "INTEGER NOT NULL DEFAULT 0",
                "failed_login_attempts": "INTEGER NOT NULL DEFAULT 0",
                "last_login_at": "TIMESTAMP NULL",
                "last_activity_at": "TIMESTAMP NULL",
                "login_tracking_started_at": "TIMESTAMP NULL",
            }
            for column, definition in user_additions.items():
                if column not in user_columns:
                    connection.execute(text(f"ALTER TABLE admin_users ADD COLUMN {column} {definition}"))
        if "attendance_settings" in tables:
            cols = {c["name"] for c in inspect(engine).get_columns("attendance_settings")}
            attendance_additions = {
                "attendance_day_start": "TIME NOT NULL DEFAULT '00:00:00'",
                "max_open_session_hours": "INTEGER NOT NULL DEFAULT 20",
                "punch_cooldown_minutes": "INTEGER NOT NULL DEFAULT 2",
                "face_stability_seconds": "INTEGER NOT NULL DEFAULT 2",
                "recognition_consistent_frames": "INTEGER NOT NULL DEFAULT 3",
                "face_rearm_seconds": "INTEGER NOT NULL DEFAULT 3",
                "manual_scan_button_enabled": "BOOLEAN NOT NULL DEFAULT TRUE",
            }
            for column, definition in attendance_additions.items():
                if column not in cols:
                    connection.execute(text(f"ALTER TABLE attendance_settings ADD COLUMN {column} {definition}"))
        if "punch_events" in tables:
            cols = {c["name"] for c in inspect(engine).get_columns("punch_events")}
            punch_additions = {
                "is_voided": "BOOLEAN NOT NULL DEFAULT FALSE",
                "voided_at": "TIMESTAMP NULL",
                "voided_by": "VARCHAR(80) NULL",
                "void_reason": "TEXT NULL",
            }
            for column, definition in punch_additions.items():
                if column not in cols:
                    connection.execute(text(f"ALTER TABLE punch_events ADD COLUMN {column} {definition}"))
        if "admin_users" in tables:
            legacy_name = connection.execute(text("SELECT company_name FROM admin_users WHERE company_name <> '' ORDER BY id LIMIT 1")).scalar()
            if legacy_name:
                connection.execute(text("UPDATE companies SET name = :name WHERE id = 1"), {"name": legacy_name})
    # Lightweight compatibility migration for existing Phase 5 databases.
    audit_columns = {column["name"] for column in inspect(engine).get_columns("audit_logs")}
    if "details" not in audit_columns:
        with engine.begin() as connection:
            connection.execute(text("ALTER TABLE audit_logs ADD COLUMN details TEXT"))
    user_columns = {column["name"] for column in inspect(engine).get_columns("admin_users")}
    if "company_name" not in user_columns:
        with engine.begin() as connection:
            connection.execute(text("ALTER TABLE admin_users ADD COLUMN company_name VARCHAR(160) NOT NULL DEFAULT ''"))
    # Phase 22: idempotently establish the department-history baseline.
    # This records current known state; legacy transfers before tracking cannot be reconstructed.
    with SessionLocal() as db:
        existing_ids = {
            row[0] for row in db.query(
                models.EmployeeDepartmentAssignment.employee_id
            ).distinct().all()
        }
        legacy_employees = db.query(models.Employee).order_by(models.Employee.id).all()
        for employee in legacy_employees:
            if employee.id in existing_ids:
                continue
            db.add(models.EmployeeDepartmentAssignment(
                company_id=employee.company_id,
                employee_id=employee.id,
                department_id=employee.department_id,
                effective_from=employee.created_at.date() if employee.created_at else date.today(),
                effective_to=None,
                created_by="phase22_backfill",
                reason=(
                    "Baseline from current department at Phase 22 launch. "
                    "Department changes before historical tracking are unavailable."
                ),
            ))
        db.commit()
    ENROLLMENT_DIR.mkdir(parents=True, exist_ok=True)
    with SessionLocal() as db:
        if db.query(models.AttendanceSettings).count() == 0:
            db.add(models.AttendanceSettings())
            db.commit()
        ensure_pricing_plans(db, models.SubscriptionPlan)
        db.commit()
        if db.query(models.ShiftRule).count() == 0:
            db.add_all([
                models.ShiftRule(name="Standard shift", required_hours=8,
                                 applies_from=time(0, 0), is_default=True),
                models.ShiftRule(name="Evening shift", required_hours=7,
                                 applies_from=time(19, 0), is_default=False),
            ])
            db.commit()
    # Bootstrap the single Developer account from existing Render environment credentials.
    # This runs before requests so legacy browser sessions are cleanly required to sign in again.
    bootstrap_db = SessionLocal()
    try:
        developer_account = bootstrap_db.query(models.DeveloperAccount).filter(models.DeveloperAccount.id == 1).first()
        bootstrap_username = os.getenv("ATTENDEASE_DEVELOPER_USERNAME", "Midun")
        bootstrap_password = os.getenv("ATTENDEASE_DEVELOPER_PASSWORD", "")
        if developer_account is None and bootstrap_password:
            bootstrap_db.add(models.DeveloperAccount(
                id=1, username=bootstrap_username,
                password_hash=hash_password(bootstrap_password, min_length=1),
                token_version=0,
                session_ttl_hours=max(1, min(24, int(os.getenv("ATTENDEASE_TOKEN_TTL_HOURS", "8")))),
            ))
            bootstrap_db.commit()
    finally:
        bootstrap_db.close()
    # Tables for platform-wide account sessions, access history and user activity
    # are created additively by Base.metadata.create_all above. These indexes are
    # also declared in the SQLAlchemy models and are safe to recreate on startup.
    stale_monitor_task = asyncio.create_task(_stale_session_monitor())
    try:
        yield
    finally:
        stale_monitor_task.cancel()
        try:
            await stale_monitor_task
        except asyncio.CancelledError:
            pass

app = FastAPI(
    title="Employee Attendance API",
    description="Phase 16: pending-punch approval, session reconciliation and payroll-safe attendance reports.",
    version=APP_VERSION,
    lifespan=lifespan,
)


@app.exception_handler(Exception)
async def record_unhandled_system_error(request: Request, exc: Exception):
    error_id = uuid.uuid4().hex
    logger.exception("Unhandled AtendEase API error %s on %s %s", error_id, request.method, request.url.path)
    db = SessionLocal()
    try:
        db.add(models.DeveloperAuditLog(
            actor_username="System",
            action="system.error",
            entity_type="system_error",
            entity_id=error_id,
            details=_json.dumps({"method": request.method, "path": request.url.path, "error_type": type(exc).__name__}, ensure_ascii=False),
        ))
        db.commit()
    except Exception:
        db.rollback()
        logger.exception("Could not persist system error event %s", error_id)
    finally:
        db.close()
    return JSONResponse(status_code=500, content={"detail": "An unexpected server error occurred.", "error_id": error_id})



# ---------------- CORS CONFIGURATION ----------------

# Keep deployment-configured origins while always allowing the official AtendEase
# production domains. This prevents a stale Render CORS_ORIGINS value from
# blocking the current custom domain.
configured_origins = os.getenv(
    "CORS_ORIGINS",
    "https://atend-ease.vercel.app,http://localhost:5173,http://127.0.0.1:5173"
).split(",")

allowed_origins = configured_origins + [
    "https://atendease.com",
    "https://www.atendease.com",
    "https://app.atendease.com",
]

app.add_middleware(
    CORSMiddleware,
    allow_origins=[origin.strip().rstrip("/") for origin in allowed_origins if origin.strip()],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-Content-SHA256"],
)


@app.get("/")
def root():
    return {"message": "Employee Attendance API is running", "docs": "/docs", "version": APP_VERSION}

@app.get("/api/pricing/quote")
def public_pricing_quote(employee_count: int = 1):
    """Return a customer-safe quote without exposing internal custom pricing rules."""
    try:
        return get_pricing_quote(employee_count)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.get("/api/health", response_model=HealthResponse)
def health(db: Session = Depends(get_db)):
    try:
        db.execute(text("SELECT 1"))
    except Exception as exc:
        raise HTTPException(status_code=503, detail="Database unavailable") from exc
    return HealthResponse(status="ok", database="connected", app_version=APP_VERSION)

@app.get("/api/departments", response_model=list[DepartmentRead])
def list_departments(
    include_inactive: bool = False,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    query = db.query(models.Department).filter(
        models.Department.company_id == admin.company_id
    )
    if not include_inactive:
        query = query.filter(models.Department.is_active.is_(True))
    return query.order_by(models.Department.name, models.Department.id).all()


@app.post("/api/departments", response_model=DepartmentRead, status_code=201)
def create_department(
    payload: DepartmentCreate,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="Department name is required")
    existing = db.query(models.Department).filter(
        models.Department.company_id == admin.company_id,
        models.Department.name.ilike(name),
    ).first()
    if existing:
        raise HTTPException(status_code=409, detail="Department already exists")
    department = models.Department(name=name, company_id=admin.company_id)
    db.add(department)
    try:
        db.flush()
        _audit(
            db, admin.username, "department.created", "department",
            str(department.id), "Department created", {"name": name},
        )
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="Department already exists") from exc
    db.refresh(department)
    return department


def _department_or_404(db: Session, department_id: int, company_id: int):
    department = db.query(models.Department).filter(
        models.Department.id == department_id,
        models.Department.company_id == company_id,
    ).with_for_update().first()
    if department is None:
        raise HTTPException(status_code=404, detail="Department not found")
    return department


def _active_department_or_404(db: Session, department_id: int | None, company_id: int):
    if department_id is None:
        return None
    department = db.query(models.Department).filter(
        models.Department.id == department_id,
        models.Department.company_id == company_id,
        models.Department.is_active.is_(True),
    ).first()
    if department is None:
        raise HTTPException(status_code=404, detail="Active destination department not found")
    return department


@app.get("/api/departments/{department_id}")
def department_details(
    department_id: int,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    department = _department_or_404(db, department_id, admin.company_id)
    employees = db.query(models.Employee).filter(
        models.Employee.company_id == admin.company_id,
        models.Employee.department_id == department.id,
    ).order_by(models.Employee.employee_code).all()
    employee_rows = [employee_to_read(employee, db).model_dump() for employee in employees]
    active_rows = [row for row in employee_rows if row["is_active"]]
    completed = sum(1 for row in employee_rows if row["face_enrollment_status"] == "complete")
    needs_attention = sum(
        1 for row in employee_rows
        if row["face_enrollment_status"] in {"needs_attention", "not_enrolled"}
    )
    return {
        "id": department.id,
        "name": department.name,
        "is_active": department.is_active,
        "created_at": department.created_at.isoformat() if hasattr(department, "created_at") and department.created_at else None,
        "total_employees": len(employee_rows),
        "active_employees": len(active_rows),
        "inactive_employees": len(employee_rows) - len(active_rows),
        "face_enrolled_employees": completed,
        "employees_requiring_face_enrollment": needs_attention,
        "employees": employee_rows,
    }


@app.patch("/api/departments/{department_id}", response_model=DepartmentRead)
def rename_department(
    department_id: int,
    payload: DepartmentUpdate,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    department = _department_or_404(db, department_id, admin.company_id)
    name = payload.name.strip()
    if not name:
        raise HTTPException(status_code=422, detail="Department name is required")
    duplicate = db.query(models.Department).filter(
        models.Department.company_id == admin.company_id,
        models.Department.id != department.id,
        models.Department.name.ilike(name),
    ).first()
    if duplicate:
        raise HTTPException(status_code=409, detail="Department already exists")
    old_name = department.name
    department.name = name
    _audit(
        db, admin.username, "department.renamed", "department",
        str(department.id), "Department renamed",
        {"previous_name": old_name, "new_name": name},
    )
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="Department already exists") from exc
    db.refresh(department)
    return department


@app.post("/api/departments/{department_id}/deactivate")
def deactivate_department(
    department_id: int,
    payload: DepartmentDeactivate,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    department = _department_or_404(db, department_id, admin.company_id)
    if not department.is_active:
        raise HTTPException(status_code=409, detail="Department is already inactive")
    employees = db.query(models.Employee).filter(
        models.Employee.company_id == admin.company_id,
        models.Employee.department_id == department.id,
    ).with_for_update().order_by(models.Employee.id).all()
    destination = None
    if payload.action == "move":
        if payload.destination_department_id is None:
            raise HTTPException(status_code=422, detail="Choose an active destination department")
        if payload.destination_department_id == department.id:
            raise HTTPException(status_code=422, detail="Destination must be a different department")
        destination = _active_department_or_404(
            db, payload.destination_department_id, admin.company_id
        )
    elif payload.destination_department_id is not None:
        raise HTTPException(status_code=422, detail="Destination is only valid for a move action")

    active_count = sum(1 for employee in employees if employee.is_active)
    inactive_count = len(employees) - active_count
    try:
        for employee in employees:
            change_employee_department(
                db, employee, destination.id if destination else None,
                actor=admin.username, reason=payload.reason,
            )
            _audit(
                db, admin.username,
                "employee.department_reassigned" if destination else "employee.department_unassigned",
                "employee", str(employee.id), payload.reason,
                {
                    "previous_department_id": department.id,
                    "new_department_id": destination.id if destination else None,
                    "effective_date": india_business_date().isoformat(),
                    "source": "department_deactivation",
                },
            )
        department.is_active = False
        _audit(
            db, admin.username, "department.deactivated", "department",
            str(department.id), payload.reason,
            {
                "action": payload.action,
                "destination_department_id": destination.id if destination else None,
                "affected_employee_count": len(employees),
                "active_employee_count": active_count,
                "inactive_employee_count": inactive_count,
            },
        )
        db.commit()
    except Exception as exc:
        db.rollback()
        if isinstance(exc, HTTPException):
            raise
        if isinstance(exc, ValueError):
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        raise
    return {
        "id": department.id, "is_active": department.is_active,
        "affected_employee_count": len(employees),
        "active_employee_count": active_count,
        "inactive_employee_count": inactive_count,
        "destination_department_id": destination.id if destination else None,
    }


@app.post("/api/departments/{department_id}/reactivate", response_model=DepartmentRead)
def reactivate_department(
    department_id: int,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    department = _department_or_404(db, department_id, admin.company_id)
    if department.is_active:
        raise HTTPException(status_code=409, detail="Department is already active")
    department.is_active = True
    _audit(
        db, admin.username, "department.reactivated", "department",
        str(department.id), "Department reactivated", {"name": department.name},
    )
    db.commit()
    db.refresh(department)
    return department


@app.post("/api/departments/{department_id}/assign-employees")
def assign_department_employees(
    department_id: int,
    payload: EmployeeDepartmentAssignmentRequest,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    department = (
        None if department_id == 0
        else _active_department_or_404(db, department_id, admin.company_id)
    )
    return _assign_department_employees(payload, department, db, admin)


def _assign_department_employees(
    payload: EmployeeDepartmentAssignmentRequest,
    destination,
    db: Session,
    admin,
):
    if len(set(payload.employee_ids)) != len(payload.employee_ids):
        raise HTTPException(status_code=422, detail="Duplicate employee IDs are not allowed")
    if any(employee_id <= 0 for employee_id in payload.employee_ids):
        raise HTTPException(status_code=422, detail="Employee IDs must be positive integers")
    employees = db.query(models.Employee).filter(
        models.Employee.company_id == admin.company_id,
        models.Employee.id.in_(payload.employee_ids),
    ).with_for_update().order_by(models.Employee.id).all()
    if len(employees) != len(payload.employee_ids):
        raise HTTPException(status_code=404, detail="One or more employees were not found in this company")
    destination_id = destination.id if destination is not None else None
    changed = []
    unchanged = []
    active_count = sum(1 for employee in employees if employee.is_active)
    inactive_count = len(employees) - active_count
    try:
        for employee in employees:
            previous_department_id = employee.department_id
            if previous_department_id == destination_id:
                unchanged.append(employee.id)
                continue
            change_employee_department(
                db, employee, destination_id,
                actor=admin.username, reason=payload.reason,
            )
            changed.append(employee.id)
            _audit(
                db, admin.username,
                "employee.department_reassigned" if destination_id else "employee.department_unassigned",
                "employee", str(employee.id), payload.reason,
                {
                    "previous_department_id": previous_department_id,
                    "new_department_id": destination_id,
                    "effective_date": india_business_date().isoformat(),
                    "source": "bulk_department_assignment",
                },
            )
        _audit(
            db, admin.username, "employee.bulk_department_assignment",
            "department", str(destination_id) if destination_id else None,
            payload.reason,
            {
                "employee_ids": changed,
                "unchanged_employee_ids": unchanged,
                "new_department_id": destination_id,
                "active_employee_count": active_count,
                "inactive_employee_count": inactive_count,
                "effective_date": india_business_date().isoformat(),
            },
        )
        db.commit()
    except Exception as exc:
        db.rollback()
        if isinstance(exc, HTTPException):
            raise
        if isinstance(exc, ValueError):
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        raise
    return {
        "changed_employee_ids": changed,
        "unchanged_employee_ids": unchanged,
        "changed_count": len(changed),
        "selected_count": len(employees),
        "active_employee_count": active_count,
        "inactive_employee_count": inactive_count,
        "destination_department_id": destination_id,
    }


@app.get("/api/employees/{employee_id}/department-history")
def employee_department_history(
    employee_id: int,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    employee = db.query(models.Employee).filter(
        models.Employee.id == employee_id,
        models.Employee.company_id == admin.company_id,
    ).first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Employee not found")
    assignments = db.query(models.EmployeeDepartmentAssignment).filter(
        models.EmployeeDepartmentAssignment.employee_id == employee.id,
        models.EmployeeDepartmentAssignment.company_id == admin.company_id,
    ).order_by(
        models.EmployeeDepartmentAssignment.effective_from.desc(),
        models.EmployeeDepartmentAssignment.id.desc(),
    ).all()
    department_ids = {row.department_id for row in assignments if row.department_id is not None}
    departments_by_id = {
        row.id: row.name for row in db.query(models.Department).filter(
            models.Department.id.in_(department_ids or {-1}),
            models.Department.company_id == admin.company_id,
        ).all()
    }
    return {
        "employee_id": employee.id,
        "employee_code": employee.employee_code,
        "full_name": employee.full_name,
        "current_department_id": employee.department_id,
        "assignments": [
            {
                "id": row.id,
                "department_id": row.department_id,
                "department_name": departments_by_id.get(row.department_id, "Unassigned"),
                "effective_from": row.effective_from.isoformat(),
                "effective_to": row.effective_to.isoformat() if row.effective_to else None,
                "created_at": row.created_at.isoformat() if row.created_at else None,
                "created_by": row.created_by,
                "reason": row.reason,
            }
            for row in assignments
        ],
    }

def employee_to_read(employee: models.Employee, db: Session) -> EmployeeRead:
    image_count = len(employee.enrollment_images)
    has_template = db.query(models.FaceTemplate.id).filter(
        models.FaceTemplate.employee_id == employee.id
    ).first() is not None
    enrollment_status = (
        "complete" if has_template
        else "needs_attention" if image_count > 0
        else "not_enrolled"
    )
    return EmployeeRead(
        id=employee.id,
        employee_code=employee.employee_code,
        full_name=employee.full_name,
        department_id=employee.department_id,
        department_name=employee.department.name if employee.department else None,
        is_active=employee.is_active,
        created_at=employee.created_at,
        enrollment_image_count=image_count,
        face_enrollment_status=enrollment_status,
        recognition_ready=has_template,
    )


@app.get("/api/employees/stats")
def employee_statistics(db: Session = Depends(get_db), admin=Depends(require_admin)):
    employees = db.query(models.Employee).filter(models.Employee.company_id == admin.company_id).all()
    employee_ids = [employee.id for employee in employees]
    template_ids = {
        row[0] for row in db.query(models.FaceTemplate.employee_id).filter(
            models.FaceTemplate.employee_id.in_(employee_ids or [-1])
        ).distinct().all()
    }
    active = [employee for employee in employees if employee.is_active]
    inactive = len(employees) - len(active)
    completed = sum(1 for employee in active if employee.id in template_ids)
    active_missing = sum(1 for employee in active if employee.id not in template_ids)
    return {
        "total_employees": len(employees),
        "active_employees": len(active),
        "inactive_employees": inactive,
        "face_enrolled_employees": completed,
        "employees_requiring_face_enrollment": active_missing,
    }


@app.get("/api/employees", response_model=list[EmployeeRead])
def list_employees(
    include_inactive: bool = False,
    search: str | None = None,
    department_id: int | None = None,
    employment_status: str = "all",
    face_enrollment_status: str = "all",
    db: Session = Depends(get_db), admin=Depends(require_admin)
):
    if employment_status not in {"all", "active", "inactive"}:
        raise HTTPException(status_code=422, detail="Invalid employment status filter")
    if face_enrollment_status not in {"all", "complete", "needs_attention", "not_enrolled"}:
        raise HTTPException(status_code=422, detail="Invalid face enrollment filter")

    query = db.query(models.Employee).filter(models.Employee.company_id == admin.company_id)
    if employment_status == "active":
        query = query.filter(models.Employee.is_active.is_(True))
    elif employment_status == "inactive":
        query = query.filter(models.Employee.is_active.is_(False))
    elif not include_inactive:
        query = query.filter(models.Employee.is_active.is_(True))
    if department_id is not None:
        query = query.filter(models.Employee.department_id == department_id)
    if search and search.strip():
        pattern = "%" + search.strip() + "%"
        query = query.filter(
            models.Employee.employee_code.ilike(pattern)
            | models.Employee.full_name.ilike(pattern)
        )

    has_template = db.query(models.FaceTemplate.id).filter(
        models.FaceTemplate.employee_id == models.Employee.id
    ).exists()
    has_images = db.query(models.FaceEnrollmentImage.id).filter(
        models.FaceEnrollmentImage.employee_id == models.Employee.id
    ).exists()
    if face_enrollment_status == "complete":
        query = query.filter(has_template)
    elif face_enrollment_status == "needs_attention":
        query = query.filter(has_images, ~has_template)
    elif face_enrollment_status == "not_enrolled":
        query = query.filter(~has_images, ~has_template)

    employees = query.order_by(models.Employee.employee_code).all()
    return [employee_to_read(employee, db) for employee in employees]

@app.get("/api/admin/notifications/config")
def get_notification_config(user=Depends(require_admin), db: Session = Depends(get_db)):
    subscriptions = db.query(models.NotificationSubscription).filter(
        models.NotificationSubscription.company_id == user.company_id,
        models.NotificationSubscription.user_id == user.id,
        models.NotificationSubscription.enabled.is_(True),
    ).count()
    return {
        "available": bool(os.getenv("ATTENDEASE_VAPID_PUBLIC_KEY")),
        "public_key": os.getenv("ATTENDEASE_VAPID_PUBLIC_KEY", ""),
        "enabled": subscriptions > 0,
        "active_devices": subscriptions,
    }


@app.get("/api/admin/notifications/history")
def get_notification_history(user=Depends(require_admin), db: Session = Depends(get_db)):
    """Return the newest 50 notifications for the signed-in administrator."""
    deleted = _prune_notification_history(db, user.company_id, user.id)
    if deleted:
        db.commit()
    notifications = db.query(models.NotificationEvent).filter(
        models.NotificationEvent.company_id == user.company_id,
        models.NotificationEvent.recipient_user_id == user.id,
    ).order_by(
        models.NotificationEvent.created_at.desc(),
        models.NotificationEvent.id.desc(),
    ).limit(NOTIFICATION_HISTORY_LIMIT).all()
    unread_count = sum(1 for item in notifications if item.read_at is None)
    return {
        "notifications": [{
            "id": item.id,
            "event_type": item.event_type,
            "title": item.title,
            "body": item.body,
            "created_at": _notification_timestamp_utc(item.created_at),
            "read_at": _notification_timestamp_utc(item.read_at),
        } for item in notifications],
        "total": len(notifications),
        "unread_count": unread_count,
    }


@app.post("/api/admin/notifications/{notification_id}/read")
def mark_notification_read(notification_id: int, user=Depends(require_admin), db: Session = Depends(get_db)):
    """Mark one notification as read without deleting its history."""
    notification = db.query(models.NotificationEvent).filter(
        models.NotificationEvent.id == notification_id,
        models.NotificationEvent.company_id == user.company_id,
        models.NotificationEvent.recipient_user_id == user.id,
    ).first()
    if notification is None:
        raise HTTPException(status_code=404, detail="Notification not found.")
    if notification.read_at is None:
        notification.read_at = datetime.utcnow()
        db.commit()
        db.refresh(notification)
    return {"id": notification.id, "read_at": _notification_timestamp_utc(notification.read_at)}


@app.post("/api/admin/notifications/read-all")
def mark_all_notifications_read(user=Depends(require_admin), db: Session = Depends(get_db)):
    """Mark all unread notifications for the signed-in administrator as read."""
    read_at = datetime.utcnow()
    updated = db.query(models.NotificationEvent).filter(
        models.NotificationEvent.company_id == user.company_id,
        models.NotificationEvent.recipient_user_id == user.id,
        models.NotificationEvent.read_at.is_(None),
    ).update({models.NotificationEvent.read_at: read_at}, synchronize_session=False)
    db.commit()
    return {"updated": updated, "read_at": _notification_timestamp_utc(read_at)}


@app.post("/api/admin/notifications/subscriptions")
def save_notification_subscription(
    payload: PushSubscriptionPayload,
    user=Depends(require_admin),
    db: Session = Depends(get_db),
):
    if not os.getenv("ATTENDEASE_VAPID_PUBLIC_KEY") or not os.getenv("ATTENDEASE_VAPID_PRIVATE_KEY"):
        raise HTTPException(status_code=503, detail="Browser push notifications are not configured on the server.")
    p256dh = payload.keys.get("p256dh", "").strip()
    auth_key = payload.keys.get("auth", "").strip()
    if not p256dh or not auth_key:
        raise HTTPException(status_code=422, detail="Push subscription keys are incomplete.")
    subscription = db.query(models.NotificationSubscription).filter(
        models.NotificationSubscription.endpoint == payload.endpoint
    ).first()
    if subscription is None:
        subscription = models.NotificationSubscription(
            company_id=user.company_id,
            user_id=user.id,
            endpoint=payload.endpoint,
            p256dh=p256dh,
            auth=auth_key,
            enabled=True,
        )
        db.add(subscription)
    else:
        subscription.company_id = user.company_id
        subscription.user_id = user.id
        subscription.p256dh = p256dh
        subscription.auth = auth_key
        subscription.enabled = True
    db.commit()
    return {"enabled": True, "message": "Push notifications enabled for this account and device."}


@app.delete("/api/admin/notifications/subscriptions")
def disable_notification_subscription(
    payload: PushSubscriptionPayload,
    user=Depends(require_admin),
    db: Session = Depends(get_db),
):
    db.query(models.NotificationSubscription).filter(
        models.NotificationSubscription.company_id == user.company_id,
        models.NotificationSubscription.user_id == user.id,
        models.NotificationSubscription.endpoint == payload.endpoint,
    ).delete(synchronize_session=False)
    db.commit()
    return {"enabled": False, "message": "Push notifications disabled for this device."}


def _lock_company_and_get_employee_capacity(db: Session, company_id: int):
    """Serialize employee-capacity changes and count only active employees."""
    company = db.query(models.Company).filter(
        models.Company.id == company_id
    ).with_for_update().first()
    if company is None or not company.is_active:
        raise HTTPException(status_code=403, detail="Company workspace is unavailable.")
    active_count = db.query(func.count(models.Employee.id)).filter(
        models.Employee.company_id == company_id,
        models.Employee.is_active.is_(True),
    ).scalar() or 0
    return company, int(active_count)


def _ensure_employee_capacity(company, active_count: int, requested: int = 1):
    try:
        return validate_employee_capacity(int(company.max_employees), active_count, requested)
    except ValueError as exc:
        raise HTTPException(
            status_code=403,
            detail=(
                f"Your {company.max_employees}-employee subscription limit has been reached. "
                f"You currently have {active_count} active employees. Deactivate an employee "
                "or contact AttendEase support to upgrade your plan."
            ),
        ) from exc


@app.post("/api/employees", response_model=EmployeeRead, status_code=201)
def create_employee(payload: EmployeeCreate, db: Session = Depends(get_db), admin=Depends(require_admin), background_tasks: BackgroundTasks = None):
    company_id = int(admin.company_id)
    code = payload.employee_code.strip().upper()
    name = payload.full_name.strip()
    if not code or not name:
        raise HTTPException(status_code=422, detail="Employee ID and name are required")

    company, active_employee_count = _lock_company_and_get_employee_capacity(db, company_id)
    _ensure_employee_capacity(company, active_employee_count)

    duplicate = db.query(models.Employee.id).filter(
        models.Employee.company_id == company_id,
        models.Employee.employee_code == code,
    ).first()
    if duplicate:
        raise HTTPException(status_code=409, detail="Employee ID already exists in this company.")

    if payload.department_id is not None:
        department = db.query(models.Department).filter(
            models.Department.id == payload.department_id,
            models.Department.company_id == company_id,
            models.Department.is_active.is_(True),
        ).first()
        if department is None:
            raise HTTPException(status_code=404, detail="Department not found")

    employee = models.Employee(
        employee_code=code,
        full_name=name,
        department_id=payload.department_id,
        company_id=company_id,
    )
    try:
        db.add(employee)
        db.flush()
        ensure_initial_assignment(
            db, employee, actor=admin.username,
            reason="Initial department assignment on employee creation",
            effective_from=india_business_date(),
        )
        _audit(db, admin.username, "employee.created", "employee", str(employee.id),
               "Employee record created", {"employee_code": code, "full_name": name,
               "department_id": payload.department_id})
        db.commit()
        if background_tasks is not None:
            background_tasks.add_task(
                _deliver_company_notification, company_id, "employee_created",
            "Employee successfully added", f"{name} ({code}) was added to your employee list."
        )
    except IntegrityError as exc:
        db.rollback()
        duplicate_after_conflict = db.query(models.Employee.id).filter(
            models.Employee.company_id == company_id,
            models.Employee.employee_code == code,
        ).first()
        if duplicate_after_conflict:
            raise HTTPException(
                status_code=409,
                detail="Employee ID already exists in this company.",
            ) from exc
        raise HTTPException(
            status_code=409,
            detail="Employee could not be created because a related record conflicts. Please refresh and try again.",
        ) from exc
    except Exception:
        db.rollback()
        raise

    db.refresh(employee)
    return employee_to_read(employee, db)

def _employee_import_rows(content: bytes, filename: str) -> list[tuple[int, dict]]:
    suffix = Path(filename or "").suffix.lower()
    if suffix not in {".csv", ".xlsx"}:
        raise HTTPException(status_code=415, detail="Upload a .csv or .xlsx employee file")
    try:
        if suffix == ".csv":
            decoded = content.decode("utf-8-sig")
            raw_rows = list(csv.reader(io.StringIO(decoded)))
        else:
            from openpyxl import load_workbook
            workbook = load_workbook(io.BytesIO(content), read_only=True, data_only=True)
            worksheet = workbook.active
            raw_rows = [list(row) for row in worksheet.iter_rows(values_only=True)]
            workbook.close()
    except Exception as exc:
        raise HTTPException(status_code=422, detail="Could not read the uploaded employee file") from exc

    if not raw_rows:
        raise HTTPException(status_code=422, detail="The uploaded file is empty")
    headers = [re.sub(r"[^a-z0-9]+", "_", str(value or "").strip().lower()).strip("_") for value in raw_rows[0]]
    header_aliases = {
        "employee_code": {"employee_id", "employee_code", "employeeid", "code", "id"},
        "full_name": {"employee_name", "full_name", "name", "employee"},
        "department": {"department", "department_name"},
    }
    positions = {}
    for field, aliases in header_aliases.items():
        positions[field] = next((index for index, header in enumerate(headers) if header in aliases), None)
    if positions["employee_code"] is None or positions["full_name"] is None:
        raise HTTPException(
            status_code=422,
            detail="Required columns are Employee ID and Employee Name. Department is optional.",
        )

    parsed = []
    for row_number, raw in enumerate(raw_rows[1:], start=2):
        values = list(raw) + [None] * max(0, len(headers) - len(raw))
        item = {
            "employee_code": str(values[positions["employee_code"]] or "").strip().upper(),
            "full_name": str(values[positions["full_name"]] or "").strip(),
            "department_name": str(values[positions["department"]] or "").strip()
            if positions["department"] is not None else "",
        }
        if not any(item.values()):
            continue
        parsed.append((row_number, item))
    return parsed


def _preview_employee_import(content: bytes, filename: str, db: Session, company_id: int) -> dict:
    parsed = _employee_import_rows(content, filename)
    existing_codes = {
        str(code).strip().upper()
        for (code,) in db.query(models.Employee.employee_code).filter(
            models.Employee.company_id == company_id
        ).all()
    }
    existing_names = {
        str(name).strip().casefold()
        for (name,) in db.query(models.Employee.full_name).filter(
            models.Employee.company_id == company_id
        ).all()
    }
    departments = {
        department.name.strip().casefold(): department.id
        for department in db.query(models.Department).filter(
            models.Department.company_id == company_id,
            models.Department.is_active.is_(True)
        ).all()
    }
    seen_codes = set()
    seen_names = set()
    results = []

    for row_number, item in parsed:
        code = item["employee_code"]
        name = item["full_name"]
        department_name = item["department_name"]
        errors = []
        warnings = []
        if not code:
            errors.append("Employee ID is required")
        elif not re.fullmatch(r"[A-Z0-9_-]{1,40}", code):
            errors.append("Employee ID must contain only letters, numbers, hyphens or underscores (max 40)")
        elif code in existing_codes or code in seen_codes:
            errors.append("Employee ID already exists or is duplicated in this file")
        if not name:
            errors.append("Employee name is required")
        elif len(name) > 160:
            errors.append("Employee name must be 160 characters or fewer")
        elif name.casefold() in existing_names or name.casefold() in seen_names:
            warnings.append("A person with this name already exists; confirm this is a different employee")
        department_id = None
        if department_name:
            department_id = departments.get(department_name.casefold())
            if department_id is None:
                errors.append("Department does not match an active department")
        if code:
            seen_codes.add(code)
        if name:
            seen_names.add(name.casefold())
        results.append({
            "row_number": row_number,
            "employee_code": code,
            "full_name": name,
            "department_name": department_name,
            "department_id": department_id,
            "valid": not errors,
            "errors": errors,
            "warnings": warnings,
        })

    return {
        "total_rows": len(results),
        "valid_rows": sum(1 for row in results if row["valid"]),
        "invalid_rows": sum(1 for row in results if not row["valid"]),
        "warning_rows": sum(1 for row in results if row["warnings"]),
        "rows": results,
    }


@app.get("/api/employees/import-template")
def employee_import_template(admin=Depends(require_admin)):
    sample = "Employee ID,Employee Name,Department\nEMP001,Arun Kumar,Production\n"
    return StreamingResponse(
        iter([sample]),
        media_type="text/csv; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="attendease_employee_template.csv"'},
    )


@app.get("/api/employees/export")
def export_employees(
    format: str = "xlsx",
    include_inactive: bool = True,
    db: Session = Depends(get_db), admin=Depends(require_admin),
):
    if format not in {"csv", "xlsx"}:
        raise HTTPException(status_code=422, detail="Export format must be csv or xlsx")
    query = db.query(models.Employee).filter(models.Employee.company_id == admin.company_id)
    if not include_inactive:
        query = query.filter(models.Employee.is_active.is_(True))
    employees = query.order_by(models.Employee.employee_code).all()
    headers = [
        "Employee ID", "Employee Name", "Department", "Employment Status",
        "Face Enrollment Status", "Date Added",
    ]
    rows = [[
        employee.employee_code,
        employee.full_name,
        employee.department.name if employee.department else "",
        "Active" if employee.is_active else "Inactive",
        employee_to_read(employee, db).face_enrollment_status,
        employee.created_at.isoformat(sep=" ", timespec="seconds") if employee.created_at else "",
    ] for employee in employees]

    if format == "csv":
        output = io.StringIO()
        writer = csv.writer(output)
        writer.writerow(headers)
        writer.writerows(rows)
        return StreamingResponse(
            iter(["\ufeff" + output.getvalue()]),
            media_type="text/csv; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="attendease_employees.csv"'},
        )

    from openpyxl import Workbook
    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = "Employees"
    worksheet.append(headers)
    for row in rows:
        worksheet.append(row)
    worksheet.freeze_panes = "A2"
    worksheet.auto_filter.ref = worksheet.dimensions
    for column, width in {"A":18, "B":28, "C":22, "D":20, "E":24, "F":24}.items():
        worksheet.column_dimensions[column].width = width
    output = io.BytesIO()
    workbook.save(output)
    output.seek(0)
    return StreamingResponse(
        output,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="attendease_employees.xlsx"'},
    )


@app.post("/api/employees/import/preview")
async def preview_employee_import(
    file: UploadFile = File(...),
    db: Session = Depends(get_db), admin=Depends(require_admin),
):
    content = await file.read()
    await file.close()
    if not content or len(content) > 10 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Employee import file must be between 1 byte and 10 MB")
    return _preview_employee_import(content, file.filename or "", db, admin.company_id)


@app.post("/api/employees/import")
async def import_employees(
    file: UploadFile = File(...),
    db: Session = Depends(get_db), admin=Depends(require_admin),
):
    content = await file.read()
    await file.close()
    if not content or len(content) > 10 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Employee import file must be between 1 byte and 10 MB")
    preview = _preview_employee_import(content, file.filename or "", db, admin.company_id)
    accepted = [row for row in preview["rows"] if row["valid"]]
    company, active_employee_count = _lock_company_and_get_employee_capacity(db, int(admin.company_id))
    capacity = max(0, int(company.max_employees) - active_employee_count)
    imported = []
    failed = [
        {"row_number": row["row_number"], "employee_code": row["employee_code"], "status": "failed",
         "message": "; ".join(row["errors"])}
        for row in preview["rows"] if not row["valid"]
    ]
    if len(accepted) > capacity:
        raise HTTPException(
            status_code=403,
            detail=f"Import has {len(accepted)} valid rows but only {capacity} employee slots remain on this plan.",
        )

    for row in accepted:
        employee = models.Employee(
            employee_code=row["employee_code"],
            full_name=row["full_name"],
            department_id=row["department_id"],
            company_id=admin.company_id,
        )
        try:
            with db.begin_nested():
                employee.company_id = admin.company_id
                db.add(employee)
                db.flush()
                ensure_initial_assignment(
                    db, employee, actor=admin.username,
                    reason="Initial department assignment on employee import",
                    effective_from=india_business_date(),
                )
            imported.append({
                "row_number": row["row_number"], "employee_code": row["employee_code"],
                "status": "imported", "message": "Employee imported",
            })
        except IntegrityError:
            existing_code = db.query(models.Employee.id).filter(
                models.Employee.company_id == admin.company_id,
                models.Employee.employee_code == row["employee_code"],
            ).first()
            failed.append({
                "row_number": row["row_number"], "employee_code": row["employee_code"],
                "status": "failed",
                "message": (
                    "Employee ID already exists in this company."
                    if existing_code
                    else "Employee could not be imported because a related record conflicts."
                ),
            })
    if imported:
        _audit(
            db, admin.username, "employee.bulk_imported", "employee", None,
            "Employee directory imported",
            {"imported_count": len(imported), "failed_count": len(failed)},
        )
    db.commit()
    return {
        "imported_count": len(imported),
        "failed_count": len(failed),
        "imported": imported,
        "failed": sorted(failed, key=lambda row: row["row_number"]),
        "warnings": [
            {"row_number": row["row_number"], "employee_code": row["employee_code"], "messages": row["warnings"]}
            for row in preview["rows"] if row["warnings"]
        ],
    }


@app.get("/api/employees/{employee_id}/profile")
def employee_profile(
    employee_id: int,
    history_days: int = 30,
    db: Session = Depends(get_db), admin=Depends(require_admin),
):
    # Query through the tenant-scoped ORM filter instead of Session.get().
    # Session.get() can return an already-cached identity without issuing a
    # SELECT, which would bypass the company's loader criteria after a tenant
    # context switch in a reused session.
    employee = db.query(models.Employee).filter(
        models.Employee.id == employee_id,
        models.Employee.company_id == admin.company_id,
    ).first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Employee not found")
    if history_days < 7 or history_days > 90:
        raise HTTPException(status_code=422, detail="History days must be between 7 and 90")

    today = attendance_work_date(db, now_ist_naive())
    requested_start = today - timedelta(days=history_days - 1)
    employee_created_date = employee.created_at.date() if employee.created_at else requested_start
    start_date = max(requested_start, employee_created_date)
    settings = db.query(models.AttendanceSettings).first()
    day_start = settings.attendance_day_start if settings else time(0, 0)
    event_start = datetime.combine(start_date - timedelta(days=1), day_start)
    event_end = datetime.combine(today + timedelta(days=2), day_start)
    events = db.query(models.PunchEvent).filter(
        models.PunchEvent.employee_id == employee.id,
        models.PunchEvent.is_voided.is_(False),
        models.PunchEvent.source != "testing",
        models.PunchEvent.occurred_at >= event_start,
        models.PunchEvent.occurred_at <= event_end,
    ).order_by(models.PunchEvent.occurred_at.asc(), models.PunchEvent.id.asc()).all()

    history = []
    effective_history_days = max(0, (today - start_date).days + 1)
    for offset in range(effective_history_days):
        work_date = start_date + timedelta(days=offset)
        summary = employee_day_summary(
            db, employee, work_date,
            settings_override=settings,
            events_override=events,
        )
        history.append({
            "work_date": summary["work_date"],
            "status": summary["status"],
            "first_in": summary["first_in"],
            "last_out": summary["last_out"],
            "worked_minutes": summary["total_minutes"],
            "required_minutes": summary["required_minutes"],
            "extra_minutes": summary["extra_minutes"],
            "sessions": len(summary["sessions"]),
            "open_session": summary["open_session"],
            "calendar_day_type": summary["calendar_day_type"],
            "is_scheduled_workday": summary["is_scheduled_workday"],
        })

    scheduled = sum(1 for row in history if row["is_scheduled_workday"])
    present = sum(1 for row in history if row["status"] in {"completed", "short_hours", "in_progress", "worked_on_off_day"})
    absent = sum(1 for row in history if row["status"] == "absent")
    worked_minutes = sum(row["worked_minutes"] for row in history)
    return {
        "employee": employee_to_read(employee, db).model_dump(),
        "attendance_summary": {
            "history_days": len(history),
            "employee_created_date": employee_created_date.isoformat(),
            "scheduled_days": scheduled,
            "days_present": present,
            "absent_days": absent,
            "attendance_rate": round((present / scheduled) * 100, 1) if scheduled else 0,
            "total_worked_minutes": worked_minutes,
        },
        "history": list(reversed(history)),
    }


@app.patch("/api/employees/{employee_id}", response_model=EmployeeRead)
def update_employee(
    employee_id: int,
    payload: EmployeeUpdate,
    db: Session = Depends(get_db), admin=Depends(require_admin),
    background_tasks: BackgroundTasks = None,
):
    company, active_employee_count = _lock_company_and_get_employee_capacity(
        db, int(admin.company_id)
    )
    employee = db.query(models.Employee).filter(
        models.Employee.id == employee_id,
        models.Employee.company_id == admin.company_id,
    ).with_for_update().first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Employee not found")

    changes = payload.model_dump(exclude_unset=True)
    if changes.get("is_active") is True and not employee.is_active:
        _ensure_employee_capacity(company, active_employee_count)
    department_change_reason = changes.pop("department_change_reason", None)
    if "full_name" in changes and changes["full_name"] is not None:
        changes["full_name"] = changes["full_name"].strip()
        if not changes["full_name"]:
            raise HTTPException(status_code=422, detail="Name cannot be empty")

    if "department_id" in changes:
        destination_id = changes["department_id"]
        if destination_id is not None:
            _active_department_or_404(db, destination_id, admin.company_id)
        previous_department_id = employee.department_id
        change_employee_department(
            db, employee, destination_id,
            actor=admin.username,
            reason=department_change_reason or "Department updated from employee profile",
        )
        changes["department_id"] = destination_id
        if previous_department_id != destination_id:
            _audit(
                db, admin.username,
                "employee.department_reassigned" if destination_id is not None else "employee.department_unassigned",
                "employee", str(employee.id),
                department_change_reason or "Department updated from employee profile",
                {
                    "previous_department_id": previous_department_id,
                    "new_department_id": destination_id,
                    "effective_date": india_business_date().isoformat(),
                },
            )

    before = {key: getattr(employee, key) for key in changes if key != "department_id"}
    for key, value in changes.items():
        if key != "department_id":
            setattr(employee, key, value)
    _audit(db, admin.username, "employee.updated", "employee", str(employee.id),
           "Employee details updated", {"before": before, "after": changes})
    db.commit()
    db.refresh(employee)
    if background_tasks is not None:
        background_tasks.add_task(
            _deliver_company_notification, int(admin.company_id), "employee_updated",
        "Employee details updated", f"{employee.full_name} ({employee.employee_code}) was updated."
    )
    return employee_to_read(employee, db)

@app.post("/api/employees/{employee_id}/face-enrollment", status_code=201)
async def upload_face_enrollment_images(
    employee_id: int,
    images: list[UploadFile] = File(...),
    replace_existing: bool = Form(False),
    db: Session = Depends(get_db), admin=Depends(require_admin)
):
    """
    Store temporary enrollment captures privately for the next phase's
    YuNet/SFace embedding generation. This endpoint does not yet recognize
    faces or create templates.
    """
    employee = db.query(models.Employee).filter(
        models.Employee.id == employee_id,
        models.Employee.company_id == admin.company_id,
    ).first()
    if employee is None or not employee.is_active:
        raise HTTPException(status_code=404, detail="Active employee not found")

    if not images:
        raise HTTPException(status_code=422, detail="Upload at least one image")
    if len(images) > MAX_IMAGES_PER_EMPLOYEE:
        raise HTTPException(status_code=413, detail=f"Maximum {MAX_IMAGES_PER_EMPLOYEE} images per upload")

    existing_records = db.query(models.FaceEnrollmentImage).filter(
        models.FaceEnrollmentImage.employee_id == employee_id
    ).all()
    current_count = 0 if replace_existing else len(existing_records)
    if current_count + len(images) > MAX_IMAGES_PER_EMPLOYEE:
        raise HTTPException(
            status_code=409,
            detail=f"Employee can have at most {MAX_IMAGES_PER_EMPLOYEE} enrollment images in this phase"
        )

    replaced_size = sum(int(record.file_size or 0) for record in existing_records) if replace_existing else 0
    old_image_paths = []
    if replace_existing:
        for record in existing_records:
            old_path = (PRIVATE_DATA_DIR / record.stored_filename).resolve()
            if old_path.is_relative_to(ENROLLMENT_DIR.resolve()):
                old_image_paths.append(old_path)

    saved_paths: list[Path] = []
    records: list[models.FaceEnrollmentImage] = []

    try:
        for upload in images:
            if upload.content_type not in ALLOWED_CONTENT_TYPES:
                raise HTTPException(status_code=415, detail="Only JPEG, PNG or WEBP images are accepted")

            content = await upload.read()
            if not content or len(content) > MAX_IMAGE_BYTES:
                raise HTTPException(status_code=413, detail="Each image must be between 1 byte and 5 MB")

            decoded = cv2.imdecode(np.frombuffer(content, np.uint8), cv2.IMREAD_COLOR)
            if decoded is None or decoded.size == 0:
                raise HTTPException(status_code=422, detail="One uploaded file is not a valid image")

            height, width = decoded.shape[:2]
            if width < 160 or height < 160:
                raise HTTPException(status_code=422, detail="Image resolution must be at least 160 x 160")

            # Only valid single-face captures may consume enrollment slots.
            # Validate before writing files or creating database records so a
            # failed image never counts toward the employee's photo limit.
            try:
                detected_count = detect_face_count(content)
            except FaceModelUnavailable as exc:
                raise HTTPException(status_code=503, detail=str(exc)) from exc
            except FaceProcessingError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
            if detected_count == 0:
                raise HTTPException(status_code=422, detail="No face detected. Retake this image.")
            if detected_count > 1:
                raise HTTPException(status_code=422, detail="Multiple faces detected. Only one person should be in the frame.")

            filename = f"{employee.employee_code}_{uuid.uuid4().hex}.jpg"
            employee_dir = ENROLLMENT_DIR / str(employee.id)
            employee_dir.mkdir(parents=True, exist_ok=True)
            destination = employee_dir / filename

            # Re-encode to JPEG so file extension and stored bytes agree.
            ok, encoded = cv2.imencode(".jpg", decoded)
            if not ok:
                raise HTTPException(status_code=422, detail="Could not process uploaded image")
            destination.write_bytes(encoded.tobytes())
            saved_paths.append(destination)

            records.append(models.FaceEnrollmentImage(
                employee_id=employee.id,
                stored_filename=str(destination.relative_to(PRIVATE_DATA_DIR)),
                content_type="image/jpeg",
                file_size=destination.stat().st_size,
            ))

        company = db.get(models.Company, admin.company_id)
        sizes = db.query(models.FaceEnrollmentImage.file_size).filter(models.FaceEnrollmentImage.company_id == admin.company_id).all()
        used_bytes = sum(int(row[0] or 0) for row in sizes)
        if company and used_bytes - replaced_size + sum(record.file_size for record in records) > company.storage_limit_mb * 1024 * 1024:
            raise HTTPException(status_code=413, detail="Company face-enrollment storage limit reached. Upgrade your subscription or remove old enrollment images.")
        if replace_existing:
            for old_record in existing_records:
                db.delete(old_record)
            # Do not keep an old recognition template associated with replaced
            # images. If processing fails, the employee is correctly marked
            # as needing attention until a new template is built successfully.
            for old_template in db.query(models.FaceTemplate).filter(
                models.FaceTemplate.employee_id == employee.id
            ).all():
                db.delete(old_template)
        db.add_all(records)
        if replace_existing:
            _audit(
                db, admin.username, "employee.face_enrollment_replaced", "employee",
                str(employee.id), "Face enrollment images replaced",
                {"saved_count": len(records)},
            )
        db.commit()
        for old_path in old_image_paths:
            try:
                old_path.unlink(missing_ok=True)
            except OSError:
                # The database now points only at the replacement files. A
                # leftover old private file is preferable to rolling back the
                # committed employee enrollment and deleting new captures.
                logger.warning("Could not remove replaced enrollment image %s", old_path)
    except Exception:
        db.rollback()
        for path in saved_paths:
            path.unlink(missing_ok=True)
        raise
    finally:
        for upload in images:
            await upload.close()

    return {
        "message": "Enrollment images saved. Build the updated face template to finish enrollment.",
        "employee_code": employee.employee_code,
        "saved_count": len(records),
        "recognition_ready": False,
        "replaced_existing": replace_existing,
    }


@app.post("/api/employees/{employee_id}/face-template", status_code=201)
def create_face_template(employee_id: int, db: Session = Depends(get_db), admin=Depends(require_admin)):
    employee = db.query(models.Employee).filter(
        models.Employee.id == employee_id,
        models.Employee.company_id == admin.company_id,
    ).first()
    if employee is None or not employee.is_active:
        raise HTTPException(status_code=404, detail="Active employee not found")
    try:
        count = build_template(db, employee, PRIVATE_DATA_DIR)
    except FaceModelUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except FaceProcessingError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return {"message": "Face template created", "employee_code": employee.employee_code,
            "processed_images": count, "recognition_ready": True}


@app.post("/api/face/recognize")
async def recognize_face(image: UploadFile = File(...), issue_punch_token: bool = True, db: Session = Depends(get_db), user=Depends(get_current_admin)):
    if image.content_type not in ALLOWED_CONTENT_TYPES:
        raise HTTPException(status_code=415, detail="Upload JPEG, PNG or WEBP.")
    content = await image.read()
    await image.close()
    try:
        result = recognize(db, content)
        if result.get("matched") and result.get("employee_id") is not None and issue_punch_token:
            raw_token = secrets.token_urlsafe(32)
            token_hash = hashlib.sha256(raw_token.encode("utf-8")).hexdigest()
            issued_at = now_ist_naive()
            db.add(models.FaceRecognitionGrant(
                token_hash=token_hash,
                employee_id=result["employee_id"],
                confidence=result["similarity"],
                expires_at=issued_at + timedelta(seconds=45),
            ))
            db.commit()
            result["punch_token"] = raw_token
        else:
            result["punch_token"] = None
        result["status"] = "matched" if result.get("matched") else "unknown_face"
        return result
    except FaceModelUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except FaceProcessingError as exc:
        message = str(exc)
        if "No face detected" in message:
            return {"matched": False, "status": "no_face", "message": "No face detected.", "punch_token": None}
        if "Multiple faces detected" in message:
            return {"matched": False, "status": "multiple_faces", "message": "Multiple faces detected. Please stand separately.", "punch_token": None}
        if "No active employee face templates" in message or "No compatible face templates" in message:
            return {"matched": False, "status": "no_templates", "message": "No enrolled employee templates are available.", "punch_token": None}
        # Frame-level quality/alignment problems are ordinary recognition
        # misses, not terminal outages. Return them as a non-match.
        return {"matched": False, "status": "processing_error", "message": message, "punch_token": None}


@app.post("/api/employees/{employee_id}/face-sample-check")
async def check_employee_stored_face(
    employee_id: int,
    image: UploadFile = File(...),
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    """Run a transient live sample against this company's persisted employee face templates."""
    employee = db.query(models.Employee).filter(
        models.Employee.id == employee_id,
        models.Employee.company_id == admin.company_id,
        models.Employee.is_active.is_(True),
    ).first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Active employee not found.")

    if image.content_type not in ALLOWED_CONTENT_TYPES:
        await image.close()
        raise HTTPException(status_code=415, detail="Upload JPEG, PNG or WEBP.")
    content = await image.read()
    await image.close()
    if not content or len(content) > MAX_IMAGE_BYTES:
        raise HTTPException(status_code=413, detail="Sample image must be between 1 byte and 5 MB.")

    try:
        result = recognize(db, content, company_id=admin.company_id)
        result["expected_employee_id"] = employee.id
        result["expected_employee_code"] = employee.employee_code
        result["expected_full_name"] = employee.full_name
        result["is_expected_employee"] = bool(
            result.get("matched") and result.get("employee_id") == employee.id
        )
        result["punch_token"] = None
        result["status"] = "matched" if result.get("matched") else "unknown_face"
        return result
    except FaceModelUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except FaceProcessingError as exc:
        message = str(exc)
        if "No face detected" in message:
            status = "no_face"
            message = "No face detected."
        elif "Multiple faces detected" in message:
            status = "multiple_faces"
            message = "Multiple faces detected. Please scan one person at a time."
        elif "No active employee face templates" in message or "No compatible face templates" in message:
            status = "no_templates"
            message = "No stored employee face templates are available. Complete permanent face enrollment first."
        else:
            status = "processing_error"
        return {"matched": False, "status": status, "message": message,
                "expected_employee_id": employee.id, "expected_employee_code": employee.employee_code,
                "expected_full_name": employee.full_name, "is_expected_employee": False,
                "punch_token": None}


@app.post("/api/face/detect-count")
async def detect_face_presence(image: UploadFile = File(...), user=Depends(get_current_admin)):
    if image.content_type not in ALLOWED_CONTENT_TYPES:
        raise HTTPException(status_code=415, detail="Upload JPEG, PNG or WEBP.")
    content = await image.read()
    await image.close()
    try:
        return {"face_count": detect_face_count(content)}
    except FaceModelUnavailable as exc:
        raise HTTPException(status_code=503, detail=str(exc)) from exc
    except FaceProcessingError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.delete("/api/employees/{employee_id}/face-enrollment", status_code=200)
def delete_face_enrollment_images(employee_id: int, db: Session = Depends(get_db), admin=Depends(require_admin)):
    employee = db.query(models.Employee).filter(
        models.Employee.id == employee_id,
        models.Employee.company_id == admin.company_id,
    ).first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Employee not found")

    records = db.query(models.FaceEnrollmentImage).filter(
        models.FaceEnrollmentImage.employee_id == employee_id
    ).all()

    for record in records:
        path = PRIVATE_DATA_DIR / record.stored_filename
        path.unlink(missing_ok=True)
        db.delete(record)

    db.commit()
    return {"message": "Enrollment images deleted", "deleted_count": len(records)}


# ---------------- PHASE 4: ATTENDANCE PUNCHING ----------------

@app.get("/api/attendance/status/{employee_id}")
def attendance_status(employee_id: int, db: Session = Depends(get_db), user=Depends(get_current_admin)):
    employee = db.query(models.Employee).filter(
        models.Employee.id == employee_id,
        models.Employee.company_id == user.company_id,
    ).first()
    if employee is None or not employee.is_active:
        raise HTTPException(status_code=404, detail="Active employee not found")
    last = db.query(models.PunchEvent).filter(
        models.PunchEvent.employee_id == employee_id,
        models.PunchEvent.is_voided.is_(False),
    ).order_by(models.PunchEvent.occurred_at.desc(), models.PunchEvent.id.desc()).first()
    settings = db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
    from .session_service import get_or_reconcile_session, session_age_hours
    timestamp = now_ist_naive()
    current_session = get_or_reconcile_session(db, employee, settings, timestamp)
    db.commit()
    last = db.query(models.PunchEvent).filter(models.PunchEvent.employee_id == employee_id, models.PunchEvent.is_voided.is_(False)).order_by(models.PunchEvent.occurred_at.desc(), models.PunchEvent.id.desc()).first()
    return {
        "employee_id": employee.id, "employee_code": employee.employee_code,
        "full_name": employee.full_name, "last_event": last.event_type if last else None,
        "last_event_at": last.occurred_at.isoformat(sep=" ", timespec="minutes") if last else None,
        "next_punch": "OUT" if current_session and current_session.status in {"open", "stale_pending_review"} else "IN",
        "session_status": current_session.status if current_session else "none",
        "session_age_hours": session_age_hours(current_session, timestamp) if current_session else None,
    }


def _perform_attendance_punch(db: Session, employee_id: int, confidence: float, punch_token: str, source: str, requested_event_type: str | None = None):
    from .session_service import get_or_reconcile_session, last_valid_punch, duplicate_cooldown_remaining_seconds
    employee = db.query(models.Employee).filter(
        models.Employee.id == employee_id, models.Employee.is_active.is_(True)
    ).with_for_update().first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Active employee not found.")
    # Capture the authoritative punch time after the employee row lock is
    # acquired, so concurrent requests are evaluated in their serialized order.
    timestamp = now_ist_naive()
    if confidence < 0.45:
        raise HTTPException(status_code=403, detail="Face match score is below the minimum punch threshold.")

    settings = db.query(models.AttendanceSettings).first()
    if settings is None:
        settings = models.AttendanceSettings()
        db.add(settings)
        db.flush()

    current = get_or_reconcile_session(db, employee, settings, timestamp)
    # A stale session remains eligible for the next physical OUT punch.
    # The scan closes the old session automatically; the following physical
    # scan starts the next session. The stale flag is retained for admin review.
    is_stale_session = bool(current and current.status == "stale_pending_review")

    last = last_valid_punch(db, employee.id)
    cooldown_remaining = duplicate_cooldown_remaining_seconds(last, timestamp, settings.punch_cooldown_minutes)
    # A minimal 2-second race guard remains active even if the company sets the
    # configurable cooldown to zero. This prevents two parallel scans from
    # turning one arrival into an IN followed immediately by an OUT.
    minimum_race_gap_seconds = 2
    elapsed_seconds = (timestamp - last.occurred_at).total_seconds() if last else None
    race_guard_remaining = max(0, ceil(minimum_race_gap_seconds - elapsed_seconds)) if elapsed_seconds is not None else 0
    remaining_seconds = max(cooldown_remaining, race_guard_remaining)
    if remaining_seconds > 0:
        db.commit()
        if remaining_seconds < 60:
            wait_message = f"approximately {remaining_seconds} second(s)"
        else:
            wait_message = f"approximately {ceil(remaining_seconds / 60)} minute(s)"
        raise HTTPException(status_code=429, detail=f"Duplicate punch blocked. Please wait {wait_message}.")

    event_type = "OUT" if current is not None else "IN"
    if current and current.status != "open" and not is_stale_session:
        db.commit()
        raise HTTPException(status_code=409, detail="Attendance session is not eligible for an automatic punch.")
    if requested_event_type and requested_event_type != event_type:
        db.commit()
        raise HTTPException(status_code=409, detail=f"Invalid punch sequence. The next allowed punch is {event_type}.")

    token_hash = hashlib.sha256(punch_token.encode("utf-8")).hexdigest()
    grant = db.query(models.FaceRecognitionGrant).filter(
        models.FaceRecognitionGrant.token_hash == token_hash,
        models.FaceRecognitionGrant.employee_id == employee.id,
    ).first()
    if grant is None or grant.consumed_at is not None or grant.expires_at < timestamp:
        db.rollback()
        raise HTTPException(status_code=403, detail="Recognition proof is missing, expired or already used.")
    if abs(float(grant.confidence) - float(confidence)) > 0.0001:
        db.rollback()
        raise HTTPException(status_code=403, detail="Recognition score does not match the verified scan.")

    # Atomic compare-and-set: only one request can consume a one-time grant.
    consumed = db.execute(
        update(models.FaceRecognitionGrant)
        .where(
            models.FaceRecognitionGrant.id == grant.id,
            models.FaceRecognitionGrant.consumed_at.is_(None),
            models.FaceRecognitionGrant.expires_at >= timestamp,
        )
        .values(consumed_at=timestamp)
    )
    if consumed.rowcount != 1:
        db.rollback()
        raise HTTPException(status_code=409, detail="This recognition proof has already been used.")

    event = models.PunchEvent(
        employee_id=employee.id, event_type=event_type, occurred_at=timestamp,
        source=source, confidence=confidence,
    )
    db.add(event)
    db.flush()

    if event_type == "IN":
        db.add(models.AttendanceSession(
            employee_id=employee.id, in_event_id=event.id,
            started_at=timestamp, status="open", updated_at=timestamp,
        ))
    else:
        current.out_event_id = event.id
        current.ended_at = timestamp
        current.status = "closed_pending_review" if is_stale_session else "closed"
        current.updated_at = timestamp

    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="Attendance changed during this scan. Please allow the terminal to retry.") from exc

    db.refresh(event)
    summary = refresh_daily_record(db, employee, attendance_work_date(db, timestamp))
    return {
        "message": f"{event_type} punch recorded", "event_id": event.id,
        "employee_id": employee.id, "employee_code": employee.employee_code,
        "full_name": employee.full_name, "event_type": event_type,
        "occurred_at": timestamp.isoformat(sep=" ", timespec="seconds"),
        "next_punch": "OUT" if event_type == "IN" else "IN", "today_summary": summary,
    }


@app.post("/api/attendance/auto-punch", status_code=201)
def create_automatic_attendance_punch(payload: AutoPunchPayload, db: Session = Depends(get_db), user=Depends(get_current_admin)):
    """Derive IN/OUT from persistent session state; the browser cannot choose the event type."""
    return _perform_attendance_punch(
        db, payload.employee_id, payload.confidence, payload.punch_token, "auto_face"
    )


@app.post("/api/attendance/punch", status_code=201)
def create_attendance_punch(payload: PunchCreate, db: Session = Depends(get_db), user=Depends(get_current_admin)):
    """Backward-compatible manual punch endpoint with Phase 16 backend state validation."""
    return _perform_attendance_punch(
        db, payload.employee_id, payload.confidence, payload.punch_token,
        payload.source, payload.event_type,
    )


@app.get("/api/attendance/day")
def attendance_day(work_date: date | None = None, db: Session = Depends(get_db), admin=Depends(require_admin)):
    selected_date = work_date or attendance_work_date(db, now_ist_naive())
    employees = db.query(models.Employee).filter(
        models.Employee.is_active.is_(True),
        models.Employee.created_at <= datetime.combine(selected_date, time.max),
    ).order_by(models.Employee.employee_code).all()

    rows = [employee_day_summary(db, employee, selected_date) for employee in employees]
    employee_by_id = {employee.id: employee for employee in employees}
    today_ist = now_ist_naive().date()
    for row in rows:
        employee = employee_by_id[row["employee_id"]]
        row["department_id"] = employee.department_id
        row["department"] = employee.department.name if employee.department else "Unassigned"
        row["is_absent"] = (
            selected_date <= today_ist
            and row["is_scheduled_workday"]
            and not row["has_punch"]
        )
        row["is_calendar_off"] = not row["is_scheduled_workday"]
        row["is_upcoming"] = (
            selected_date > today_ist
            and row["is_scheduled_workday"]
            and not row["has_punch"]
        )
        row["is_completed_attendance_date"] = selected_date <= today_ist
        if row["is_upcoming"]:
            row["status"] = "upcoming"

    present = sum(1 for row in rows if row["has_punch"])
    absent = sum(1 for row in rows if row["is_absent"])
    calendar_off = sum(1 for row in rows if not row["is_scheduled_workday"])
    completed = sum(1 for row in rows if row["status"] == "completed")
    in_progress = sum(1 for row in rows if row["status"] == "in_progress")
    short_hours = sum(1 for row in rows if row["status"] == "short_hours")
    employees_with_overtime = sum(1 for row in rows if row["ot_hours"] > 0)
    total_ot = round(sum(row["ot_hours"] for row in rows), 2)

    # Persist using the same canonical calculation service as before.
    for employee in employees:
        refresh_daily_record(db, employee, selected_date)

    return {
        "work_date": selected_date.isoformat(),
        "employees": rows,
        "totals": {
            "employee_count": len(employees),
            "present": present,
            "absent": absent,
            "calendar_off": calendar_off,
            "scheduled_workdays": len(employees) - calendar_off,
            "completed": completed,
            "in_progress": in_progress,
            "short_hours": short_hours,
            "employees_with_overtime": employees_with_overtime,
            "total_ot_hours": total_ot,
        },
    }


@app.get("/api/attendance/events")
def attendance_events(
    work_date: date | None = None,
    employee_id: int | None = None,
    start_date: date | None = None,
    end_date: date | None = None,
    department_id: int | None = None,
    search: str | None = None,
    event_type: str | None = None,
    source: str | None = None,
    time_from: time | None = None,
    time_to: time | None = None,
    record_status: str = "all",
    sort: str = "desc",
    limit: int = 300,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    try:
        return query_punch_events(
            db,
            work_date=work_date,
            start_date=start_date,
            end_date=end_date,
            employee_id=employee_id,
            department_id=department_id,
            search=search,
            event_type=event_type,
            source=source,
            time_from=time_from,
            time_to=time_to,
            record_status=record_status,
            sort=sort,
            limit=limit,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.get("/api/admin/attendance/analytics")
def attendance_analytics(
    start_date: date | None = None,
    end_date: date | None = None,
    department_id: int | None = None,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    today = now_ist_naive().date()
    selected_end = end_date or today
    selected_start = start_date or (selected_end - timedelta(days=29))
    if selected_end < selected_start:
        raise HTTPException(status_code=422, detail="End date must be on or after start date.")
    if (selected_end - selected_start).days > 365:
        raise HTTPException(status_code=422, detail="Analytics range cannot exceed 366 calendar days.")
    return build_attendance_analytics(db, selected_start, selected_end, department_id)


@app.get("/api/admin/attendance/export")
def export_attendance(
    scope: str = "daily",
    format: str = "xlsx",
    work_date: date | None = None,
    start_date: date | None = None,
    end_date: date | None = None,
    department_id: int | None = None,
    employee_id: int | None = None,
    search: str | None = None,
    status: str | None = None,
    overtime_only: bool = False,
    event_type: str | None = None,
    source: str | None = None,
    time_from: time | None = None,
    time_to: time | None = None,
    record_status: str = "all",
    sort: str = "desc",
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    if scope not in {"daily", "punches"}:
        raise HTTPException(status_code=422, detail="Export scope must be daily or punches.")
    if format not in {"csv", "xlsx"}:
        raise HTTPException(status_code=422, detail="Export format must be csv or xlsx.")
    today = now_ist_naive().date()
    default_date = work_date or attendance_work_date(db, now_ist_naive())
    selected_start = start_date or default_date
    selected_end = end_date or selected_start
    if selected_end < selected_start:
        raise HTTPException(status_code=422, detail="End date must be on or after start date.")
    try:
        if scope == "daily":
            rows = build_attendance_rows(
                db, selected_start, selected_end,
                department_id=department_id,
                employee_id=employee_id,
                search=search,
                status=status,
            )
            if overtime_only:
                rows = [row for row in rows if float(row["ot_hours"]) > 0]
            headers = [
                "Work Date", "Employee ID", "Employee Name", "Department",
                "First IN", "Last OUT", "Working Hours (HH:MM)",
                "Required Hours (HH:MM)", "Extra Minutes", "Overtime Hours",
                "Attendance Status",
            ]
            values = []
            for row in rows:
                def hhmm(minutes):
                    minutes = max(0, int(minutes or 0))
                    return f"{minutes // 60:02d}:{minutes % 60:02d}"
                values.append([
                    row["work_date"], row["employee_code"], row["full_name"],
                    row["department"], row["first_in"] or "", row["last_out"] or "",
                    hhmm(row["total_minutes"]), hhmm(row["required_minutes"]),
                    int(row["extra_minutes"]), round(float(row["ot_hours"]), 2),
                    row["status"].replace("_", " "),
                ])
            filename = f"attendease_attendance_{selected_start.isoformat()}_{selected_end.isoformat()}"
            sheet_name = "Daily Attendance"
        else:
            rows = query_punch_events(
                db,
                start_date=selected_start,
                end_date=selected_end,
                employee_id=employee_id,
                department_id=department_id,
                search=search,
                event_type=event_type,
                source=source,
                time_from=time_from,
                time_to=time_to,
                record_status=record_status,
                sort=sort,
                limit=5000,
            )
            headers = [
                "Employee ID", "Employee Name", "Department", "Event",
                "Date & Time", "Punch Source", "Match Score (%)", "Record Status",
            ]
            values = [[
                row["employee_code"], row["full_name"], row["department"],
                row["event_type"], row["occurred_at"], row["source"],
                round(row["confidence"] * 100, 1) if row["confidence"] is not None else "",
                row["record_status"],
            ] for row in rows]
            filename = f"attendease_punch_log_{selected_start.isoformat()}_{selected_end.isoformat()}"
            sheet_name = "Punch Log"
        output, media_type, download_name = export_rows(
            rows, format, headers, values, filename, sheet_name
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    return StreamingResponse(
        output,
        media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="{download_name}"'},
    )


# ---------------- PHASE 17: COMPANY DAILY OVERVIEW ----------------

@app.get("/api/admin/overview")
def admin_overview(db: Session = Depends(get_db), admin=Depends(require_admin)):
    """Return company-scoped dashboard data using the existing attendance rules."""
    from .attendance_service import IST
    from .models import AttendanceCalendarDay

    now = now_ist_naive()
    work_date = attendance_work_date(db, now)
    settings = db.query(models.AttendanceSettings).first()
    day_start = settings.attendance_day_start if settings and settings.attendance_day_start else time(0, 0)
    stale_hours = max(1, int(settings.max_open_session_hours if settings else 20))

    company = db.get(models.Company, admin.company_id)
    active_employees = db.query(models.Employee).filter(
        models.Employee.is_active.is_(True)
    ).order_by(models.Employee.employee_code).all()
    employee_ids = [employee.id for employee in active_employees]
    department_count = db.query(models.Department).filter(
        models.Department.is_active.is_(True)
    ).count()

    # The company calendar treats explicitly entered dates as non-working;
    # otherwise, the existing attendance service treats a date as a workday.
    calendar_start = work_date - timedelta(days=45)
    calendar_rows = db.query(AttendanceCalendarDay).filter(
        AttendanceCalendarDay.calendar_date >= calendar_start,
        AttendanceCalendarDay.calendar_date <= work_date,
    ).all()
    calendar_by_date = {entry.calendar_date: entry for entry in calendar_rows}

    working_dates = []
    candidate = work_date
    while len(working_dates) < 7 and candidate >= calendar_start:
        if candidate not in calendar_by_date:
            working_dates.append(candidate)
        candidate -= timedelta(days=1)
    working_dates.reverse()
    if not working_dates:
        working_dates = [work_date]

    # Preload the current company's valid punch history once. This avoids an
    # employee-by-day query pattern while feeding the same events to the
    # established employee_day_summary calculation.
    range_start = datetime.combine(working_dates[0] - timedelta(days=1), day_start)
    range_end = datetime.combine(work_date + timedelta(days=2), day_start)
    valid_events = []
    events_by_employee = {}
    if employee_ids:
        valid_events = db.query(models.PunchEvent).filter(
            models.PunchEvent.employee_id.in_(employee_ids),
            models.PunchEvent.is_voided.is_(False),
            models.PunchEvent.source != "testing",
            models.PunchEvent.occurred_at >= range_start,
            models.PunchEvent.occurred_at <= range_end,
        ).order_by(models.PunchEvent.occurred_at.asc(), models.PunchEvent.id.asc()).all()
    for event in valid_events:
        events_by_employee.setdefault(event.employee_id, []).append(event)

    def day_info(selected_date):
        entry = calendar_by_date.get(selected_date)
        if entry:
            return {
                "calendar_day_type": entry.day_type,
                "calendar_title": entry.title,
                "is_scheduled_workday": False,
            }
        return {
            "calendar_day_type": "working_day",
            "calendar_title": None,
            "is_scheduled_workday": True,
        }

    def summaries_for(selected_date):
        eligible_employees = [
            employee for employee in active_employees
            if not employee.created_at or employee.created_at.date() <= selected_date
        ]
        return [
            employee_day_summary(
                db,
                employee,
                selected_date,
                settings_override=settings,
                events_override=events_by_employee.get(employee.id, []),
                day_info_override=day_info(selected_date),
            )
            for employee in eligible_employees
        ]

    trend = []
    today_rows = []
    for selected_date in working_dates:
        rows = summaries_for(selected_date)
        if selected_date == work_date:
            today_rows = rows
        scheduled = [row for row in rows if row["is_scheduled_workday"]]
        trend.append({
            "work_date": selected_date.isoformat(),
            "present": sum(1 for row in rows if row["has_punch"]),
            "absent": sum(1 for row in scheduled if not row["has_punch"]),
            "scheduled": len(scheduled),
        })
    if not today_rows:
        today_rows = summaries_for(work_date)

    present_today = sum(1 for row in today_rows if row["has_punch"])
    absent_today = sum(
        1 for row in today_rows
        if row["is_scheduled_workday"] and not row["has_punch"] and work_date <= now.date()
    )

    # "Currently inside" is the number of employees with an open session,
    # not the number who happened to punch at any point during the workday.
    open_sessions = db.query(models.AttendanceSession).filter(
        models.AttendanceSession.employee_id.in_(employee_ids or [-1]),
        models.AttendanceSession.status == "open",
    ).all()
    currently_inside = len({session.employee_id for session in open_sessions})

    pending_count = db.query(models.PendingAttendancePunch).filter(
        models.PendingAttendancePunch.status == "pending_admin_review"
    ).count()

    stale_cutoff = now - timedelta(hours=stale_hours)
    attention_sessions = db.query(models.AttendanceSession).filter(
        models.AttendanceSession.employee_id.in_(employee_ids or [-1]),
        (
            (models.AttendanceSession.status.in_(["stale_pending_review", "closed_pending_review"]))
            | (
                (models.AttendanceSession.status == "open")
                & (models.AttendanceSession.started_at <= stale_cutoff)
            )
        ),
    ).all()
    stale_count = len({session.id for session in attention_sessions})

    # Face readiness means a real SFace embedding/template exists; saved
    # enrollment photographs by themselves do not qualify as recognition-ready.
    template_employee_ids = {
        row[0] for row in db.query(models.FaceTemplate.employee_id).filter(
            models.FaceTemplate.employee_id.in_(employee_ids or [-1])
        ).distinct().all()
    }
    without_face_enrollment = sum(
        1 for employee in active_employees if employee.id not in template_employee_ids
    )

    recent_rows = db.query(models.PunchEvent, models.Employee).join(
        models.Employee, models.Employee.id == models.PunchEvent.employee_id
    ).filter(
        models.Employee.is_active.is_(True),
        models.PunchEvent.is_voided.is_(False),
        models.PunchEvent.source != "testing",
    ).order_by(
        models.PunchEvent.occurred_at.desc(),
        models.PunchEvent.id.desc(),
    ).limit(8).all()
    recent_activity = [{
        "id": event.id,
        "employee_id": employee.id,
        "employee_code": employee.employee_code,
        "employee_name": employee.full_name,
        "department": employee.department.name if employee.department else "",
        "event_type": event.event_type,
        "occurred_at": event.occurred_at.isoformat(sep=" ", timespec="seconds"),
        "source": event.source,
    } for event, employee in recent_rows]

    department_complete = department_count > 0
    employees_complete = len(active_employees) > 0
    faces_complete = employees_complete and without_face_enrollment == 0

    return {
        "company_name": company.name if company else "",
        "work_date": work_date.isoformat(),
        "timezone": "Asia/Kolkata",
        "snapshot": {
            "present_today": present_today,
            "currently_inside": currently_inside,
            "absent_today": absent_today,
            "active_employees": len(active_employees),
        },
        "action_required": {
            "pending_punch_approvals": pending_count,
            "stale_or_unclosed_sessions": stale_count,
            "employees_without_face_enrollment": without_face_enrollment,
            "total": pending_count + stale_count + without_face_enrollment,
        },
        "trend": trend,
        "recent_activity": recent_activity,
        "setup": {
            "departments_complete": department_complete,
            "employees_complete": employees_complete,
            "face_enrollment_complete": faces_complete,
            "show_checklist": not (department_complete and employees_complete and faces_complete),
        },
    }


# ---------------- PHASE 5: MONTHLY REPORTS ----------------

def _monthly_punch_events(
    db: Session,
    year: int,
    month: int,
    *,
    department_id: int | None = None,
    employee_id: int | None = None,
):
    from calendar import monthrange

    start = datetime(year, month, 1)
    end = datetime(year, month, monthrange(year, month)[1]) + timedelta(days=1)
    query = db.query(models.PunchEvent, models.Employee).join(
        models.Employee, models.PunchEvent.employee_id == models.Employee.id
    ).filter(
        models.PunchEvent.occurred_at >= start,
        models.PunchEvent.occurred_at < end,
    )
    if department_id == 0:
        query = query.filter(models.Employee.department_id.is_(None))
    elif department_id is not None:
        query = query.filter(models.Employee.department_id == department_id)
    if employee_id is not None:
        query = query.filter(models.Employee.id == employee_id)

    records = query.order_by(
        models.PunchEvent.occurred_at.asc(),
        models.PunchEvent.id.asc(),
    ).all()
    return [{
        "id": event.id,
        "employee_id": employee.id,
        "employee_code": employee.employee_code,
        "full_name": employee.full_name,
        "event_type": event.event_type,
        "occurred_at": event.occurred_at.isoformat(sep=" ", timespec="seconds"),
        "confidence": event.confidence,
        "source": event.source,
        "is_voided": event.is_voided,
    } for event, employee in records]


def _advanced_monthly_report_or_http_error(
    db: Session,
    year: int,
    month: int,
    department_id: int | None,
    employee_id: int | None,
):
    try:
        return build_advanced_monthly_report(
            db,
            year,
            month,
            department_id=department_id,
            employee_id=employee_id,
        )
    except LookupError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.get("/api/reports/monthly")
def monthly_attendance_report(
    year: int,
    month: int,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
    department_id: int | None = None,
    employee_id: int | None = None,
):
    report = _advanced_monthly_report_or_http_error(
        db, year, month, department_id, employee_id
    )
    return {
        **report,
        "punch_log": _monthly_punch_events(
            db,
            year,
            month,
            department_id=department_id,
            employee_id=employee_id,
        ),
    }


def _count_monthly_stale_sessions(
    db: Session, company_id: int, year: int, month: int,
    department_id: int | None = None, employee_id: int | None = None,
) -> int:
    month_start = date(year, month, 1)
    month_end = date(year + (1 if month == 12 else 0), 1 if month == 12 else month + 1, 1)
    query = db.query(models.AttendanceSession).join(
        models.Employee, models.Employee.id == models.AttendanceSession.employee_id
    ).filter(
        models.Employee.company_id == company_id,
        models.AttendanceSession.status.in_(["stale_pending_review", "closed_pending_review"]),
        models.AttendanceSession.started_at < datetime.combine(month_end, time.min),
        or_(
            models.AttendanceSession.ended_at.is_(None),
            models.AttendanceSession.ended_at >= datetime.combine(month_start, time.min),
        ),
    )
    if employee_id is not None:
        query = query.filter(models.Employee.id == employee_id)
    if department_id is not None:
        query = query.filter(models.Employee.department_id == department_id)
    return query.count()


@app.get("/api/reports/monthly/export-warning")
def monthly_export_stale_warning(
    year: int,
    month: int,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
    department_id: int | None = None,
    employee_id: int | None = None,
):
    count = _count_monthly_stale_sessions(
        db, admin.company_id, year, month, department_id, employee_id,
    )
    return {"stale_session_count": count, "has_stale_sessions": count > 0}


@app.get("/api/reports/monthly/export")
def export_monthly_attendance_report(
    year: int,
    month: int,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
    department_id: int | None = None,
    employee_id: int | None = None,
    allow_stale: bool = False,
):
    unresolved_count = _count_monthly_stale_sessions(
        db, admin.company_id, year, month, department_id, employee_id,
    )
    if unresolved_count and not allow_stale:
        raise HTTPException(
            status_code=409,
            detail=(
                f"{unresolved_count} stale attendance session(s) overlap this reporting month. "
                "Review the warning and explicitly confirm the export to continue."
            ),
        )

    report = _advanced_monthly_report_or_http_error(
        db, year, month, department_id, employee_id
    )
    events = _monthly_punch_events(
        db,
        year,
        month,
        department_id=department_id,
        employee_id=employee_id,
    )
    workbook = create_monthly_workbook(report, events)
    filename_suffix = (
        f"_employee_{employee_id}" if employee_id is not None
        else f"_department_{department_id}" if department_id is not None
        else ""
    )
    filename = f"Attendance_{report['month_name']}_{year}{filename_suffix}.xlsx"
    return StreamingResponse(
        workbook,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


# ---------------- PHASE 6: ADMIN SECURITY, CORRECTIONS & CALENDAR ----------------

from pydantic import BaseModel, Field
from datetime import datetime as _datetime
import json as _json


class RegistrationPayload(BaseModel):
    company_name: str = Field(default="Current company", min_length=2, max_length=160)
    username: str = Field(min_length=3, max_length=80)
    role: str = Field(pattern=r"^(admin|terminal)$")
    password: str = Field(min_length=8, max_length=200)


class UsernameAvailabilityPayload(BaseModel):
    username: str = Field(min_length=3, max_length=80)


class GoogleEmailAvailabilityPayload(BaseModel):
    google_id_token: str = Field(min_length=20, max_length=5000)


class CompanyRegistrationPayload(BaseModel):
    company_name: str = Field(min_length=2, max_length=160)
    username: str = Field(min_length=3, max_length=80)
    google_id_token: str = Field(min_length=20, max_length=5000)
    password: str = Field(min_length=8, max_length=200)


class AttendanceSettingsPayload(BaseModel):
    standard_required_hours: int = Field(ge=1, le=24)
    night_required_hours: int = Field(ge=1, le=24)
    night_window_start: time
    night_window_end: time
    night_window_enabled: bool = True
    ot_minimum_minutes: int = Field(ge=0, le=600)
    ot_half_hour_threshold: int = Field(ge=0, le=59)
    attendance_day_start: time = time(0, 0)
    max_open_session_hours: int = Field(default=20, ge=1, le=72)
    punch_cooldown_minutes: int = Field(default=2, ge=0, le=60)
    face_stability_seconds: int = Field(default=2, ge=1, le=10)
    recognition_consistent_frames: int = Field(default=3, ge=2, le=10)
    face_rearm_seconds: int = Field(default=3, ge=1, le=15)
    manual_scan_button_enabled: bool = True


class SessionResolutionPayload(BaseModel):
    action: str = Field(pattern=r"^(record_out|accept_existing|void_in)$")
    occurred_at: _datetime | None = None
    reason: str = Field(min_length=5, max_length=1000)


class AdminLoginPayload(BaseModel):
    username: str = Field(min_length=1, max_length=80)
    password: str = Field(min_length=1, max_length=200)
    client_type: str = Field(default="web", pattern=r"^(web|android_terminal)$")
    device_id: str | None = Field(default=None, min_length=16, max_length=128)
    device_name: str | None = Field(default=None, max_length=160)


class AttendanceCorrectionPayload(BaseModel):
    event_type: str = Field(pattern=r"^(IN|OUT)$")
    occurred_at: _datetime
    reason: str = Field(min_length=5, max_length=1000)

class ManualAttendancePunchPayload(BaseModel):
    employee_id: int
    event_type: str = Field(pattern=r"^(IN|OUT)$")
    occurred_at: _datetime
    reason: str = Field(min_length=5, max_length=1000)


class CalendarDayPayload(BaseModel):
    calendar_date: date
    title: str = Field(min_length=1, max_length=160)
    day_type: str = Field(pattern=r"^(holiday|weekly_off|company_closed)$")


class TestingPunchPayload(BaseModel):
    employee_id: int
    event_type: str = Field(pattern=r"^(IN|OUT)$")
    occurred_at: _datetime

class TestingPunchBulkPayload(BaseModel):
    employee_id: int
    rows: list[dict] = Field(min_length=1, max_length=500)


class DeveloperCompanyPermanentDeletePayload(BaseModel):
    confirm_company_name: str = Field(min_length=2, max_length=160)


class DeveloperEmployeePermanentDeletePayload(BaseModel):
    confirm_employee_code: str = Field(min_length=1, max_length=40)
    reason: str = Field(
        default="Developer permanent deletion for employee-ID reuse/testing.",
        max_length=500,
    )


@app.post("/api/auth/check-username")
def check_company_username(payload: UsernameAvailabilityPayload, db: Session = Depends(get_db)):
    """Check whether a company username is available, without creating an account."""
    username = payload.username.strip()
    if len(username) < 3:
        return {"available": False, "message": "Username must contain at least 3 characters."}
    exists = db.query(models.AdminUser).filter(
        func.lower(func.trim(models.AdminUser.username)) == username.lower()
    ).first()
    if exists:
        return {"available": False, "message": "Username already taken. Choose another one."}
    return {"available": True, "message": "Username available."}


@app.post("/api/auth/check-company-email")
def check_company_email(payload: GoogleEmailAvailabilityPayload, db: Session = Depends(get_db)):
    """Verify the Google identity and check whether its email belongs to an existing company."""
    from google.auth.transport import requests as google_requests
    from google.oauth2 import id_token

    client_id = os.getenv("GOOGLE_CLIENT_ID", "").strip()
    if not client_id:
        raise HTTPException(status_code=503, detail="Google Sign-In is not configured yet.")
    try:
        identity = id_token.verify_oauth2_token(payload.google_id_token, google_requests.Request(), client_id)
    except Exception:
        raise HTTPException(status_code=401, detail="Google sign-in could not be verified. Please try again.")
    email = str(identity.get("email", "")).strip().lower()
    if identity.get("email_verified") is not True or not email:
        raise HTTPException(status_code=401, detail="Use a Google account with a verified email address.")
    exists = db.query(models.Company).filter(func.lower(func.trim(models.Company.email)) == email).first()
    if exists:
        return {"available": False, "email": email, "message": "This email is already registered to a company."}
    return {"available": True, "email": email, "message": "Email available."}


@app.post("/api/auth/register-company", status_code=201)
def register_company(payload: CompanyRegistrationPayload, db: Session = Depends(get_db)):
    """Create a company and its first Admin after verifying the owner Google identity."""
    from google.auth.transport import requests as google_requests
    from google.oauth2 import id_token

    client_id = os.getenv("GOOGLE_CLIENT_ID", "").strip()
    if not client_id:
        raise HTTPException(status_code=503, detail="Google Sign-In is not configured yet.")
    try:
        identity = id_token.verify_oauth2_token(payload.google_id_token, google_requests.Request(), client_id)
    except Exception:
        raise HTTPException(status_code=401, detail="Google sign-in could not be verified. Please try again.")
    email = str(identity.get("email", "")).strip().lower()
    if identity.get("email_verified") is not True or not email:
        raise HTTPException(status_code=401, detail="Use a Google account with a verified email address.")
    company_name = payload.company_name.strip()
    username = payload.username.strip()
    if len(company_name) < 2:
        raise HTTPException(status_code=422, detail="Enter a valid company name.")
    if len(username) < 3:
        raise HTTPException(status_code=422, detail="Company username must contain at least 3 characters.")
    if db.query(models.Company).filter(models.Company.email == email).first():
        raise HTTPException(status_code=409, detail="This Google email is already registered to a company. Please sign in or contact support.")
    if db.query(models.AdminUser).filter(func.lower(func.trim(models.AdminUser.username)) == username.lower()).first():
        raise HTTPException(status_code=409, detail="Company username already exists. Choose another username.")
    try:
        password_hash = hash_password(payload.password, min_length=8)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    try:
        company = models.Company(name=company_name, email=email, is_active=True)
        db.add(company)
        db.flush()
        starter = db.query(models.SubscriptionPlan).filter(models.SubscriptionPlan.name == "Free", models.SubscriptionPlan.is_active.is_(True)).first()
        if starter:
            company.plan_id = starter.id
            company.max_employees = starter.max_employees
            company.max_admins = starter.max_admins
            company.storage_limit_mb = starter.storage_limit_mb
        db.info["company_id"] = company.id
        user = models.AdminUser(username=username, password_hash=password_hash, role="admin", company_name=company.name, company_id=company.id)
        db.add(user)
        _dev_audit(db, "Registration", "company.registered", "company", str(company.id), {"company_name": company.name, "admin_username": user.username, "registration_email": email})
        db.commit()
        db.refresh(user)
        return {"id": user.id, "username": user.username, "role": user.role, "company_name": company.name, "company_id": company.id}
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status_code=409, detail="That company username or Google email is already registered.") from exc
    except Exception:
        db.rollback()
        raise

@app.post("/api/auth/register", status_code=201)
def register_account(payload: RegistrationPayload, db: Session = Depends(get_db), credentials=Depends(__import__("app.auth_service", fromlist=["bearer"]).bearer)):
    """Create a new company workspace and its first Admin, or add a user to the signed-in Admin's company."""
    if credentials is not None:
        from .auth_service import _b64, TOKEN_SECRET
        import hmac as _hmac, hashlib as _hashlib, json as _jsonlib, base64 as _base64
        try:
            body, sig = credentials.credentials.split(".", 1)
            expected = _b64(_hmac.new(TOKEN_SECRET.encode(), body.encode(), _hashlib.sha256).digest())
            data = _jsonlib.loads(_base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
            actor = db.query(models.AdminUser).filter_by(username=data.get("sub"), is_active=True).first()
            if len(TOKEN_SECRET) < 32 or not _hmac.compare_digest(sig, expected) or not actor or actor.role != "admin" or data.get("role") != "admin" or int(data.get("exp", 0)) <= int(datetime.now().timestamp()) or actor.company_id != int(data.get("company_id", 0)):
                raise ValueError()
            db.info["company_id"] = actor.company_id
            company = db.get(models.Company, actor.company_id)
            if company is None or not company.is_active:
                raise HTTPException(status_code=403, detail="Company is suspended.")
            if company.subscription_starts_at and company.subscription_starts_at > datetime.utcnow():
                raise HTTPException(status_code=403, detail="Company subscription has not started yet.")
            if company.subscription_expires_at and company.subscription_expires_at <= datetime.utcnow():
                raise HTTPException(status_code=403, detail="Company subscription has expired.")
            if payload.role == "admin":
                admin_count = db.query(models.AdminUser).filter(models.AdminUser.company_id == company.id, models.AdminUser.role == "admin", models.AdminUser.is_active.is_(True)).count()
                if admin_count >= company.max_admins:
                    raise HTTPException(status_code=403, detail=f"Administrator limit reached ({company.max_admins}).")
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=403, detail="Only an authenticated company Admin can add accounts.")
    else:
        company = models.Company(name=payload.company_name.strip())
        company.is_active = True
        db.add(company); db.flush()
        starter = db.query(models.SubscriptionPlan).filter(models.SubscriptionPlan.name == "Free", models.SubscriptionPlan.is_active.is_(True)).first()
        if starter:
            company.plan_id = starter.id
            company.max_employees = starter.max_employees
            company.max_admins = starter.max_admins
            company.storage_limit_mb = starter.storage_limit_mb
        db.info["company_id"] = company.id
        if payload.role != "admin":
            raise HTTPException(status_code=400, detail="The first account for a company must be an Admin.")
    username = payload.username.strip()
    if db.query(models.AdminUser).filter(models.AdminUser.username == username).first():
        raise HTTPException(status_code=409, detail="Username already exists. Choose a globally unique username.")
    try:
        password_hash = hash_password(payload.password, min_length=8)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    user = models.AdminUser(username=username, password_hash=password_hash, role=payload.role,
                            company_name=company.name, company_id=company.id)
    db.add(user); db.commit(); db.refresh(user)
    return {"id": user.id, "username": user.username, "role": user.role, "company_name": company.name, "company_id": company.id}


@app.get("/api/auth/bootstrap-status")
def bootstrap_status(db: Session = Depends(get_db)):
    return {"registration_open": True}


@app.get("/api/admin/settings")
def read_attendance_settings(db: Session = Depends(get_db), user=Depends(require_admin)):
    cfg = db.query(models.AttendanceSettings).first()
    if cfg is None:
        cfg = models.AttendanceSettings(); db.add(cfg); db.commit(); db.refresh(cfg)
    return {"standard_required_hours": cfg.standard_required_hours, "night_required_hours": cfg.night_required_hours,
            "night_window_start": cfg.night_window_start.strftime("%H:%M"), "night_window_end": cfg.night_window_end.strftime("%H:%M"),
            "night_window_enabled": cfg.night_window_enabled, "ot_minimum_minutes": cfg.ot_minimum_minutes,
            "ot_half_hour_threshold": cfg.ot_half_hour_threshold, "attendance_day_start": cfg.attendance_day_start.strftime("%H:%M"),
            "max_open_session_hours": cfg.max_open_session_hours, "punch_cooldown_minutes": cfg.punch_cooldown_minutes,
            "face_stability_seconds": cfg.face_stability_seconds, "recognition_consistent_frames": cfg.recognition_consistent_frames,
            "face_rearm_seconds": cfg.face_rearm_seconds,
            "manual_scan_button_enabled": cfg.manual_scan_button_enabled}


@app.put("/api/admin/settings")
def update_attendance_settings(payload: AttendanceSettingsPayload, db: Session = Depends(get_db), user=Depends(require_admin)):
    if payload.night_window_start >= payload.night_window_end:
        raise HTTPException(status_code=422, detail="Night shift window end must be later than its start.")
    cfg = db.query(models.AttendanceSettings).first()
    if cfg is None: cfg = models.AttendanceSettings(); db.add(cfg)
    for key, value in payload.model_dump().items(): setattr(cfg, key, value)
    _audit(db, user.username, "settings.attendance_rules_updated", "attendance_settings", str(cfg.id),
           "Attendance and overtime rules updated", payload.model_dump(mode="json"))
    db.commit()
    return read_attendance_settings(db, user)


@app.get("/api/terminal/config")
def terminal_config(db: Session = Depends(get_db), user=Depends(get_current_terminal)):
    cfg = db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
    return {
        "max_open_session_hours": cfg.max_open_session_hours,
        "face_stability_seconds": cfg.face_stability_seconds,
        "recognition_consistent_frames": cfg.recognition_consistent_frames,
        "face_rearm_seconds": cfg.face_rearm_seconds,
        "punch_cooldown_minutes": cfg.punch_cooldown_minutes,
        "manual_scan_button_enabled": cfg.manual_scan_button_enabled,
    }



@app.post("/api/terminal/offline-punches/sync")
def sync_terminal_offline_punches(
    payload: OfflinePunchSyncPayload,
    db: Session = Depends(get_db),
    user=Depends(get_current_terminal),
):
    """Idempotently reconcile a native terminal's locally captured attendance events."""

    company_id = int(user.company_id)
    device = db.query(models.TerminalDevice).filter(
        models.TerminalDevice.user_id == user.id,
        models.TerminalDevice.company_id == company_id,
        models.TerminalDevice.is_active.is_(True),
    ).first()
    if device is None:
        raise HTTPException(status_code=403, detail="This Android terminal is not registered or has been revoked.")

    db.info["company_id"] = company_id
    company = db.query(models.Company).filter(
        models.Company.id == company_id, models.Company.is_active.is_(True)
    ).first()
    if company is None:
        raise HTTPException(status_code=403, detail="Company workspace is unavailable.")

    # Sort chronologically so a batch containing IN then OUT is reconciled in
    # the same order in which the device captured it.
    ordered_events = sorted(payload.events, key=lambda item: (item.captured_at, item.event_id))
    if len({item.event_id for item in ordered_events}) != len(ordered_events):
        raise HTTPException(status_code=422, detail="A sync batch cannot contain duplicate event IDs.")

    from .session_service import get_or_reconcile_session, last_valid_punch, duplicate_cooldown_remaining_seconds

    results = []
    for item in ordered_events:
        event_id = str(item.event_id).lower()
        existing = db.query(models.OfflinePunchReceipt).filter(
            models.OfflinePunchReceipt.company_id == company_id,
            models.OfflinePunchReceipt.device_id == device.device_id,
            models.OfflinePunchReceipt.event_id == event_id,
        ).first()
        if existing is not None:
            results.append({
                "event_id": event_id, "status": existing.status,
                "reason": existing.reason, "punch_event_id": existing.punch_event_id,
                "duplicate": True,
            })
            continue

        captured = item.captured_at
        reason = None
        captured_ist = None
        if captured.tzinfo is None:
            reason = "Device timestamp did not include a timezone; administrator review is required."
        else:
            captured_ist = captured.astimezone(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)
        server_now = now_ist_naive()
        if captured_ist is not None:
            if captured_ist > server_now + timedelta(minutes=5):
                reason = "Device timestamp is too far in the future; administrator review is required."
        if item.confidence < 0.45:
            reason = "Face match score is below the server's minimum threshold."
        if reason:
            receipt = models.OfflinePunchReceipt(
                company_id=company_id, device_id=device.device_id, event_id=event_id,
                employee_id=item.employee_id, event_type=item.event_type,
                captured_at=captured_ist, confidence=item.confidence,
                status="pending_review", reason=reason,
            )
            db.add(receipt)
            try:
                db.commit()
            except IntegrityError:
                db.rollback()
                receipt = db.query(models.OfflinePunchReceipt).filter(
                    models.OfflinePunchReceipt.company_id == company_id,
                    models.OfflinePunchReceipt.device_id == device.device_id,
                    models.OfflinePunchReceipt.event_id == event_id,
                ).first()
            results.append({"event_id": event_id, "status": receipt.status if receipt else "pending_review",
                            "reason": receipt.reason if receipt else reason, "duplicate": False})
            continue

        employee = db.query(models.Employee).filter(
            models.Employee.id == item.employee_id,
            models.Employee.company_id == company_id,
            models.Employee.is_active.is_(True),
        ).with_for_update().first()
        if employee is None:
            reason = "Employee is inactive, missing, or belongs to another company."
        else:
            settings = db.query(models.AttendanceSettings).filter(
                models.AttendanceSettings.company_id == company_id
            ).first()
            if settings is None:
                settings = models.AttendanceSettings(company_id=company_id)
                db.add(settings)
                db.flush()
            current = get_or_reconcile_session(db, employee, settings, captured_ist)
            last = last_valid_punch(db, employee.id)
            if last is not None and captured_ist <= last.occurred_at:
                reason = "Event timestamp is not later than the latest accepted punch; administrator review is required."
            elif last is not None and captured_ist - last.occurred_at < timedelta(
                minutes=max(0, int(settings.punch_cooldown_minutes or 0))
            ):
                reason = "Punch is inside the configured duplicate cooldown; administrator review is required."
            # The server, not the Android device's possibly stale local toggle,
            # is authoritative for IN/OUT. A stale session still accepts its
            # next chronological punch as OUT; the following punch becomes IN.
            elif current is not None and current.status not in {"open", "stale_pending_review"}:
                reason = "Employee attendance state requires administrator review."
            event_type = "OUT" if current is not None else "IN"

        if reason:
            receipt = models.OfflinePunchReceipt(
                company_id=company_id, device_id=device.device_id, event_id=event_id,
                employee_id=item.employee_id, event_type=item.event_type,
                captured_at=captured_ist, confidence=item.confidence,
                status="pending_review", reason=reason,
            )
            db.add(receipt)
            try:
                db.commit()
            except IntegrityError:
                db.rollback()
                receipt = db.query(models.OfflinePunchReceipt).filter(
                    models.OfflinePunchReceipt.company_id == company_id,
                    models.OfflinePunchReceipt.device_id == device.device_id,
                    models.OfflinePunchReceipt.event_id == event_id,
                ).first()
            results.append({"event_id": event_id, "status": receipt.status if receipt else "pending_review",
                            "reason": receipt.reason if receipt else reason, "duplicate": False})
            continue

        punch = models.PunchEvent(
            company_id=company_id, employee_id=employee.id,
            event_type=event_type, occurred_at=captured_ist,
            source="android_offline_face", confidence=item.confidence,
        )
        db.add(punch)
        db.flush()
        if event_type == "IN":
            db.add(models.AttendanceSession(
                company_id=company_id, employee_id=employee.id,
                in_event_id=punch.id, started_at=captured_ist,
                status="open", updated_at=captured_ist,
            ))
        else:
            current.out_event_id = punch.id
            current.ended_at = captured_ist
            current.status = "closed_pending_review" if current.status == "stale_pending_review" else "closed"
            current.updated_at = captured_ist

        receipt = models.OfflinePunchReceipt(
            company_id=company_id, device_id=device.device_id, event_id=event_id,
            employee_id=employee.id, event_type=event_type,
            captured_at=captured_ist, confidence=item.confidence,
            status="accepted", punch_event_id=punch.id,
        )
        db.add(receipt)
        try:
            db.commit()
        except IntegrityError:
            db.rollback()
            existing = db.query(models.OfflinePunchReceipt).filter(
                models.OfflinePunchReceipt.company_id == company_id,
                models.OfflinePunchReceipt.device_id == device.device_id,
                models.OfflinePunchReceipt.event_id == event_id,
            ).first()
            results.append({
                "event_id": event_id, "status": existing.status if existing else "pending_review",
                "reason": existing.reason if existing else "Concurrent sync; retry to retrieve final result.",
                "punch_event_id": existing.punch_event_id if existing else None,
                "duplicate": existing is not None,
            })
            continue

        work_date = attendance_work_date(db, captured_ist)
        refresh_daily_record(db, employee, work_date)
        results.append({
            "event_id": event_id, "status": "accepted", "event_type": event_type,
            "device_event_type": item.event_type,
            "punch_event_id": punch.id, "occurred_at": captured_ist.isoformat(sep=" "),
            "duplicate": False,
        })

    device.last_seen_at = datetime.utcnow()
    db.commit()
    return {
        "company_id": company_id,
        "device_id": device.device_id,
        "received_count": len(payload.events),
        "accepted_count": sum(1 for item in results if item["status"] == "accepted"),
        "review_count": sum(1 for item in results if item["status"] == "pending_review"),
        "results": results,
    }


@app.get("/api/admin/offline-sync/reviews")
def list_offline_sync_reviews(
    status: str = "pending_review",
    limit: int = 100,
    offset: int = 0,
    db: Session = Depends(get_db),
    admin=Depends(require_admin),
):
    """List company-scoped offline punches requiring administrator review."""
    if status not in {"pending_review", "accepted"}:
        raise HTTPException(status_code=422, detail="status must be pending_review or accepted.")
    limit = max(1, min(200, int(limit)))
    offset = max(0, int(offset))
    query = db.query(models.OfflinePunchReceipt).filter(
        models.OfflinePunchReceipt.company_id == admin.company_id,
        models.OfflinePunchReceipt.status == status,
    )
    total = query.count()
    rows = query.order_by(
        models.OfflinePunchReceipt.received_at.desc(),
        models.OfflinePunchReceipt.id.desc(),
    ).offset(offset).limit(limit).all()
    employee_ids = {row.employee_id for row in rows}
    employee_rows = db.query(models.Employee).filter(
        models.Employee.company_id == admin.company_id,
        models.Employee.id.in_(employee_ids or {-1}),
    ).all()
    employees = {employee.id: employee for employee in employee_rows}
    return {
        "total": total, "limit": limit, "offset": offset, "status": status,
        "events": [{
            "receipt_id": row.id,
            "event_id": row.event_id,
            "employee_id": row.employee_id,
            "employee_code": employees[row.employee_id].employee_code if row.employee_id in employees else None,
            "employee_name": employees[row.employee_id].full_name if row.employee_id in employees else None,
            "event_type": row.event_type,
            "captured_at": row.captured_at.isoformat(sep=" ") if row.captured_at else None,
            "received_at": row.received_at.isoformat(sep=" "),
            "confidence": row.confidence,
            "device_id": row.device_id,
            "reason": row.reason,
            "punch_event_id": row.punch_event_id,
        } for row in rows],
    }


@app.get("/api/terminal/offline-bundle")
def terminal_offline_bundle(db: Session = Depends(get_db), user=Depends(get_current_terminal)):
    """Return only the authenticated company's active recognition directory.

    The terminal must request this while online before an outage. This endpoint
    does not create punch grants and does not expose enrollment photographs.
    """
    company_id = int(user.company_id)
    company = db.query(models.Company).filter(models.Company.id == company_id).first()
    if company is None or not company.is_active:
        raise HTTPException(status_code=403, detail="Company workspace is unavailable.")

    employees = db.query(models.Employee).filter(
        models.Employee.company_id == company_id,
        models.Employee.is_active.is_(True),
    ).order_by(models.Employee.employee_code).all()
    template_rows = db.query(models.FaceTemplate, models.Employee).join(
        models.Employee, models.FaceTemplate.employee_id == models.Employee.id
    ).filter(
        models.FaceTemplate.company_id == company_id,
        models.Employee.company_id == company_id,
        models.Employee.is_active.is_(True),
        models.FaceTemplate.model_version == MODEL_VERSION,
    ).all()

    # Snapshot the latest server-side punch state so the Android terminal
    # can continue the IN/OUT sequence while temporarily offline.
    attendance_state = {}
    for employee in employees:
        last_event = db.query(models.PunchEvent).filter(
            models.PunchEvent.company_id == company_id,
            models.PunchEvent.employee_id == employee.id,
            models.PunchEvent.is_voided.is_(False),
        ).order_by(models.PunchEvent.occurred_at.desc(), models.PunchEvent.id.desc()).first()
        attendance_state[str(employee.id)] = {
            "last_event_type": last_event.event_type if last_event else None,
            "last_event_at": last_event.occurred_at.isoformat(sep=" ") if last_event else None,
        }

    templates = []
    for record, employee in template_rows:
        try:
            vector = json.loads(record.embedding_json)
            if not isinstance(vector, list) or len(vector) != 128:
                continue
            if not all(isinstance(value, (int, float)) and np.isfinite(value) for value in vector):
                continue
        except (TypeError, ValueError, json.JSONDecodeError):
            continue
        templates.append({
            "employee_id": employee.id,
            "embedding": vector,
        })

    cfg = db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
    shift_rules = db.query(models.ShiftRule).filter(
        models.ShiftRule.company_id == company_id,
        models.ShiftRule.is_active.is_(True),
    ).order_by(models.ShiftRule.is_default.desc(), models.ShiftRule.name).all()
    bundle = {
        "bundle_schema_version": 1,
        "company_id": company_id,
        "company_name": company.name,
        "generated_at": datetime.utcnow().isoformat() + "Z",
        "model_version": MODEL_VERSION,
        "similarity_threshold": SIMILARITY_THRESHOLD,
        "employees": [{
            "id": employee.id,
            "employee_code": employee.employee_code,
            "full_name": employee.full_name,
            "department_id": employee.department_id,
            "department_name": employee.department.name if employee.department else None,
            "created_at": employee.created_at.isoformat() if employee.created_at else None,
        } for employee in employees],
        "templates": templates,
        "attendance_state": attendance_state,
        "terminal_config": {
            "standard_required_hours": cfg.standard_required_hours,
            "night_required_hours": cfg.night_required_hours,
            "night_window_start": cfg.night_window_start.isoformat(),
            "night_window_end": cfg.night_window_end.isoformat(),
            "night_window_enabled": cfg.night_window_enabled,
            "ot_minimum_minutes": cfg.ot_minimum_minutes,
            "ot_half_hour_threshold": cfg.ot_half_hour_threshold,
            "attendance_day_start": cfg.attendance_day_start.isoformat(),
            "max_open_session_hours": cfg.max_open_session_hours,
            "punch_cooldown_minutes": cfg.punch_cooldown_minutes,
            "face_stability_seconds": cfg.face_stability_seconds,
            "recognition_consistent_frames": cfg.recognition_consistent_frames,
            "face_rearm_seconds": cfg.face_rearm_seconds,
            "manual_scan_button_enabled": cfg.manual_scan_button_enabled,
        },
        "shift_rules": [{
            "id": rule.id,
            "name": rule.name,
            "required_hours": rule.required_hours,
            "applies_from": rule.applies_from.isoformat() if rule.applies_from else None,
            "is_default": rule.is_default,
        } for rule in shift_rules],
        "employee_count": len(employees),
        "template_count": len(templates),
    }
    # Hash the exact response bytes. The Android client verifies these bytes
    # directly, avoiding cross-language JSON/float serialization differences.
    payload_bytes = json.dumps(
        bundle, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    ).encode("utf-8")
    content_checksum = hashlib.sha256(payload_bytes).hexdigest()
    return Response(
        content=payload_bytes,
        media_type="application/json",
        headers={"X-Content-SHA256": content_checksum},
    )


@app.post("/api/auth/login")
def admin_login(payload: AdminLoginPayload, request: Request, db: Session = Depends(get_db), background_tasks: BackgroundTasks = None):
    username = payload.username.strip()
    user = db.query(models.AdminUser).filter(models.AdminUser.username == username).first()
    now = datetime.utcnow()
    ip_address = request.client.host if request.client else None

    if user is None:
        db.add(models.PlatformUserEvent(username=username, event_type="login.failed", result="failure",
            reason="Unknown username or invalid credentials.", ip_address=ip_address, actor_role="system"))
        db.commit()
        raise HTTPException(status_code=401, detail="Incorrect username or password.")

    if user.locked_until and user.locked_until <= now:
        user.locked_at = None
        user.locked_until = None
        user.lock_reason = None
        db.add(models.PlatformUserEvent(user_id=user.id, company_id=user.company_id, username=user.username,
            role=user.role, event_type="account.unlocked", result="success",
            reason="Temporary account lock expired.", ip_address=ip_address, actor_username="system", actor_role="system"))

    if not user.is_active:
        db.add(models.PlatformUserEvent(user_id=user.id, company_id=user.company_id, username=user.username,
            role=user.role, event_type="login.failed", result="failure", reason="Account is deactivated.",
            ip_address=ip_address, actor_role="system"))
        db.commit()
        raise HTTPException(status_code=403, detail="This account has been deactivated. Contact your company administrator.")

    if user.locked_until and user.locked_until > now:
        db.add(models.PlatformUserEvent(user_id=user.id, company_id=user.company_id, username=user.username,
            role=user.role, event_type="login.failed", result="failure", reason="Account is temporarily locked.",
            ip_address=ip_address, actor_role="system"))
        db.commit()
        raise HTTPException(status_code=423, detail="This account is temporarily locked. Contact your company administrator.")

    if not verify_password(payload.password, user.password_hash):
        user.failed_login_attempts = int(user.failed_login_attempts or 0) + 1
        db.add(models.PlatformUserEvent(user_id=user.id, company_id=user.company_id, username=user.username,
            role=user.role, event_type="login.failed", result="failure", reason="Incorrect credentials.",
            ip_address=ip_address, actor_role="system"))
        db.commit()
        raise HTTPException(status_code=401, detail="Incorrect username or password.")

    company = db.get(models.Company, user.company_id)
    if company is None:
        db.add(models.PlatformUserEvent(user_id=user.id, company_id=user.company_id, username=user.username,
            role=user.role, event_type="login.failed", result="failure", reason="Company workspace not found.",
            ip_address=ip_address, actor_role="system"))
        db.commit()
        raise HTTPException(status_code=403, detail="Company workspace is unavailable.")

    if company.suspension_expires_at and company.suspension_expires_at <= now and not company.is_active:
        company.is_active = True
        db.add(models.CompanySuspensionHistory(company_id=company.id, company_name_snapshot=company.name,
            previous_status="suspended", new_status="active", action="suspension_expired",
            reason=company.suspension_reason or "Temporary company suspension expired.",
            actor_username="system", actor_role="system",
            suspension_expires_at=company.suspension_expires_at, is_automatic=True))
        _dev_audit(db, "system", "company.suspension_expired", "company", str(company.id),
            {"company_name": company.name})
        company.suspension_reason = None
        company.suspended_at = None
        company.suspended_by = None
        company.suspension_expires_at = None

    if not company.is_active:
        db.add(models.PlatformUserEvent(user_id=user.id, company_id=user.company_id, username=user.username,
            role=user.role, event_type="login.blocked_company_suspended", result="failure",
            reason=company.suspension_reason or "Company access is suspended.", ip_address=ip_address,
            actor_role="system"))
        db.commit()
        raise HTTPException(status_code=403, detail={"code": "company_suspended",
            "message": company.suspension_reason or "This company workspace is suspended. Contact AttendEase support."})

    if company.subscription_starts_at and company.subscription_starts_at > now:
        db.add(models.PlatformUserEvent(user_id=user.id, company_id=user.company_id, username=user.username,
            role=user.role, event_type="login.failed", result="failure", reason="Company subscription has not started yet.",
            ip_address=ip_address, actor_role="system"))
        db.commit()
        raise HTTPException(status_code=403, detail="This company's subscription has not started yet. Contact AttendEase support.")

    subscription_state = subscription_access_state(company, now)
    if subscription_state["status"] == "expired":
        db.add(models.PlatformUserEvent(user_id=user.id, company_id=user.company_id, username=user.username,
            role=user.role, event_type="login.blocked_subscription_expired", result="failure",
            reason="Subscription and seven-day grace period have ended.", ip_address=ip_address, actor_role="system"))
        db.commit()
        raise HTTPException(status_code=403, detail={
            "code": "subscription_expired",
            "message": "Your subscription and 7-day grace period have ended. Renew your subscription to continue.",
            "grace_ends_at": subscription_state["grace_ends_at"],
        })

    android_device = None
    if payload.client_type == "android_terminal":
        if user.role not in ("admin", "terminal"):
            raise HTTPException(status_code=403, detail="Use your company's authorized Admin account to sign in to the Android attendance app.")
        if not payload.device_id:
            raise HTTPException(status_code=422, detail="Android device identity is required.")
        db.info["company_id"] = user.company_id

        # Resolve the installation first. Older app versions registered the
        # same physical installation against a separate Terminal account.
        # Reuse that row only when it belongs to this company and its previous
        # owner is a legacy Terminal user; never transfer another Admin's
        # device or a device owned by a different company.
        android_device = db.query(models.TerminalDevice).filter(
            models.TerminalDevice.device_id == payload.device_id,
        ).first()
        if android_device is not None:
            if android_device.company_id != user.company_id:
                raise HTTPException(status_code=403, detail="This Android installation is already registered to another company.")
            if not android_device.is_active:
                raise HTTPException(status_code=403, detail="This Android terminal has been revoked by the company administrator.")
            if android_device.user_id != user.id:
                previous_owner = db.get(models.AdminUser, android_device.user_id)
                if user.role != "admin" or previous_owner is None or previous_owner.role != "terminal":
                    raise HTTPException(status_code=403, detail="This Android installation is already bound to another account. Ask your administrator to reset its device binding.")
                current_user_binding = db.query(models.TerminalDevice).filter(
                    models.TerminalDevice.user_id == user.id,
                    models.TerminalDevice.company_id == user.company_id,
                ).first()
                if current_user_binding is not None and current_user_binding.id != android_device.id:
                    raise HTTPException(status_code=403, detail="This company Admin account is already bound to another Android device.")
                android_device.user_id = user.id
                android_device.username = user.username
            android_device.device_name = (payload.device_name or android_device.device_name)[:160]
            android_device.last_seen_at = now
        else:
            # Preserve the one-installation-per-user rule when this user has
            # previously registered a different physical device.
            android_device = db.query(models.TerminalDevice).filter(
                models.TerminalDevice.user_id == user.id,
                models.TerminalDevice.company_id == user.company_id,
            ).first()
            if android_device is not None:
                if not android_device.is_active:
                    raise HTTPException(status_code=403, detail="This Android terminal has been revoked by the company administrator.")
                raise HTTPException(status_code=403, detail="This company account is already registered to another Android device. Ask your administrator to reset its device binding.")
            android_device = models.TerminalDevice(
                company_id=user.company_id,
                user_id=user.id,
                username=user.username,
                device_id=payload.device_id,
                device_name=(payload.device_name or "Android terminal")[:160],
                is_active=True,
                registered_at=now,
                last_seen_at=now,
            )
            db.add(android_device)

    # Shared Android attendance terminals are long-lived registered devices.
    # Their server-side session remains valid for ten years unless explicitly
    # revoked by an administrator, account-security action, or device revocation.
    # This avoids periodic refresh traffic and does not affect web-admin sessions.
    if payload.client_type == "android_terminal":
        ttl_hours = 87600
    elif user.role == "terminal":
        ttl_hours = max(1, int(os.getenv("ATTENDEASE_TERMINAL_TOKEN_TTL_HOURS", "720")))
    else:
        ttl_hours = max(1, int(os.getenv("ATTENDEASE_TOKEN_TTL_HOURS", "8")))
    session_id = secrets.token_urlsafe(32)
    expires_at = now + timedelta(hours=ttl_hours)
    user.failed_login_attempts = 0
    user.last_login_at = now
    user.last_activity_at = now
    db.add(models.UserSession(session_id=session_id, user_id=user.id, company_id=user.company_id,
        username=user.username, token_version=user.token_version, ip_address=ip_address,
        created_at=now, last_activity_at=now, expires_at=expires_at))
    db.add(models.PlatformUserEvent(user_id=user.id, company_id=user.company_id, username=user.username,
        role=user.role, event_type="login.succeeded", result="success", ip_address=ip_address,
        actor_username=user.username, actor_role=user.role))
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        if payload.client_type == "android_terminal":
            raise HTTPException(
                status_code=409,
                detail="This Android installation was registered by another login at the same time. Please retry.",
            )
        raise
    if user.role == "admin" and background_tasks is not None:
        background_tasks.add_task(
            _deliver_company_notification, int(user.company_id), "account_security",
            "Important account activity", f"Administrator account {user.username} signed in."
        )
    # Terminal access is long-lived to avoid routine sign-ins. It remains
    # immediately revocable because every request checks the server-side session
    # and active TerminalDevice record.
    jwt_ttl_hours = 87600 if payload.client_type == "android_terminal" else (8760 if user.role == "terminal" else ttl_hours)
    token = issue_token(
        user.username, user.role, user.company_id, session_id, user.token_version,
        ttl_hours=jwt_ttl_hours,
        client_type=payload.client_type if payload.client_type == "android_terminal" else None,
        device_id=payload.device_id if payload.client_type == "android_terminal" else None,
    )
    db.commit()
    response = {"access_token": token, "token_type": "bearer", "expires_in": ttl_hours * 3600,
                "username": user.username, "role": user.role, "company_id": user.company_id,
                "company_name": company.name, "force_password_reset": bool(user.force_password_reset),
                "subscription_status": subscription_state["status"],
                "grace_days_remaining": subscription_state["grace_days_remaining"],
                "grace_ends_at": subscription_state["grace_ends_at"]}
    if android_device is not None:
        response["device_registered"] = True
        response["device_name"] = android_device.device_name
    return response


@app.get("/api/auth/subscription-status")
def get_subscription_status(user=Depends(get_current_session_user), db: Session = Depends(get_db)):
    """Return the current company's subscription state for already-authenticated sessions."""
    company = db.get(models.Company, user.company_id)
    if company is None:
        raise HTTPException(status_code=404, detail="Company not found.")
    state = subscription_access_state(company)
    return {
        "status": state["status"],
        "grace_days_remaining": state["grace_days_remaining"],
        "grace_ends_at": state["grace_ends_at"],
        "subscription_starts_at": company.subscription_starts_at.isoformat() if company.subscription_starts_at else None,
        "subscription_expires_at": company.subscription_expires_at.isoformat() if company.subscription_expires_at else None,
    }


@app.post("/api/auth/logout")
def admin_logout(user=Depends(get_current_session_user), db: Session = Depends(get_db)):
    session_id = db.info.pop("current_session_id", None)
    if session_id:
        session = db.query(models.UserSession).filter(models.UserSession.session_id == session_id,
            models.UserSession.user_id == user.id, models.UserSession.revoked_at.is_(None)).first()
        if session:
            session.revoked_at = datetime.utcnow()
            session.revoked_by = user.username
            session.revocation_reason = "User signed out."
    db.add(models.PlatformUserEvent(user_id=user.id, company_id=user.company_id, username=user.username,
        role=user.role, event_type="logout", result="success", actor_username=user.username, actor_role=user.role))
    db.commit()
    return {"message": "Signed out."}


class CompanyProfileUpdatePayload(BaseModel):
    name: str = Field(min_length=2, max_length=160)
    contact_number: str | None = Field(default=None, max_length=30)
    address: str | None = Field(default=None, max_length=500)
    gstin: str | None = Field(default=None, max_length=15)


@app.get("/api/admin/company-profile")
def read_company_profile(user=Depends(require_admin), db: Session = Depends(get_db)):
    company = db.query(models.Company).filter(
        models.Company.id == user.company_id
    ).first()
    if company is None:
        raise HTTPException(status_code=404, detail="Company profile not found.")
    return {
        "name": company.name,
        "username": user.username,
        "email": company.email,
        "contact_number": company.contact_number,
        "address": company.address,
        "gstin": company.gstin,
        "created_at": company.created_at.isoformat() if company.created_at else None,
    }


@app.patch("/api/admin/company-profile")
def update_company_profile(
    payload: CompanyProfileUpdatePayload,
    user=Depends(require_admin),
    db: Session = Depends(get_db),
):
    company = db.query(models.Company).filter(
        models.Company.id == user.company_id
    ).with_for_update().first()
    if company is None:
        raise HTTPException(status_code=404, detail="Company profile not found.")

    name = payload.name.strip()
    contact_number = (payload.contact_number or "").strip() or None
    address = (payload.address or "").strip() or None
    gstin = (payload.gstin or "").strip().upper() or None

    if len(name) < 2:
        raise HTTPException(status_code=422, detail="Company name must contain at least 2 characters.")
    if contact_number and len(contact_number) < 7:
        raise HTTPException(status_code=422, detail="Enter a valid contact number.")
    if gstin and not re.fullmatch(r"[0-9A-Z]{15}", gstin):
        raise HTTPException(status_code=422, detail="GSTIN must contain exactly 15 letters and numbers.")

    company.name = name
    company.contact_number = contact_number
    company.address = address
    company.gstin = gstin
    db.query(models.AdminUser).filter(
        models.AdminUser.company_id == company.id
    ).update({models.AdminUser.company_name: name}, synchronize_session=False)
    _audit(
        db, user.username, "company.profile_updated", "company", str(company.id),
        "Company profile updated",
        {"updated_fields": ["name", "contact_number", "address", "gstin"]},
    )
    db.commit()
    db.refresh(company)
    return {
        "message": "Company profile updated successfully.",
        "name": company.name,
        "username": user.username,
        "email": company.email,
        "contact_number": company.contact_number,
        "address": company.address,
        "gstin": company.gstin,
        "created_at": company.created_at.isoformat() if company.created_at else None,
    }


class ChangePasswordPayload(BaseModel):
    current_password: str = Field(min_length=1, max_length=200)
    new_password: str = Field(min_length=12, max_length=200)


@app.post("/api/auth/change-password")
def change_own_password(payload: ChangePasswordPayload, user=Depends(get_current_admin), db: Session = Depends(get_db)):
    if not verify_password(payload.current_password, user.password_hash):
        raise HTTPException(status_code=401, detail="Current password is incorrect.")
    try:
        user.password_hash = hash_password(payload.new_password)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    user.force_password_reset = False
    user.password_reset_requested_at = None
    user.token_version = int(user.token_version or 0) + 1
    now = datetime.utcnow()
    db.query(models.UserSession).filter(models.UserSession.user_id == user.id,
        models.UserSession.revoked_at.is_(None)).update({models.UserSession.revoked_at: now,
        models.UserSession.revoked_by: "system", models.UserSession.revocation_reason: "Password changed; reauthentication required."},
        synchronize_session=False)
    db.add(models.PlatformUserEvent(user_id=user.id, company_id=user.company_id, username=user.username,
        role=user.role, event_type="password.reset_completed", result="success",
        reason="Password changed successfully.", actor_username=user.username, actor_role=user.role))
    db.commit()
    return {"message": "Password changed. Sign in again with your new password."}


@app.get("/api/auth/me")
def admin_me(user=Depends(get_current_session_user), db: Session = Depends(get_db)):
    company = db.query(models.Company).filter(models.Company.id == user.company_id).first()
    return {"username": user.username, "role": user.role, "company_id": user.company_id,
            "company_name": company.name if company else user.company_name,
            "force_password_reset": bool(user.force_password_reset)}


@app.post("/api/auth/terminal/renew")
def renew_terminal_session(user=Depends(get_current_terminal), db: Session = Depends(get_db)):
    """Silently extend a registered terminal session when it reconnects online."""
    session_id = db.info.pop("current_session_id", None)
    if not session_id:
        raise HTTPException(status_code=401, detail="Terminal session cannot be renewed. Sign in again.")
    session = db.query(models.UserSession).filter(
        models.UserSession.session_id == session_id,
        models.UserSession.user_id == user.id,
        models.UserSession.company_id == user.company_id,
        models.UserSession.revoked_at.is_(None),
    ).first()
    device = db.query(models.TerminalDevice).filter(
        models.TerminalDevice.user_id == user.id,
        models.TerminalDevice.company_id == user.company_id,
        models.TerminalDevice.is_active.is_(True),
    ).first()
    if session is None or device is None:
        raise HTTPException(status_code=401, detail="This terminal is no longer registered. Sign in again.")
    company = db.get(models.Company, user.company_id)
    if company is None or not company.is_active:
        raise HTTPException(status_code=403, detail="Company workspace is unavailable.")
    now = datetime.utcnow()
    if company.subscription_starts_at and company.subscription_starts_at > now:
        raise HTTPException(status_code=403, detail="This company subscription has not started yet.")
    if company.subscription_expires_at and company.subscription_expires_at <= now:
        raise HTTPException(status_code=403, detail="This company subscription has expired.")
    ttl_hours = 87600
    session.expires_at = now + timedelta(hours=ttl_hours)
    session.last_activity_at = now
    device.last_seen_at = now
    token = issue_token(
        user.username, user.role, user.company_id, session.session_id, user.token_version,
        ttl_hours=ttl_hours, client_type="android_terminal", device_id=device.device_id,
    )
    db.commit()
    return {"access_token": token, "token_type": "bearer", "expires_in": ttl_hours * 3600,
            "username": user.username, "company_id": user.company_id,
            "company_name": company.name}



def _audit(db: Session, actor: str, action: str, entity_type: str,
           entity_id: str | None, reason: str | None, details: dict | None = None):
    db.add(models.AuditLog(
        actor_username=actor, action=action, entity_type=entity_type,
        entity_id=entity_id, reason=reason,
        details=_json.dumps(details, ensure_ascii=False) if details else None,
    ))


@app.get("/api/admin/terminal-sessions")
def admin_terminal_sessions(db: Session = Depends(get_db), admin=Depends(require_admin)):
    """List terminal login sessions in the signed-in Admin's company."""
    now = datetime.utcnow()
    rows = db.query(models.UserSession, models.AdminUser).join(
        models.AdminUser, models.AdminUser.id == models.UserSession.user_id
    ).filter(
        models.UserSession.company_id == admin.company_id,
        models.AdminUser.company_id == admin.company_id,
        models.AdminUser.role == "terminal",
    ).order_by(models.UserSession.created_at.desc()).limit(250).all()
    return {"sessions": [{
        "session_id": session.session_id, "user_id": user.id, "username": user.username,
        "company_id": user.company_id, "is_active": bool(user.is_active),
        "created_at": session.created_at.isoformat() if session.created_at else None,
        "last_activity_at": session.last_activity_at.isoformat() if session.last_activity_at else None,
        "expires_at": session.expires_at.isoformat() if session.expires_at else None,
        "ip_address": session.ip_address,
        "status": "Revoked" if session.revoked_at else ("Expired" if session.expires_at <= now else "Active"),
        "revoked_at": session.revoked_at.isoformat() if session.revoked_at else None,
    } for session, user in rows]}


@app.post("/api/admin/terminal-sessions/{session_id}/renew")
def admin_renew_terminal_session(session_id: str, db: Session = Depends(get_db), admin=Depends(require_admin)):
    now = datetime.utcnow()
    row = db.query(models.UserSession, models.AdminUser).join(
        models.AdminUser, models.AdminUser.id == models.UserSession.user_id
    ).filter(
        models.UserSession.session_id == session_id,
        models.UserSession.company_id == admin.company_id,
        models.AdminUser.company_id == admin.company_id,
        models.AdminUser.role == "terminal",
        models.AdminUser.is_active.is_(True),
    ).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Terminal session not found in this company.")
    session, user = row
    if session.revoked_at is not None:
        raise HTTPException(status_code=409, detail="This terminal session was revoked. The terminal must sign in again.")
    session.expires_at = now + timedelta(days=30)
    _audit(db, admin.username, "terminal_session.renewed", "user_session", session.session_id,
        "Terminal access renewed by company administrator.", {"username": user.username, "expires_at": session.expires_at.isoformat()})
    db.commit()
    return {"message": f"Terminal session for {user.username} renewed for 30 days.", "expires_at": session.expires_at.isoformat()}


@app.post("/api/admin/terminal-sessions/{session_id}/revoke")
def admin_revoke_terminal_session(session_id: str, db: Session = Depends(get_db), admin=Depends(require_admin)):
    row = db.query(models.UserSession, models.AdminUser).join(
        models.AdminUser, models.AdminUser.id == models.UserSession.user_id
    ).filter(
        models.UserSession.session_id == session_id,
        models.UserSession.company_id == admin.company_id,
        models.AdminUser.company_id == admin.company_id,
        models.AdminUser.role == "terminal",
    ).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Terminal session not found in this company.")
    session, user = row
    if session.revoked_at is not None:
        return {"message": "Terminal session is already revoked."}
    session.revoked_at = datetime.utcnow()
    session.revoked_by = admin.username
    session.revocation_reason = "Revoked by company administrator."
    _audit(db, admin.username, "terminal_session.revoked", "user_session", session.session_id,
        session.revocation_reason, {"username": user.username})
    db.commit()
    return {"message": f"Terminal session for {user.username} revoked."}


@app.post("/api/admin/terminal-sessions/renew-all")
def admin_renew_all_terminal_sessions(db: Session = Depends(get_db), admin=Depends(require_admin)):
    now = datetime.utcnow()
    rows = db.query(models.UserSession, models.AdminUser).join(
        models.AdminUser, models.AdminUser.id == models.UserSession.user_id
    ).filter(
        models.UserSession.company_id == admin.company_id,
        models.AdminUser.company_id == admin.company_id,
        models.AdminUser.role == "terminal",
        models.AdminUser.is_active.is_(True),
        models.UserSession.revoked_at.is_(None),
    ).all()
    expiry = now + timedelta(days=30)
    for session, user in rows:
        session.expires_at = expiry
    _audit(db, admin.username, "terminal_sessions.renewed_all", "company", str(admin.company_id),
        "All non-revoked terminal sessions renewed for 30 days.", {"renewed_count": len(rows), "expires_at": expiry.isoformat()})
    db.commit()
    return {"message": f"Renewed {len(rows)} terminal session(s) for 30 days.", "renewed_count": len(rows), "expires_at": expiry.isoformat()}


@app.get("/api/admin/testing/punches")
def list_testing_punches(
    year: int, month: int, db: Session = Depends(get_db), user=Depends(require_admin)
):
    if year < 2000 or year > 2100 or month < 1 or month > 12:
        raise HTTPException(status_code=422, detail="Provide a valid year and month")
    from calendar import monthrange
    start = _datetime(year, month, 1)
    end = _datetime(year, month, monthrange(year, month)[1], 23, 59, 59)
    rows = db.query(models.PunchEvent, models.Employee).join(
        models.Employee, models.Employee.id == models.PunchEvent.employee_id
    ).filter(
        models.PunchEvent.company_id == user.company_id,
        models.Employee.company_id == user.company_id,
        models.PunchEvent.source == "testing",
        models.PunchEvent.occurred_at >= start,
        models.PunchEvent.occurred_at <= end,
    ).order_by(models.PunchEvent.occurred_at.desc()).all()
    return [{"id": e.id, "employee_id": emp.id, "employee_code": emp.employee_code,
             "full_name": emp.full_name, "event_type": e.event_type,
             "occurred_at": e.occurred_at.isoformat(sep=" ", timespec="seconds")}
            for e, emp in rows]


@app.get("/api/admin/terminal-devices")
def admin_list_terminal_devices(db: Session = Depends(get_db), admin=Depends(require_admin)):
    rows = db.query(models.TerminalDevice).filter(
        models.TerminalDevice.company_id == admin.company_id
    ).order_by(models.TerminalDevice.registered_at.desc()).all()
    return [{
        "id": row.id, "username": row.username, "device_name": row.device_name,
        "is_active": row.is_active, "registered_at": row.registered_at.isoformat() if row.registered_at else None,
        "last_seen_at": row.last_seen_at.isoformat() if row.last_seen_at else None,
    } for row in rows]


@app.post("/api/admin/terminal-devices/{device_record_id}/revoke")
def admin_revoke_terminal_device(device_record_id: int, db: Session = Depends(get_db), admin=Depends(require_admin)):
    row = db.query(models.TerminalDevice).filter(
        models.TerminalDevice.id == device_record_id,
        models.TerminalDevice.company_id == admin.company_id,
    ).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Registered Android terminal not found.")
    row.is_active = False
    row.revoked_at = datetime.utcnow()
    _audit(db, admin.username, "terminal_device.revoked", "terminal_device", str(row.id),
           "Android terminal access revoked", {"username": row.username, "device_name": row.device_name})
    db.commit()
    return {"message": "Android terminal access revoked.", "device_id": row.id}


@app.post("/api/admin/terminal-devices/{device_record_id}/reset-binding")
def admin_reset_terminal_device_binding(device_record_id: int, db: Session = Depends(get_db), admin=Depends(require_admin)):
    row = db.query(models.TerminalDevice).filter(
        models.TerminalDevice.id == device_record_id,
        models.TerminalDevice.company_id == admin.company_id,
    ).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Registered Android terminal not found.")
    username = row.username
    db.delete(row)
    _audit(db, admin.username, "terminal_device.binding_reset", "terminal_device", str(device_record_id),
           "Android terminal device binding reset", {"username": username})
    db.commit()
    return {"message": "Device binding reset. The Terminal account can now register a replacement device."}


@app.post("/api/admin/testing/punches", status_code=201)
def create_testing_punch(
    payload: TestingPunchPayload, db: Session = Depends(get_db), user=Depends(require_admin)
):
    employee = db.query(models.Employee).filter(
        models.Employee.id == payload.employee_id,
        models.Employee.company_id == user.company_id,
    ).first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Employee not found")
    stamp = payload.occurred_at
    if stamp.tzinfo is not None:
        stamp = stamp.replace(tzinfo=None)
    event = models.PunchEvent(employee_id=employee.id, event_type=payload.event_type,
                              occurred_at=stamp, source="testing", confidence=None)
    db.add(event)
    _audit(db, user.username, "testing.punch_created", "punch_event", None,
           "Temporary testing punch", {"employee_id": employee.id,
           "event_type": payload.event_type, "occurred_at": stamp.isoformat(sep=" ")})
    db.commit()
    db.refresh(event)
    from .session_service import get_or_reconcile_session
    settings = db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
    get_or_reconcile_session(db, employee, settings, now_ist_naive())
    db.commit()
    refresh_daily_record(db, employee, attendance_work_date(db, stamp))
    return {"id": event.id, "employee_id": employee.id, "employee_code": employee.employee_code,
            "full_name": employee.full_name, "event_type": event.event_type,
            "occurred_at": event.occurred_at.isoformat(sep=" ", timespec="seconds"),
            "source": "testing"}


@app.post("/api/admin/testing/punches/bulk", status_code=201)
def create_testing_punches_bulk(payload: TestingPunchBulkPayload, db: Session = Depends(get_db), user=Depends(require_admin)):
    employee = db.query(models.Employee).filter(
        models.Employee.id == payload.employee_id,
        models.Employee.company_id == user.company_id,
        models.Employee.is_active.is_(True),
    ).first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Active employee not found")
    records = []
    for index, row in enumerate(payload.rows, start=1):
        try:
            event_type = str(row.get("event_type", "")).upper().strip()
            occurred_at = _datetime.fromisoformat(str(row.get("occurred_at", "")))
            if event_type not in {"IN", "OUT"}:
                raise ValueError("Event must be IN or OUT")
        except Exception as exc:
            raise HTTPException(status_code=422, detail=f"Row {index}: provide a valid ISO date/time and IN or OUT event") from exc
        records.append(models.PunchEvent(employee_id=employee.id, event_type=event_type, occurred_at=occurred_at, source="testing"))
    db.add_all(records)
    _audit(db, user.username, "testing.punches_bulk_created", "employee", str(employee.id), "Bulk test vector imported", {"count": len(records)})
    db.commit()
    from .session_service import get_or_reconcile_session
    settings = db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
    get_or_reconcile_session(db, employee, settings, now_ist_naive())
    db.commit()
    return {"created_count": len(records), "message": f"Created {len(records)} testing punches."}


@app.delete("/api/admin/testing/punches/{event_id}")
def delete_testing_punch(
    event_id: int, db: Session = Depends(get_db), user=Depends(require_admin)
):
    event = db.query(models.PunchEvent).filter(
        models.PunchEvent.id == event_id,
        models.PunchEvent.company_id == user.company_id,
        models.PunchEvent.source == "testing",
    ).first()
    if event is None:
        raise HTTPException(status_code=404, detail="Testing punch not found")
    employee = db.query(models.Employee).filter(
        models.Employee.id == event.employee_id,
        models.Employee.company_id == user.company_id,
    ).first()
    work_date = attendance_work_date(db, event.occurred_at)
    before = {"employee_id": event.employee_id, "event_type": event.event_type,
              "occurred_at": event.occurred_at.isoformat(sep=" ")}
    related_sessions = db.query(models.AttendanceSession).filter(
        (models.AttendanceSession.in_event_id == event_id) |
        (models.AttendanceSession.out_event_id == event_id)
    ).all()
    for related in related_sessions:
        if related.in_event_id == event_id:
            related.status = "void"
            related.resolved_by = user.username
            related.resolved_at = now_ist_naive()
            related.resolution_reason = "Testing IN punch was deleted from the Testing page."
        elif related.out_event_id == event_id:
            related.out_event_id = None
            related.ended_at = None
            related.status = "open"
    db.delete(event)
    _audit(db, user.username, "testing.punch_deleted", "punch_event", str(event_id),
           "Temporary testing punch removed", before)
    db.commit()
    if employee:
        settings = db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
        from .session_service import get_or_reconcile_session
        get_or_reconcile_session(db, employee, settings, now_ist_naive())
        db.commit()
        refresh_daily_record(db, employee, work_date)
    return {"message": "Testing punch deleted"}


@app.get("/api/admin/audit")
def list_audit_logs(
    limit: int = 100, db: Session = Depends(get_db), user=Depends(require_admin)
):
    rows = db.query(models.AuditLog).order_by(
        models.AuditLog.created_at.desc(), models.AuditLog.id.desc()
    ).limit(min(max(limit, 1), 500)).all()
    return [{
        "id": x.id, "actor_username": x.actor_username, "action": x.action,
        "entity_type": x.entity_type, "entity_id": x.entity_id,
        "reason": x.reason, "details": x.details,
        "created_at": x.created_at.isoformat(sep=" ", timespec="seconds"),
    } for x in rows]


@app.get("/api/admin/attendance/pending-punches")
def list_pending_attendance_punches(db: Session = Depends(get_db), user=Depends(require_admin), background_tasks: BackgroundTasks = None):
    rows = db.query(
        models.PendingAttendancePunch, models.Employee, models.AttendanceSession
    ).join(
        models.Employee, models.Employee.id == models.PendingAttendancePunch.employee_id
    ).join(
        models.AttendanceSession, models.AttendanceSession.id == models.PendingAttendancePunch.session_id
    ).filter(
        models.PendingAttendancePunch.status == "pending_admin_review"
    ).order_by(models.PendingAttendancePunch.captured_at.asc()).all()
    for pending, employee, _session in rows:
        if background_tasks is not None:
            background_tasks.add_task(
            _deliver_company_notification, int(user.company_id), "attendance_issue",
            "Attendance requires attention",
            f"{employee.full_name} ({employee.employee_code}) has a punch awaiting administrator review."
        )
    return {
        "count": len(rows),
        "pending_punches": [{
            "id": pending.id,
            "employee_id": employee.id,
            "employee_code": employee.employee_code,
            "full_name": employee.full_name,
            "captured_at": pending.captured_at.isoformat(sep=" "),
            "confidence": pending.confidence,
            "source": pending.source,
            "session_id": session.id,
            "session_started_at": session.started_at.isoformat(sep=" ", timespec="seconds"),
            "session_age_hours": round((pending.captured_at - session.started_at).total_seconds() / 3600, 2),
        } for pending, employee, session in rows],
    }


@app.get("/api/admin/attendance/offline-punch-reviews")
def list_offline_punch_reviews(db: Session = Depends(get_db), user=Depends(require_admin)):
    """Return only the next chronological Android event that can resolve an active session.

    Older queued events must never be attached to a newer session. Once the first
    event is approved, the next eligible receipt becomes visible on refresh.
    """
    employees = db.query(models.Employee).filter(
        models.Employee.company_id == user.company_id,
        models.Employee.is_active.is_(True),
    ).all()
    now = now_ist_naive()
    offline_punches = []

    for employee in employees:
        session = db.query(models.AttendanceSession).filter(
            models.AttendanceSession.company_id == user.company_id,
            models.AttendanceSession.employee_id == employee.id,
            models.AttendanceSession.status.in_(["open", "stale_pending_review"]),
        ).order_by(models.AttendanceSession.started_at.desc()).first()
        if session is None:
            continue

        # A scan captured before this IN belongs to an older attendance state.
        # Never display it as the punch that closes this session.
        candidates = db.query(models.OfflinePunchReceipt).filter(
            models.OfflinePunchReceipt.company_id == user.company_id,
            models.OfflinePunchReceipt.employee_id == employee.id,
            models.OfflinePunchReceipt.status == "pending_review",
            models.OfflinePunchReceipt.captured_at.is_not(None),
            models.OfflinePunchReceipt.captured_at > session.started_at,
        ).order_by(
            models.OfflinePunchReceipt.captured_at.asc(),
            models.OfflinePunchReceipt.id.asc(),
        ).all()
        if not candidates:
            continue

        receipt = candidates[0]
        offline_punches.append({
            "id": receipt.id,
            "employee_id": employee.id,
            "employee_code": employee.employee_code,
            "full_name": employee.full_name,
            "event_type": receipt.event_type,
            "captured_at": receipt.captured_at.isoformat(sep=" "),
            "confidence": receipt.confidence,
            "reason": receipt.reason,
            "received_at": receipt.received_at.isoformat(sep=" "),
            "session_id": session.id,
            "session_started_at": session.started_at.isoformat(sep=" ", timespec="seconds"),
            "session_age_hours": round(
                (receipt.captured_at - session.started_at).total_seconds() / 3600, 2
            ),
            "additional_pending_count": max(0, len(candidates) - 1),
        })

    offline_punches.sort(key=lambda row: (row["captured_at"], row["employee_id"]))
    return {"count": len(offline_punches), "offline_punches": offline_punches}


@app.post("/api/admin/attendance/offline-punch-reviews/{receipt_id}/resolve")
def resolve_offline_punch_review(
    receipt_id: int,
    payload: PendingPunchResolutionPayload,
    db: Session = Depends(get_db),
    user=Depends(require_admin),
):
    """Resolve the next chronological Android scan against its actual prior session."""
    receipt = db.query(models.OfflinePunchReceipt).filter(
        models.OfflinePunchReceipt.id == receipt_id,
        models.OfflinePunchReceipt.company_id == user.company_id,
    ).with_for_update().first()
    if receipt is None or receipt.status != "pending_review":
        raise HTTPException(status_code=404, detail="Android punch was not found or has already been resolved.")
    if receipt.captured_at is None:
        raise HTTPException(status_code=409, detail="This Android punch has no captured timestamp and requires manual attendance correction.")

    employee = db.query(models.Employee).filter(
        models.Employee.id == receipt.employee_id,
        models.Employee.company_id == user.company_id,
        models.Employee.is_active.is_(True),
    ).with_for_update().first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Active employee not found.")

    # Lock the currently active session and require the selected receipt to be
    # the first pending scan captured after that session's IN.
    session = db.query(models.AttendanceSession).filter(
        models.AttendanceSession.company_id == user.company_id,
        models.AttendanceSession.employee_id == employee.id,
        models.AttendanceSession.status.in_(["open", "stale_pending_review"]),
        models.AttendanceSession.started_at < receipt.captured_at,
    ).order_by(models.AttendanceSession.started_at.desc()).with_for_update().first()
    if session is None:
        raise HTTPException(status_code=409, detail="No earlier open attendance session matches this Android scan. It may be an old queued event.")
    first_pending = db.query(models.OfflinePunchReceipt).filter(
        models.OfflinePunchReceipt.company_id == user.company_id,
        models.OfflinePunchReceipt.employee_id == employee.id,
        models.OfflinePunchReceipt.status == "pending_review",
        models.OfflinePunchReceipt.captured_at.is_not(None),
        models.OfflinePunchReceipt.captured_at > session.started_at,
    ).order_by(
        models.OfflinePunchReceipt.captured_at.asc(),
        models.OfflinePunchReceipt.id.asc(),
    ).first()
    if first_pending is None or first_pending.id != receipt.id:
        raise HTTPException(status_code=409, detail="Please review the earliest pending Android scan first. Refresh the page and try again.")

    reason = payload.reason.strip()
    if len(reason) < 5:
        raise HTTPException(status_code=422, detail="A meaningful approval reason of at least 5 characters is required.")
    now = now_ist_naive()
    captured_at = receipt.captured_at
    if captured_at > now + timedelta(minutes=5):
        raise HTTPException(status_code=422, detail="Captured punch time is in the future.")

    previous_out = None
    new_in = None

    if payload.action == "close_previous_and_start_new":
        if payload.previous_out_at is None:
            raise HTTPException(status_code=422, detail="Enter the actual missing OUT date and time.")
        previous_out = payload.previous_out_at
        if previous_out.tzinfo is not None:
            previous_out = previous_out.astimezone(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)
        if previous_out < session.started_at:
            raise HTTPException(status_code=422, detail="The missing OUT cannot be earlier than the original IN.")
        if previous_out >= captured_at:
            raise HTTPException(status_code=422, detail="The previous session's OUT must be earlier than the captured new-day punch.")

        correction_out = models.PunchEvent(
            company_id=user.company_id, employee_id=employee.id, event_type="OUT",
            occurred_at=previous_out, source="admin_android_pending_out", confidence=None,
        )
        db.add(correction_out)
        db.flush()
        session.out_event_id = correction_out.id
        session.ended_at = previous_out
        session.status = "resolved"
        session.resolved_by = user.username
        session.resolved_at = now
        session.resolution_reason = reason
        session.updated_at = now
        db.flush()

        # Regardless of the stale device's local IN/OUT toggle, the first scan
        # after an unresolved old session is the employee's new-day arrival.
        new_in = models.PunchEvent(
            company_id=user.company_id, employee_id=employee.id, event_type="IN",
            occurred_at=captured_at, source="admin_android_pending_in",
            confidence=receipt.confidence,
        )
        db.add(new_in)
        db.flush()
        db.add(models.AttendanceSession(
            company_id=user.company_id, employee_id=employee.id, in_event_id=new_in.id,
            started_at=captured_at, status="open", updated_at=now,
        ))
        receipt.punch_event_id = new_in.id
        action_details = {
            "action": payload.action, "previous_out_event_id": correction_out.id,
            "previous_out_at": previous_out.isoformat(sep=" "),
            "new_in_event_id": new_in.id, "new_in_at": captured_at.isoformat(sep=" "),
        }
    elif payload.action == "use_pending_as_previous_out":
        if receipt.event_type != "OUT":
            raise HTTPException(status_code=422, detail="Only an Android OUT scan can be used directly as the previous session's OUT.")
        captured_out = models.PunchEvent(
            company_id=user.company_id, employee_id=employee.id, event_type="OUT",
            occurred_at=captured_at, source="admin_android_pending_out",
            confidence=receipt.confidence,
        )
        db.add(captured_out)
        db.flush()
        session.out_event_id = captured_out.id
        session.ended_at = captured_at
        session.status = "resolved"
        session.resolved_by = user.username
        session.resolved_at = now
        session.resolution_reason = reason
        session.updated_at = now
        receipt.punch_event_id = captured_out.id
        action_details = {
            "action": payload.action, "out_event_id": captured_out.id,
            "out_at": captured_at.isoformat(sep=" "),
        }
    else:
        raise HTTPException(status_code=422, detail="Unsupported Android punch review action.")

    receipt.status = "accepted"
    receipt.reason = reason
    _audit(
        db, user.username, "attendance.android_punch_resolved",
        "offline_punch_receipt", str(receipt.id), reason,
        {"employee_id": employee.id, "event_type": receipt.event_type,
         "captured_at": captured_at.isoformat(sep=" "), "device_id": receipt.device_id,
         **action_details},
    )
    db.commit()

    work_dates = {attendance_work_date(db, session.started_at), attendance_work_date(db, captured_at)}
    if previous_out is not None:
        work_dates.add(attendance_work_date(db, previous_out))
    for work_date in work_dates:
        refresh_daily_record(db, employee, work_date)

    return {
        "message": "Android punch review resolved.",
        "receipt_id": receipt.id,
        "action": payload.action,
        "captured_at": captured_at.isoformat(sep=" "),
        "previous_out_at": previous_out.isoformat(sep=" ") if previous_out else captured_at.isoformat(sep=" "),
        "new_in_at": new_in.occurred_at.isoformat(sep=" ") if new_in else None,
    }


@app.post("/api/admin/attendance/pending-punches/{pending_punch_id}/resolve")
def resolve_pending_attendance_punch(
    pending_punch_id: int, payload: PendingPunchResolutionPayload,
    db: Session = Depends(get_db), user=Depends(require_admin)
):
    pending = db.query(models.PendingAttendancePunch).filter(
        models.PendingAttendancePunch.id == pending_punch_id
    ).with_for_update().first()
    if pending is None or pending.status != "pending_admin_review":
        raise HTTPException(status_code=404, detail="Pending punch was not found or has already been resolved.")
    session = db.query(models.AttendanceSession).filter(
        models.AttendanceSession.id == pending.session_id
    ).with_for_update().first()
    employee = db.query(models.Employee).filter(
        models.Employee.id == pending.employee_id,
        models.Employee.company_id == user.company_id,
    ).first()
    in_event = db.get(models.PunchEvent, session.in_event_id) if session else None
    if session is None or employee is None or in_event is None or session.status != "stale_pending_review":
        raise HTTPException(status_code=409, detail="The stale session associated with this pending punch is no longer available.")

    reason = payload.reason.strip()
    if len(reason) < 5:
        raise HTTPException(status_code=422, detail="A meaningful approval reason is required.")
    now = now_ist_naive()
    captured_at = pending.captured_at
    previous_out = None
    new_in = None

    if payload.action == "close_previous_and_start_new":
        if payload.previous_out_at is None:
            raise HTTPException(status_code=422, detail="Enter the actual missing OUT date and time.")
        previous_out = payload.previous_out_at
        if previous_out.tzinfo is not None:
            previous_out = previous_out.astimezone(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)
        if previous_out < session.started_at:
            raise HTTPException(status_code=422, detail="The missing OUT cannot be earlier than the original IN.")
        if previous_out >= captured_at:
            raise HTTPException(status_code=422, detail="The previous session's OUT must be earlier than the captured next-day punch.")

        correction_out = models.PunchEvent(
            employee_id=employee.id, event_type="OUT", occurred_at=previous_out,
            source="admin_pending_approval", confidence=None,
        )
        db.add(correction_out)
        db.flush()
        session.out_event_id = correction_out.id
        session.ended_at = previous_out
        session.status = "resolved"
        session.resolved_by = user.username
        session.resolved_at = now
        session.resolution_reason = reason
        session.updated_at = now
        # Flush the old session's resolved state before creating the next
        # open session to satisfy the one-active-session partial unique index.
        db.flush()

        new_in = models.PunchEvent(
            employee_id=employee.id, event_type="IN", occurred_at=captured_at,
            source="admin_approved_pending_in", confidence=pending.confidence,
        )
        db.add(new_in)
        db.flush()
        db.add(models.AttendanceSession(
            employee_id=employee.id, in_event_id=new_in.id,
            started_at=captured_at, status="open", updated_at=now,
        ))
        pending.previous_out_event_id = correction_out.id
        pending.new_in_event_id = new_in.id
        pending.resolved_action = payload.action
        resolution_details = {
            "action": payload.action,
            "previous_out_event_id": correction_out.id,
            "previous_out_at": previous_out.isoformat(sep=" "),
            "new_in_event_id": new_in.id,
            "new_in_at": captured_at.isoformat(sep=" "),
        }
    else:
        captured_out = models.PunchEvent(
            employee_id=employee.id, event_type="OUT", occurred_at=captured_at,
            source="admin_approved_pending_out", confidence=pending.confidence,
        )
        db.add(captured_out)
        db.flush()
        session.out_event_id = captured_out.id
        session.ended_at = captured_at
        session.status = "resolved"
        session.resolved_by = user.username
        session.resolved_at = now
        session.resolution_reason = reason
        session.updated_at = now
        pending.previous_out_event_id = captured_out.id
        pending.resolved_action = payload.action
        resolution_details = {
            "action": payload.action,
            "out_event_id": captured_out.id,
            "out_at": captured_at.isoformat(sep=" "),
        }

    pending.status = "resolved"
    pending.resolved_by = user.username
    pending.resolved_at = now
    pending.resolution_reason = reason
    _audit(
        db, user.username, "attendance.pending_punch_resolved",
        "pending_attendance_punch", str(pending.id), reason, resolution_details,
    )
    db.commit()

    work_dates = {attendance_work_date(db, session.started_at), attendance_work_date(db, session.ended_at)}
    if new_in is not None:
        work_dates.add(attendance_work_date(db, new_in.occurred_at))
    for work_date in work_dates:
        refresh_daily_record(db, employee, work_date)

    return {
        "message": "Pending punch approved.",
        "pending_punch_id": pending.id,
        "action": pending.resolved_action,
        "captured_at": captured_at.isoformat(sep=" "),
        "previous_out_at": previous_out.isoformat(sep=" ") if previous_out else captured_at.isoformat(sep=" "),
        "new_in_at": new_in.occurred_at.isoformat(sep=" ") if new_in else None,
    }


@app.get("/api/admin/attendance/sessions/review")
def list_stale_attendance_sessions(db: Session = Depends(get_db), user=Depends(require_admin), background_tasks: BackgroundTasks = None):
    from .session_service import get_or_reconcile_session, session_age_hours
    now = now_ist_naive()
    settings = db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
    employees = db.query(models.Employee).filter(
        models.Employee.company_id == user.company_id,
        models.Employee.is_active.is_(True),
    ).all()
    for employee in employees:
        get_or_reconcile_session(db, employee, settings, now)
    db.commit()

    rows = db.query(models.AttendanceSession, models.Employee).join(
        models.Employee, models.Employee.id == models.AttendanceSession.employee_id
    ).filter(
        models.Employee.company_id == user.company_id,
        models.AttendanceSession.company_id == user.company_id,
        models.AttendanceSession.status.in_(["stale_pending_review", "closed_pending_review"])
    ).order_by(
        models.AttendanceSession.started_at.asc()
    ).all()
    result = []
    for session, employee in rows:
        later = db.query(models.PunchEvent).filter(
            models.PunchEvent.employee_id == employee.id,
            models.PunchEvent.is_voided.is_(False),
            models.PunchEvent.occurred_at > session.started_at,
        ).order_by(models.PunchEvent.occurred_at.asc()).limit(20).all()
        result.append({
            "id": session.id,
            "employee_id": employee.id,
            "employee_code": employee.employee_code,
            "full_name": employee.full_name,
            "in_event_id": session.in_event_id,
            "started_at": session.started_at.isoformat(sep=" ", timespec="seconds"),
            "age_hours": session_age_hours(session, now),
            "status": session.status,
            "recent_activity": [{
                "id": event.id, "event_type": event.event_type,
                "occurred_at": event.occurred_at.isoformat(sep=" ", timespec="seconds"),
                "source": event.source,
            } for event in later],
        })
    for session, employee in rows:
        if background_tasks is not None:
            background_tasks.add_task(
            _deliver_company_notification, int(user.company_id), "session_review",
            "Session requires admin review",
            f"{employee.full_name} ({employee.employee_code}) has an attendance session awaiting review."
        )
    return {"count": len(result), "sessions": result, "threshold_hours": settings.max_open_session_hours}


def _resequence_employee_punches_after_stale_correction(
    db: Session, employee: models.Employee, after_at: datetime,
    actor: str, reason: str, now: datetime,
):
    """Rebuild the employee's punch/session chain after correcting a missed OUT.

    The corrected OUT is the new boundary. Every later physical punch keeps its
    original timestamp but is reclassified IN, OUT, IN, OUT in chronological order.
    """
    later_events = db.query(models.PunchEvent).filter(
        models.PunchEvent.employee_id == employee.id,
        models.PunchEvent.is_voided.is_(False),
        models.PunchEvent.occurred_at > after_at,
    ).order_by(models.PunchEvent.occurred_at.asc(), models.PunchEvent.id.asc()).all()

    changed = []
    expected = "IN"
    for event in later_events:
        if event.event_type != expected:
            changed.append({
                "event_id": event.id, "old_type": event.event_type,
                "new_type": expected, "occurred_at": event.occurred_at.isoformat(sep=" "),
            })
            event.event_type = expected
        expected = "OUT" if expected == "IN" else "IN"

    later_ids = [event.id for event in later_events]
    affected_sessions = db.query(models.AttendanceSession).filter(
        models.AttendanceSession.employee_id == employee.id,
        or_(
            models.AttendanceSession.started_at >= after_at,
            models.AttendanceSession.out_event_id.in_(later_ids or [-1]),
        ),
    ).with_for_update().all()
    for old_session in affected_sessions:
        old_session.out_event_id = None
        old_session.ended_at = None
        old_session.status = "superseded"
        old_session.resolved_by = actor
        old_session.resolved_at = now
        old_session.resolution_reason = "Session chain rebuilt after stale-session correction: " + reason
        old_session.updated_at = now
    db.flush()

    pending_in = None
    affected_work_dates = {attendance_work_date(db, after_at)}
    settings = db.query(models.AttendanceSettings).filter(
        models.AttendanceSettings.company_id == employee.company_id
    ).first() or models.AttendanceSettings()
    stale_threshold_hours = max(1, int(settings.max_open_session_hours or 20))
    for event in later_events:
        affected_work_dates.add(attendance_work_date(db, event.occurred_at))
        if event.event_type == "IN":
            pending_in = event
            continue
        if pending_in is None:
            # The chain is expected to start with IN. Defensive guard: do not
            # invent an IN for an orphan OUT; it remains visible in the punch log.
            continue
        rebuilt = db.query(models.AttendanceSession).filter(
            models.AttendanceSession.employee_id == employee.id,
            models.AttendanceSession.in_event_id == pending_in.id,
        ).first()
        if rebuilt is None:
            rebuilt = models.AttendanceSession(
                company_id=employee.company_id, employee_id=employee.id,
                in_event_id=pending_in.id, started_at=pending_in.occurred_at,
                status="closed", updated_at=now,
            )
            db.add(rebuilt)
        rebuilt.out_event_id = event.id
        rebuilt.ended_at = event.occurred_at
        # Preserve any additional long-running session as a separate review
        # item; resolving the first stale session must not clear later stale flags.
        rebuilt.status = (
            "closed_pending_review"
            if event.occurred_at - pending_in.occurred_at >= timedelta(hours=stale_threshold_hours)
            else "closed"
        )
        rebuilt.resolved_by = None
        rebuilt.resolved_at = None
        rebuilt.resolution_reason = None
        rebuilt.updated_at = now
        pending_in = None

    if pending_in is not None:
        rebuilt = db.query(models.AttendanceSession).filter(
            models.AttendanceSession.employee_id == employee.id,
            models.AttendanceSession.in_event_id == pending_in.id,
        ).first()
        if rebuilt is None:
            rebuilt = models.AttendanceSession(
                company_id=employee.company_id, employee_id=employee.id,
                in_event_id=pending_in.id, started_at=pending_in.occurred_at,
                status="open", updated_at=now,
            )
            db.add(rebuilt)
        rebuilt.status = (
            "stale_pending_review"
            if now - pending_in.occurred_at >= timedelta(hours=stale_threshold_hours)
            else "open"
        )
        rebuilt.out_event_id = None
        rebuilt.ended_at = None
        rebuilt.resolved_by = None
        rebuilt.resolved_at = None
        rebuilt.resolution_reason = None
        rebuilt.updated_at = now

    db.flush()
    _audit(
        db, actor, "attendance.stale_session_resequenced", "employee",
        str(employee.id), reason,
        {"after_at": after_at.isoformat(sep=" "), "changed_events": changed,
         "reclassified_event_count": len(changed)},
    )
    return affected_work_dates, changed


@app.post("/api/admin/attendance/sessions/{session_id}/resolve")
def resolve_stale_attendance_session(
    session_id: int, payload: SessionResolutionPayload,
    db: Session = Depends(get_db), user=Depends(require_admin)
):
    session = db.query(models.AttendanceSession).filter(
        models.AttendanceSession.id == session_id,
        models.AttendanceSession.company_id == user.company_id,
    ).with_for_update().first()
    if session is None or session.status not in {"stale_pending_review", "closed_pending_review"}:
        raise HTTPException(status_code=404, detail="Stale attendance session not found.")
    employee = db.query(models.Employee).filter(
        models.Employee.id == session.employee_id,
        models.Employee.company_id == user.company_id,
    ).with_for_update().first()
    in_event = db.get(models.PunchEvent, session.in_event_id)
    if employee is None or in_event is None:
        raise HTTPException(status_code=409, detail="Session records are incomplete. Contact support.")
    reason = payload.reason.strip()
    if len(reason) < 5:
        raise HTTPException(status_code=422, detail="A meaningful resolution reason is required.")
    now = now_ist_naive()
    # Accepting the already-calculated sequence is intentionally non-mutating
    # for punch events and daily calculations; only the review status/audit changes.
    affected_dates = set()
    resolution = {"action": payload.action}

    if payload.action == "accept_existing":
        if session.status != "closed_pending_review" or session.out_event_id is None:
            raise HTTPException(status_code=409, detail="There is no captured OUT punch to accept for this stale session.")
        existing_out = db.get(models.PunchEvent, session.out_event_id)
        if existing_out is None or existing_out.is_voided or existing_out.event_type != "OUT":
            raise HTTPException(status_code=409, detail="The captured OUT punch is unavailable. Refresh and review again.")
        session.status = "resolved"
        session.resolved_by = user.username
        session.resolved_at = now
        session.resolution_reason = reason
        session.updated_at = now
        resolution.update({"accepted_out_event_id": existing_out.id,
                           "accepted_out_at": existing_out.occurred_at.isoformat(sep=" ")})

    elif payload.action == "record_out":
        if payload.occurred_at is None:
            raise HTTPException(status_code=422, detail="Provide the corrected OUT date and time.")
        corrected_at = payload.occurred_at
        if corrected_at.tzinfo is not None:
            corrected_at = corrected_at.astimezone(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)
        if corrected_at < session.started_at:
            raise HTTPException(status_code=422, detail="OUT time cannot be earlier than the original IN.")
        if corrected_at > now:
            raise HTTPException(status_code=422, detail="Corrected OUT time cannot be in the future.")

        affected_dates.add(attendance_work_date(db, session.started_at))
        existing_out = db.get(models.PunchEvent, session.out_event_id) if session.out_event_id else None
        if existing_out is not None and corrected_at >= existing_out.occurred_at:
            raise HTTPException(status_code=422, detail="The corrected missing OUT must be earlier than the next captured punch.")
        correction_out = models.PunchEvent(
            company_id=user.company_id, employee_id=employee.id,
            event_type="OUT", occurred_at=corrected_at,
            source="admin_stale_session_correction", confidence=None,
        )
        db.add(correction_out)
        db.flush()
        session.out_event_id = correction_out.id
        session.ended_at = corrected_at
        session.status = "resolved"
        session.resolved_by = user.username
        session.resolved_at = now
        session.resolution_reason = reason
        session.updated_at = now
        # Make the target session's new OUT association visible to the
        # resequencing query before it inspects sessions linked to later punches.
        db.flush()
        affected_dates.add(attendance_work_date(db, corrected_at))
        resolution.update({"correction_out_event_id": correction_out.id,
                           "corrected_out_at": corrected_at.isoformat(sep=" ")})

        if existing_out is not None:
            dates, changes = _resequence_employee_punches_after_stale_correction(
                db, employee, corrected_at, user.username, reason, now,
            )
            affected_dates.update(dates)
            resolution["reclassified_event_count"] = len(changes)
        else:
            # No subsequent scan has been recorded yet; the next scan will be IN.
            resolution["reclassified_event_count"] = 0

    elif payload.action == "void_in":
        affected_dates.add(attendance_work_date(db, session.started_at))
        if session.out_event_id is not None:
            raise HTTPException(status_code=409, detail="This session already has a captured OUT. Use one of the two stale-review decisions instead.")
        in_event.is_voided = True
        in_event.voided_at = now
        in_event.voided_by = user.username
        in_event.void_reason = reason
        session.out_event_id = None
        session.ended_at = None
        session.status = "void"
        session.resolved_by = user.username
        session.resolved_at = now
        session.resolution_reason = reason
        session.updated_at = now
        resolution["voided_in_event_id"] = in_event.id
    else:
        raise HTTPException(status_code=422, detail="Unsupported stale-session review action.")

    _audit(db, user.username, "attendance.stale_session_resolved", "attendance_session",
           str(session.id), reason, resolution)
    db.commit()
    for work_date in sorted(affected_dates):
        refresh_daily_record(db, employee, work_date)
    return {
        "message": "Attendance session reviewed and resolved.",
        "session_id": session.id, "status": session.status,
        "reclassified_event_count": resolution.get("reclassified_event_count", 0),
    }


@app.post("/api/admin/attendance/events", status_code=201)
def create_manual_attendance_event(
    payload: ManualAttendancePunchPayload,
    db: Session = Depends(get_db),
    user=Depends(require_admin),
):
    employee = db.query(models.Employee).filter(
        models.Employee.id == payload.employee_id,
        models.Employee.company_id == user.company_id,
        models.Employee.is_active.is_(True),
    ).first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Active employee not found.")
    stamp = payload.occurred_at
    if stamp.tzinfo is not None:
        stamp = stamp.astimezone(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)
    reason = payload.reason.strip()
    if len(reason) < 5:
        raise HTTPException(status_code=422, detail="A meaningful reason is required.")
    event = models.PunchEvent(
        employee_id=employee.id,
        event_type=payload.event_type,
        occurred_at=stamp,
        source="admin_manual",
        confidence=None,
    )
    db.add(event)
    db.flush()
    _audit(
        db, user.username, "attendance.created", "punch_event", str(event.id),
        reason,
        {"employee_id": employee.id, "event_type": event.event_type,
         "occurred_at": stamp.isoformat(sep=" "), "source": "admin_manual"},
    )
    db.commit()
    db.refresh(event)
    settings = db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
    from .session_service import get_or_reconcile_session
    get_or_reconcile_session(db, employee, settings, now_ist_naive())
    db.commit()
    refresh_daily_record(db, employee, attendance_work_date(db, stamp))
    return {
        "id": event.id, "employee_id": employee.id,
        "employee_code": employee.employee_code, "full_name": employee.full_name,
        "event_type": event.event_type,
        "occurred_at": event.occurred_at.isoformat(sep=" ", timespec="seconds"),
        "source": event.source,
    }


@app.patch("/api/admin/attendance/events/{event_id}")
def correct_attendance_event(
    event_id: int, payload: AttendanceCorrectionPayload,
    db: Session = Depends(get_db), user=Depends(require_admin)
):
    event = db.query(models.PunchEvent).join(
        models.Employee, models.Employee.id == models.PunchEvent.employee_id
    ).filter(models.PunchEvent.id == event_id, models.Employee.company_id == user.company_id).first()
    if event is None:
        raise HTTPException(status_code=404, detail="Punch event not found.")
    if event.is_voided:
        raise HTTPException(status_code=409, detail="A voided punch is retained for audit and cannot be edited.")
    reason = payload.reason.strip()
    if len(reason) < 5:
        raise HTTPException(status_code=422, detail="A meaningful correction reason is required.")
    old = {"event_type": event.event_type, "occurred_at": event.occurred_at.isoformat(sep=" ")}
    old_work_date = attendance_work_date(db, event.occurred_at)
    new_time = payload.occurred_at
    if new_time.tzinfo is not None:
        new_time = new_time.astimezone(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)
    linked_sessions = db.query(models.AttendanceSession).filter(
        (models.AttendanceSession.in_event_id == event.id) |
        (models.AttendanceSession.out_event_id == event.id)
    ).all()
    if linked_sessions and payload.event_type != event.event_type:
        now = now_ist_naive()
        for linked in linked_sessions:
            linked.status = "void"
            linked.resolved_by = user.username
            linked.resolved_at = now
            linked.resolution_reason = "Session link retired after admin punch-type correction."
            linked.updated_at = now
            # Release the unique punch-event references so session reconciliation
            # can safely rebuild the state from the corrected canonical punch log.
            if linked.in_event_id == event.id:
                linked.in_event_id = -linked.id
            if linked.out_event_id == event.id:
                linked.out_event_id = None
    event.event_type = payload.event_type
    event.occurred_at = new_time
    event.source = "admin_correction"
    for linked in linked_sessions:
        if linked.in_event_id == event.id:
            linked.started_at = new_time
        if linked.out_event_id == event.id:
            linked.ended_at = new_time
    _audit(db, user.username, "attendance.corrected", "punch_event", str(event.id),
           reason, {"before": old, "after": {"event_type": event.event_type,
                                            "occurred_at": event.occurred_at.isoformat(sep=" ")}})
    db.commit()
    employee = db.query(models.Employee).filter(
        models.Employee.id == event.employee_id,
        models.Employee.company_id == user.company_id,
    ).first()
    if employee:
        settings = db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
        from .session_service import get_or_reconcile_session
        get_or_reconcile_session(db, employee, settings, now_ist_naive())
        db.commit()
        refresh_daily_record(db, employee, old_work_date)
        new_work_date = attendance_work_date(db, new_time)
        if new_work_date != old_work_date:
            refresh_daily_record(db, employee, new_work_date)
    return {"message": "Punch corrected and audit entry recorded.", "event_id": event.id}


@app.delete("/api/admin/attendance/events/{event_id}")
def delete_attendance_event(event_id: int, reason: str, db: Session = Depends(get_db), user=Depends(require_admin)):
    event = db.query(models.PunchEvent).join(
        models.Employee, models.Employee.id == models.PunchEvent.employee_id
    ).filter(models.PunchEvent.id == event_id, models.Employee.company_id == user.company_id).first()
    if event is None:
        raise HTTPException(status_code=404, detail="Punch event not found.")
    if event.is_voided:
        raise HTTPException(status_code=409, detail="This punch is already deleted.")
    clean_reason = reason.strip()
    if len(clean_reason) < 5:
        raise HTTPException(status_code=422, detail="A meaningful deletion reason is required.")
    employee = db.query(models.Employee).filter(
        models.Employee.id == event.employee_id, models.Employee.company_id == user.company_id
    ).first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Employee not found.")
    old_work_date = attendance_work_date(db, event.occurred_at)
    before = {"event_type": event.event_type, "occurred_at": event.occurred_at.isoformat(sep=" ")}
    now = now_ist_naive()
    event.is_voided = True
    event.voided_at = now
    event.voided_by = user.username
    event.void_reason = clean_reason
    linked_sessions = db.query(models.AttendanceSession).filter(
        (models.AttendanceSession.in_event_id == event.id) | (models.AttendanceSession.out_event_id == event.id)
    ).all()
    for linked in linked_sessions:
        linked.status = "void"
        linked.resolved_by = user.username
        linked.resolved_at = now
        linked.resolution_reason = "Session link retired after admin deleted a punch."
        linked.updated_at = now
        # A deleted OUT may leave its former IN as the latest valid event.
        # Free both unique references so the session can be reconstructed.
        linked.in_event_id = -linked.id
        linked.out_event_id = None
    _audit(db, user.username, "attendance.deleted", "punch_event", str(event.id), clean_reason,
           {"before": before, "deleted_at": now.isoformat(sep=" ")})
    db.commit()
    refresh_daily_record(db, employee, old_work_date)
    return {"message": "Punch deleted from attendance calculations and retained in audit history.", "event_id": event.id}


@app.get("/api/admin/attendance/events/{event_id}/corrections")
def attendance_event_correction_history(
    event_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_admin),
):
    event = db.query(models.PunchEvent).join(
        models.Employee, models.Employee.id == models.PunchEvent.employee_id
    ).filter(models.PunchEvent.id == event_id, models.Employee.company_id == user.company_id).first()
    if event is None:
        raise HTTPException(status_code=404, detail="Punch event not found.")
    history = db.query(models.AuditLog).filter(
        models.AuditLog.entity_type == "punch_event",
        models.AuditLog.entity_id == str(event_id),
        models.AuditLog.action == "attendance.corrected",
    ).order_by(models.AuditLog.created_at.desc()).all()
    output = []
    for item in history:
        try:
            details = _json.loads(item.details or "{}")
        except (TypeError, ValueError):
            details = {}
        output.append({
            "actor": item.actor_username,
            "created_at": item.created_at.isoformat(sep=" ", timespec="seconds"),
            "reason": item.reason,
            "before": details.get("before", {}),
            "after": details.get("after", {}),
        })
    return {"history": output}


@app.get("/api/admin/calendar")
def get_attendance_calendar(
    year: int, month: int, db: Session = Depends(get_db), user=Depends(require_admin)
):
    if year < 2000 or year > 2100 or month not in range(1, 13):
        raise HTTPException(status_code=422, detail="Invalid year or month.")
    from calendar import monthrange
    start = date(year, month, 1)
    end = date(year, month, monthrange(year, month)[1])
    rows = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.calendar_date >= start,
        models.AttendanceCalendarDay.calendar_date <= end
    ).order_by(models.AttendanceCalendarDay.calendar_date).all()
    return [{"id": x.id, "calendar_date": x.calendar_date.isoformat(),
             "title": x.title, "day_type": x.day_type,
             "created_by": x.created_by} for x in rows]


@app.post("/api/admin/calendar", status_code=201)
def add_attendance_calendar_day(
    payload: CalendarDayPayload, db: Session = Depends(get_db), user=Depends(require_admin)
):
    title = payload.title.strip()
    if not title:
        raise HTTPException(status_code=422, detail="Calendar title is required.")
    existing = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.calendar_date == payload.calendar_date
    ).first()
    if existing:
        raise HTTPException(status_code=409, detail="A calendar entry already exists for this date.")
    row = models.AttendanceCalendarDay(
        calendar_date=payload.calendar_date, title=title, day_type=payload.day_type,
        created_by=user.username,
    )
    db.add(row)
    _audit(db, user.username, "calendar.created", "calendar_day", payload.calendar_date.isoformat(),
           None, {"title": title, "day_type": payload.day_type})
    db.commit()
    db.refresh(row)
    return {"id": row.id, "calendar_date": row.calendar_date.isoformat(),
            "title": row.title, "day_type": row.day_type, "created_by": row.created_by}


@app.delete("/api/admin/calendar/{calendar_id}")
def delete_attendance_calendar_day(
    calendar_id: int, db: Session = Depends(get_db), user=Depends(require_admin)
):
    row = db.get(models.AttendanceCalendarDay, calendar_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Calendar entry not found.")
    details = {"calendar_date": row.calendar_date.isoformat(), "title": row.title, "day_type": row.day_type}
    db.delete(row)
    _audit(db, user.username, "calendar.deleted", "calendar_day", str(calendar_id),
           "Calendar entry removed", details)
    db.commit()
    return {"message": "Calendar entry deleted."}

# ---------------- PHASE 14: DEVELOPER CONSOLE ----------------
class DeveloperLoginPayload(BaseModel):
    username: str = Field(min_length=1, max_length=80)
    password: str = Field(min_length=1, max_length=200)
class DeveloperProfileUpdatePayload(BaseModel):
    current_password: str = Field(min_length=1, max_length=200)
    username: str = Field(min_length=3, max_length=80, pattern=r"^[A-Za-z0-9_.-]+$")

class DeveloperPasswordChangePayload(BaseModel):
    current_password: str = Field(min_length=1, max_length=200)
    new_password: str = Field(min_length=12, max_length=200)

class DeveloperSecuritySettingsPayload(BaseModel):
    current_password: str = Field(min_length=1, max_length=200)
    session_ttl_hours: int = Field(ge=1, le=24)
class DeveloperCompanyUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=160)
    is_active: bool | None = None
    reason: str | None = Field(default=None, max_length=1000)
    plan_id: int | None = None
    max_employees: int | None = Field(default=None, ge=1, le=100000)
    max_admins: int | None = Field(default=None, ge=1, le=1000)
    storage_limit_mb: int | None = Field(default=None, ge=1, le=1000000)
    subscription_starts_at: datetime | None = None
    subscription_expires_at: datetime | None = None
class DeveloperPlanPayload(BaseModel):
    name: str = Field(min_length=2, max_length=80)
    monthly_price: float = Field(default=0, ge=0, le=10000000)
    annual_price: float = Field(default=0, ge=0, le=10000000)
    max_employees: int = Field(default=25, ge=1, le=100000)
    max_admins: int = Field(default=1, ge=1, le=1000)
    storage_limit_mb: int = Field(default=250, ge=1, le=1000000)
    features: list[str] = Field(default_factory=list, max_length=50)
    is_active: bool = True

def _require_developer(credentials=Depends(__import__("app.auth_service", fromlist=["bearer"]).bearer), db: Session = Depends(get_db)):
    from .auth_service import _b64, TOKEN_SECRET
    import hmac as _hmac, base64 as _base64
    if credentials is None or str(getattr(credentials, "scheme", "")).lower() != "bearer":
        raise HTTPException(status_code=401, detail="Developer login required.", headers={"WWW-Authenticate": "Bearer"})
    try:
        body, signature = credentials.credentials.split(".", 1)
        expected = _b64(_hmac.new(TOKEN_SECRET.encode(), body.encode(), hashlib.sha256).digest())
        data = _json.loads(_base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        now = datetime.utcnow()
        now_epoch = int(datetime.now(ZoneInfo("UTC")).timestamp())
        issued_at = int(data["iat"]); expires_at = int(data["exp"])
        if not hasattr(db, "query"):
            # Preserve direct helper calls used by legacy unit tests; FastAPI injects a real DB session in requests.
            if (len(TOKEN_SECRET) < 32 or not _hmac.compare_digest(signature, expected)
                or data.get("role") != "developer" or data.get("company_id") != 0
                or data.get("sub") != os.getenv("ATTENDEASE_DEVELOPER_USERNAME", "Midun")
                or issued_at > now_epoch + 60 or expires_at <= now_epoch or expires_at <= issued_at):
                raise ValueError()
            return data
        account = db.query(models.DeveloperAccount).filter(models.DeveloperAccount.id == 1).first()
        if (len(TOKEN_SECRET) < 32 or not _hmac.compare_digest(signature, expected)
            or data.get("role") != "developer" or data.get("company_id") != 0
            or issued_at > now_epoch + 60 or expires_at <= now_epoch or expires_at <= issued_at):
            raise ValueError()
        if account is not None:
            if data.get("sub") != account.username or int(data.get("ver", -1)) != account.token_version:
                raise ValueError()
            session_id = data.get("sid")
            if not session_id:
                raise ValueError()
            session = db.query(models.DeveloperSession).filter(models.DeveloperSession.session_id == session_id, models.DeveloperSession.username == account.username).first()
            if session is None or session.revoked_at is not None or session.expires_at <= now:
                raise ValueError()
            session.last_activity_at = now
            db.commit()
        else:
            if data.get("sub") != os.getenv("ATTENDEASE_DEVELOPER_USERNAME", "Midun"):
                raise ValueError()
        return data
    except Exception as exc:
        raise HTTPException(status_code=401, detail="Developer session is invalid, revoked or expired.") from exc

@app.post("/api/developer/companies/{company_id}/notifications")
def developer_send_company_notification(
    company_id: int,
    payload: DeveloperNotificationPayload,
    background_tasks: BackgroundTasks,
    developer=Depends(_require_developer),
    db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        company = db.query(models.Company).filter(models.Company.id == company_id).first()
        if company is None:
            raise HTTPException(status_code=404, detail="Company not found.")
        background_tasks.add_task(
            _deliver_company_notification, company_id, "system_update",
            payload.title.strip(), payload.message.strip()
        )
        _dev_audit(db, developer["sub"], "notification.system_update_sent", "company",
                   str(company_id), {"title": payload.title.strip()})
        db.commit()
        return {"message": "System update notification queued for company administrators."}
    finally:
        _restore_scope(db, previous)


def _dev_audit(db, actor, action, entity_type, entity_id=None, details=None):
    # Audit payloads may include date/datetime values from subscription updates.
    # Convert those values safely so audit logging never aborts the underlying action.
    db.add(models.DeveloperAuditLog(actor_username=actor,action=action,entity_type=entity_type,entity_id=entity_id,details=_json.dumps(details,ensure_ascii=False,default=str) if details else None))

@app.get("/api/developer/terminal-sessions")
def developer_terminal_sessions(company_id: int | None = None, search: str = "",
    developer=Depends(_require_developer), db: Session = Depends(get_db)):
    previous = _developer_unscoped(db)
    try:
        now = datetime.utcnow()
        query = db.query(models.UserSession, models.AdminUser, models.Company).join(
            models.AdminUser, models.AdminUser.id == models.UserSession.user_id
        ).join(models.Company, models.Company.id == models.AdminUser.company_id).filter(
            models.AdminUser.role == "terminal",
            models.UserSession.company_id == models.AdminUser.company_id,
        )
        if company_id is not None:
            query = query.filter(models.AdminUser.company_id == company_id)
        if search.strip():
            term = f"%{search.strip()}%"
            query = query.filter((models.AdminUser.username.ilike(term)) | (models.Company.name.ilike(term)))
        rows = query.order_by(models.UserSession.created_at.desc()).limit(1000).all()
        return {"sessions": [{
            "session_id": session.session_id, "user_id": user.id, "username": user.username,
            "company_id": company.id, "company_name": company.name,
            "company_active": bool(company.is_active), "user_active": bool(user.is_active),
            "created_at": session.created_at.isoformat() if session.created_at else None,
            "last_activity_at": session.last_activity_at.isoformat() if session.last_activity_at else None,
            "expires_at": session.expires_at.isoformat() if session.expires_at else None,
            "ip_address": session.ip_address,
            "status": "Revoked" if session.revoked_at else ("Expired" if session.expires_at <= now else "Active"),
        } for session, user, company in rows]}
    finally:
        _restore_scope(db, previous)


@app.post("/api/developer/terminal-sessions/{session_id}/renew")
def developer_renew_terminal_session(session_id: str, developer=Depends(_require_developer), db: Session = Depends(get_db)):
    previous = _developer_unscoped(db)
    try:
        now = datetime.utcnow()
        row = db.query(models.UserSession, models.AdminUser, models.Company).join(
            models.AdminUser, models.AdminUser.id == models.UserSession.user_id
        ).join(models.Company, models.Company.id == models.AdminUser.company_id).filter(
            models.UserSession.session_id == session_id,
            models.AdminUser.role == "terminal",
            models.UserSession.company_id == models.AdminUser.company_id,
            models.AdminUser.is_active.is_(True),
            models.Company.is_active.is_(True),
        ).first()
        if row is None:
            raise HTTPException(status_code=404, detail="Active company terminal session not found.")
        session, user, company = row
        if session.revoked_at is not None:
            raise HTTPException(status_code=409, detail="This terminal session was revoked. The terminal must sign in again.")
        session.expires_at = now + timedelta(days=30)
        _dev_audit(db, developer["sub"], "terminal_session.renewed", "user_session", session.session_id,
            {"username": user.username, "company_id": company.id, "company_name": company.name,
             "expires_at": session.expires_at.isoformat()})
        db.commit()
        return {"message": f"Terminal session for {user.username} renewed for 30 days.", "expires_at": session.expires_at.isoformat()}
    finally:
        _restore_scope(db, previous)


@app.post("/api/developer/terminal-sessions/{session_id}/revoke")
def developer_revoke_terminal_session(session_id: str, developer=Depends(_require_developer), db: Session = Depends(get_db)):
    previous = _developer_unscoped(db)
    try:
        row = db.query(models.UserSession, models.AdminUser, models.Company).join(
            models.AdminUser, models.AdminUser.id == models.UserSession.user_id
        ).join(models.Company, models.Company.id == models.AdminUser.company_id).filter(
            models.UserSession.session_id == session_id,
            models.AdminUser.role == "terminal",
            models.UserSession.company_id == models.AdminUser.company_id,
        ).first()
        if row is None:
            raise HTTPException(status_code=404, detail="Terminal session not found.")
        session, user, company = row
        if session.revoked_at is not None:
            return {"message": "Terminal session is already revoked."}
        session.revoked_at = datetime.utcnow()
        session.revoked_by = developer["sub"]
        session.revocation_reason = "Revoked by platform developer."
        _dev_audit(db, developer["sub"], "terminal_session.revoked", "user_session", session.session_id,
            {"username": user.username, "company_id": company.id, "company_name": company.name})
        db.commit()
        return {"message": f"Terminal session for {user.username} revoked."}
    finally:
        _restore_scope(db, previous)


@app.post("/api/developer/terminal-sessions/renew-all")
def developer_renew_terminal_sessions(company_id: int | None = None,
    developer=Depends(_require_developer), db: Session = Depends(get_db)):
    previous = _developer_unscoped(db)
    try:
        now = datetime.utcnow()
        query = db.query(models.UserSession, models.AdminUser, models.Company).join(
            models.AdminUser, models.AdminUser.id == models.UserSession.user_id
        ).join(models.Company, models.Company.id == models.AdminUser.company_id).filter(
            models.AdminUser.role == "terminal",
            models.UserSession.company_id == models.AdminUser.company_id,
            models.AdminUser.is_active.is_(True),
            models.Company.is_active.is_(True),
            models.UserSession.revoked_at.is_(None),
        )
        if company_id is not None:
            query = query.filter(models.AdminUser.company_id == company_id)
        rows = query.all()
        expiry = now + timedelta(days=30)
        for session, _user, _company in rows:
            session.expires_at = expiry
        scope_label = f"company:{company_id}" if company_id is not None else "all_companies"
        _dev_audit(db, developer["sub"], "terminal_sessions.renewed_all", "platform", scope_label,
            {"renewed_count": len(rows), "expires_at": expiry.isoformat()})
        db.commit()
        return {"message": f"Renewed {len(rows)} terminal session(s) for 30 days.",
            "renewed_count": len(rows), "expires_at": expiry.isoformat()}
    finally:
        _restore_scope(db, previous)

def _developer_unscoped(db):
    return db.info.pop("company_id",None)
def _restore_scope(db, previous):
    if previous is not None: db.info["company_id"]=previous
def _company_usage_map(db: Session, company_ids: list[int]) -> dict[int, dict[str, int | float]]:
    """Fetch platform usage totals in a bounded number of aggregate queries."""
    ids = list(dict.fromkeys(int(company_id) for company_id in company_ids))
    usage = {
        company_id: {
            "employees": 0, "active_employees": 0, "admins": 0,
            "accounts": 0, "punch_events": 0, "storage_bytes": 0,
            "storage_mb": 0.0,
        }
        for company_id in ids
    }
    if not ids:
        return usage

    employee_query = db.query(
        models.Employee.company_id,
        func.count(models.Employee.id),
        func.coalesce(func.sum(case((models.Employee.is_active.is_(True), 1), else_=0)), 0),
    ).filter(models.Employee.company_id.in_(ids)).group_by(models.Employee.company_id)
    for company_id, total, active in employee_query.all():
        usage[company_id]["employees"] = int(total or 0)
        usage[company_id]["active_employees"] = int(active or 0)

    account_query = db.query(
        models.AdminUser.company_id,
        func.count(models.AdminUser.id),
        func.coalesce(func.sum(case((models.AdminUser.role == "admin", 1), else_=0)), 0),
    ).filter(models.AdminUser.company_id.in_(ids)).group_by(models.AdminUser.company_id)
    for company_id, total, admins in account_query.all():
        usage[company_id]["accounts"] = int(total or 0)
        usage[company_id]["admins"] = int(admins or 0)

    punch_query = db.query(
        models.PunchEvent.company_id,
        func.count(models.PunchEvent.id),
    ).filter(models.PunchEvent.company_id.in_(ids)).group_by(models.PunchEvent.company_id)
    for company_id, total in punch_query.all():
        usage[company_id]["punch_events"] = int(total or 0)

    storage_query = db.query(
        models.FaceEnrollmentImage.company_id,
        func.coalesce(func.sum(models.FaceEnrollmentImage.file_size), 0),
    ).filter(models.FaceEnrollmentImage.company_id.in_(ids)).group_by(models.FaceEnrollmentImage.company_id)
    for company_id, total_bytes in storage_query.all():
        size = int(total_bytes or 0)
        usage[company_id]["storage_bytes"] = size
        usage[company_id]["storage_mb"] = round(size / 1048576, 2)

    return usage

@app.post("/api/developer/login")
def developer_login(payload: DeveloperLoginPayload, request: Request, db: Session = Depends(get_db)):
    account = db.query(models.DeveloperAccount).filter(models.DeveloperAccount.id == 1).first()
    if account is None:
        env_username = os.getenv("ATTENDEASE_DEVELOPER_USERNAME", "Midun")
        env_password = os.getenv("ATTENDEASE_DEVELOPER_PASSWORD", "")
        if not env_password:
            raise HTTPException(status_code=503, detail="Developer login is not configured. Set ATTENDEASE_DEVELOPER_PASSWORD in the server environment.")
        valid = secrets.compare_digest(payload.username, env_username) and secrets.compare_digest(payload.password, env_password)
        if valid:
            account = models.DeveloperAccount(id=1, username=env_username, password_hash=hash_password(env_password, min_length=1), token_version=0, session_ttl_hours=max(1, min(24, int(os.getenv("ATTENDEASE_TOKEN_TTL_HOURS", "8")))))
            db.add(account); db.flush()
    else:
        valid = secrets.compare_digest(payload.username, account.username) and verify_password(payload.password, account.password_hash)
    if not valid:
        _dev_audit(db, payload.username, "developer.login_failed", "session"); db.commit()
        raise HTTPException(status_code=401, detail="Incorrect developer credentials.")
    ttl = account.session_ttl_hours
    session_id = uuid.uuid4().hex
    now = datetime.utcnow()
    expires_at = now + timedelta(hours=ttl)
    client_ip = request.client.host if request.client else None
    db.add(models.DeveloperSession(session_id=session_id, username=account.username, ip_address=client_ip, created_at=now, expires_at=expires_at))
    token = issue_token(account.username, "developer", 0, session_id=session_id, token_version=account.token_version, ttl_hours=ttl)
    _dev_audit(db, account.username, "developer.login_succeeded", "session", session_id, {"ip_address": client_ip, "expires_at": expires_at.isoformat()})
    db.commit()
    return {"access_token": token, "token_type": "bearer", "role": "developer", "username": account.username, "expires_in": ttl * 3600}

@app.get("/api/developer/settings/profile")
def developer_settings_profile(developer=Depends(_require_developer), db: Session=Depends(get_db)):
    account = db.query(models.DeveloperAccount).filter(models.DeveloperAccount.id == 1).first()
    if account is None:
        raise HTTPException(status_code=404, detail="Developer account has not been initialized. Sign in again.")
    return {"username": account.username, "created_at": account.created_at.isoformat(), "updated_at": account.updated_at.isoformat(), "session_ttl_hours": account.session_ttl_hours}

@app.put("/api/developer/settings/profile")
def developer_settings_update_profile(payload: DeveloperProfileUpdatePayload, developer=Depends(_require_developer), db: Session=Depends(get_db)):
    account = db.query(models.DeveloperAccount).filter(models.DeveloperAccount.id == 1).first()
    if account is None or not verify_password(payload.current_password, account.password_hash):
        raise HTTPException(status_code=401, detail="Current password is incorrect.")
    username = payload.username.strip()
    if db.query(models.DeveloperAccount).filter(models.DeveloperAccount.username == username, models.DeveloperAccount.id != 1).first():
        raise HTTPException(status_code=409, detail="That developer username is already in use.")
    old_username = account.username
    account.username = username
    account.token_version += 1
    now = datetime.utcnow()
    db.query(models.DeveloperSession).filter(models.DeveloperSession.revoked_at.is_(None)).update({models.DeveloperSession.revoked_at: now}, synchronize_session=False)
    _dev_audit(db, old_username, "developer.profile_updated", "developer_account", "1", {"new_username": username})
    db.commit()
    return {"message": "Developer profile updated. Sign in again with the new username.", "username": username}

@app.post("/api/developer/settings/password")
def developer_settings_change_password(payload: DeveloperPasswordChangePayload, developer=Depends(_require_developer), db: Session=Depends(get_db)):
    account = db.query(models.DeveloperAccount).filter(models.DeveloperAccount.id == 1).first()
    if account is None or not verify_password(payload.current_password, account.password_hash):
        raise HTTPException(status_code=401, detail="Current password is incorrect.")
    account.password_hash = hash_password(payload.new_password)
    account.token_version += 1
    now = datetime.utcnow()
    db.query(models.DeveloperSession).filter(models.DeveloperSession.revoked_at.is_(None)).update({models.DeveloperSession.revoked_at: now}, synchronize_session=False)
    _dev_audit(db, account.username, "developer.password_changed", "developer_account", "1")
    db.commit()
    return {"message": "Developer password changed. All sessions were signed out; sign in again."}

@app.get("/api/developer/settings/sessions")
def developer_settings_sessions(developer=Depends(_require_developer), db: Session=Depends(get_db)):
    now = datetime.utcnow()
    rows = db.query(models.DeveloperSession).order_by(models.DeveloperSession.created_at.desc()).limit(100).all()
    current_id = developer.get("sid")
    return {"sessions": [{"session_id": row.session_id, "ip_address": row.ip_address, "created_at": row.created_at.isoformat(), "last_activity_at": row.last_activity_at.isoformat() if row.last_activity_at else None, "expires_at": row.expires_at.isoformat(), "status": "Revoked" if row.revoked_at else ("Expired" if row.expires_at <= now else "Active"), "is_current": row.session_id == current_id} for row in rows]}

@app.post("/api/developer/settings/sessions/logout-all")
def developer_settings_logout_all(developer=Depends(_require_developer), db: Session=Depends(get_db)):
    account = db.query(models.DeveloperAccount).filter(models.DeveloperAccount.id == 1).first()
    if account is None: raise HTTPException(status_code=404, detail="Developer account not found.")
    now = datetime.utcnow()
    count = db.query(models.DeveloperSession).filter(models.DeveloperSession.revoked_at.is_(None)).update({models.DeveloperSession.revoked_at: now}, synchronize_session=False)
    account.token_version += 1
    _dev_audit(db, account.username, "developer.sessions_revoked_all", "developer_account", "1", {"revoked_sessions": count})
    db.commit()
    return {"message": "All developer sessions have been revoked.", "revoked_count": count}

@app.put("/api/developer/settings/security")
def developer_settings_security(payload: DeveloperSecuritySettingsPayload, developer=Depends(_require_developer), db: Session=Depends(get_db)):
    account = db.query(models.DeveloperAccount).filter(models.DeveloperAccount.id == 1).first()
    if account is None or not verify_password(payload.current_password, account.password_hash):
        raise HTTPException(status_code=401, detail="Current password is incorrect.")
    old_ttl = account.session_ttl_hours
    account.session_ttl_hours = payload.session_ttl_hours
    _dev_audit(db, account.username, "developer.security_settings_updated", "developer_account", "1", {"old_session_ttl_hours": old_ttl, "new_session_ttl_hours": account.session_ttl_hours})
    db.commit()
    return {"message": "Security settings updated.", "session_ttl_hours": account.session_ttl_hours}

@app.get("/api/developer/audit/events")
def developer_audit_events(search: str="", action: str="all", entity_type: str="all", start_date: str="", end_date: str="", page: int=1, page_size: int=25, developer=Depends(_require_developer), db: Session=Depends(get_db)):
    query = db.query(models.DeveloperAuditLog)
    if action != "all": query = query.filter(models.DeveloperAuditLog.action == action)
    if entity_type != "all": query = query.filter(models.DeveloperAuditLog.entity_type == entity_type)
    if search.strip():
        term = "%" + search.strip() + "%"
        query = query.filter(or_(models.DeveloperAuditLog.actor_username.ilike(term), models.DeveloperAuditLog.action.ilike(term), models.DeveloperAuditLog.entity_type.ilike(term), models.DeveloperAuditLog.entity_id.ilike(term), models.DeveloperAuditLog.details.ilike(term)))
    try:
        if start_date: query = query.filter(models.DeveloperAuditLog.created_at >= datetime.fromisoformat(start_date))
        if end_date: query = query.filter(models.DeveloperAuditLog.created_at < datetime.fromisoformat(end_date) + timedelta(days=1))
    except ValueError:
        raise HTTPException(status_code=422, detail="Invalid audit date filter.")
    total = query.count(); page_size = max(10, min(page_size, 100)); pages = max(1, (total + page_size - 1) // page_size); page = max(1, min(page, pages))
    rows = query.order_by(models.DeveloperAuditLog.created_at.desc(), models.DeveloperAuditLog.id.desc()).offset((page-1)*page_size).limit(page_size).all()
    return {"events": [{"id": row.id, "actor_username": row.actor_username, "action": row.action, "entity_type": row.entity_type, "entity_id": row.entity_id, "details": row.details, "created_at": row.created_at.isoformat()} for row in rows], "total": total, "page": page, "pages": pages, "page_size": page_size}

@app.get("/api/developer/companies/{company_id}/permanent-delete-preview")
def developer_company_permanent_delete_preview(
    company_id: int,
    developer=Depends(_require_developer),
    db: Session = Depends(get_db),
):
    """Preview all company-scoped database records and biometric files before deletion."""
    previous = _developer_unscoped(db)
    try:
        company = db.query(models.Company).filter(models.Company.id == company_id).first()
        if company is None:
            raise HTTPException(status_code=404, detail="Company not found.")
        table_counts = {}
        scoped_tables = [
            table for table in reversed(models.Base.metadata.sorted_tables)
            if table.name != models.Company.__tablename__ and "company_id" in table.c
        ]
        for table in scoped_tables:
            count = db.query(func.count()).select_from(table).filter(
                table.c.company_id == company_id
            ).scalar()
            if count:
                table_counts[table.name] = int(count)
        employee_ids = [
            row[0] for row in db.query(models.Employee.id).filter(
                models.Employee.company_id == company_id
            ).all()
        ]
        import os as _os
        file_count = 0
        file_bytes = 0
        enrollment_root = ENROLLMENT_DIR.resolve()
        for employee_id in employee_ids:
            folder = (enrollment_root / str(employee_id)).resolve()
            if folder != enrollment_root and folder.is_relative_to(enrollment_root) and folder.is_dir():
                for root, _, files in _os.walk(folder):
                    for filename in files:
                        try:
                            file_bytes += (Path(root) / filename).stat().st_size
                            file_count += 1
                        except OSError:
                            pass
        return {
            "company_id": company.id,
            "company_name": company.name,
            "company_email": company.email,
            "is_active": company.is_active,
            "counts_by_table": table_counts,
            "total_database_records": sum(table_counts.values()) + 1,
            "employee_count": len(employee_ids),
            "biometric_file_count": file_count,
            "biometric_storage_bytes": file_bytes,
        }
    finally:
        _restore_scope(db, previous)


@app.post("/api/developer/companies/{company_id}/permanent-delete")
def developer_permanently_delete_company(
    company_id: int,
    payload: DeveloperCompanyPermanentDeletePayload,
    developer=Depends(_require_developer),
    db: Session = Depends(get_db),
):
    """Permanently delete one company and every company-scoped record."""
    previous = _developer_unscoped(db)
    try:
        company = db.query(models.Company).filter(
            models.Company.id == company_id
        ).with_for_update().first()
        if company is None:
            raise HTTPException(status_code=404, detail="Company not found.")
        if payload.confirm_company_name.strip() != company.name:
            raise HTTPException(
                status_code=422,
                detail="Confirmation failed. Type the exact company name shown.",
            )

        company_snapshot = {
            "company_id": company.id,
            "company_name": company.name,
            "company_email": company.email,
        }
        employee_ids = [
            row[0] for row in db.query(models.Employee.id).filter(
                models.Employee.company_id == company_id
            ).all()
        ]
        enrollment_root = ENROLLMENT_DIR.resolve()
        employee_folders = []
        for employee_id in employee_ids:
            folder = (enrollment_root / str(employee_id)).resolve()
            if folder != enrollment_root and folder.is_relative_to(enrollment_root):
                employee_folders.append(folder)

        deleted_counts = {}
        # SQLAlchemy metadata provides a dependency order. Reverse it so child
        # rows are deleted before their referenced parent rows. Only tables with
        # a company_id column are included; global plans and developer audit
        # history are deliberately retained.
        scoped_tables = [
            table for table in reversed(models.Base.metadata.sorted_tables)
            if table.name != models.Company.__tablename__ and "company_id" in table.c
        ]
        for table in scoped_tables:
            result = db.execute(
                table.delete().where(table.c.company_id == company_id)
            )
            if result.rowcount:
                deleted_counts[table.name] = int(result.rowcount)

        _dev_audit(
            db,
            developer["sub"],
            "developer.company_permanently_deleted",
            "company",
            str(company_id),
            {
                "company": company_snapshot,
                "deleted_related_records": deleted_counts,
                "reason": "Permanent company deletion confirmed by typing the exact company name.",
            },
        )
        db.delete(company)
        db.commit()

        files_removed = True
        import shutil as _shutil
        for folder in employee_folders:
            if folder.exists():
                try:
                    _shutil.rmtree(folder)
                except OSError:
                    files_removed = False
                    logger.exception(
                        "Company %s was deleted but enrollment folder could not be removed: %s",
                        company_id,
                        folder,
                    )

        return {
            "message": "Company and all company-scoped database records were permanently deleted.",
            "company": company_snapshot,
            "deleted_related_records": deleted_counts,
            "biometric_files_removed": files_removed,
            "audit_recorded": True,
        }
    except HTTPException:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        logger.exception("Developer permanent company deletion failed for company %s", company_id)
        raise HTTPException(
            status_code=409,
            detail="Company could not be permanently deleted. No database changes were committed.",
        ) from exc
    finally:
        _restore_scope(db, previous)


def _developer_subscription_status(company: models.Company, now: datetime | None = None) -> str:
    now = now or datetime.utcnow()
    if not company.is_active:
        return "Suspended"
    if company.subscription_starts_at and company.subscription_starts_at > now:
        return "Scheduled"
    if company.subscription_expires_at and company.subscription_expires_at <= now:
        return "Expired"
    return "Active"


@app.get("/api/developer/overview")
def developer_overview(_developer=Depends(_require_developer),db:Session=Depends(get_db)):
    previous=_developer_unscoped(db)
    try:
        companies=db.query(models.Company).filter(models.Company.name != "AtendEase Developer Sandbox [Internal]").order_by(models.Company.created_at.desc()).all()
        usage_by_company = _company_usage_map(db, [company.id for company in companies])
        plan_ids = {company.plan_id for company in companies if company.plan_id is not None}
        plans_by_id = {
            plan.id: plan for plan in db.query(models.SubscriptionPlan).filter(
                models.SubscriptionPlan.id.in_(plan_ids)
            ).all()
        } if plan_ids else {}
        rows=[]
        for c in companies:
            plan=plans_by_id.get(c.plan_id)
            rows.append({"company_id":c.id,"company_name":c.name,"created_at":c.created_at.isoformat() if c.created_at else None,
                "is_active":c.is_active,"plan_id":c.plan_id,"plan_name":plan.name if plan else "Custom / unassigned",
                "max_employees":c.max_employees,"max_admins":c.max_admins,"storage_limit_mb":c.storage_limit_mb,
                "subscription_starts_at":c.subscription_starts_at.isoformat() if c.subscription_starts_at else None,
                "subscription_expires_at":c.subscription_expires_at.isoformat() if c.subscription_expires_at else None,
                "subscription_status":_developer_subscription_status(c),**usage_by_company[c.id]})
        return {"company_count":len(rows),"active_company_count":sum(1 for x in rows if x["is_active"]),
            "suspended_company_count":sum(1 for x in rows if not x["is_active"]),"account_count":sum(x["accounts"] for x in rows),
            "employee_count":sum(x["employees"] for x in rows),"active_employee_count":sum(x["active_employees"] for x in rows),
            "punch_event_count":sum(x["punch_events"] for x in rows),"storage_bytes":sum(x["storage_bytes"] for x in rows),"companies":rows}
    finally: _restore_scope(db,previous)

@app.get("/api/developer/companies")
def developer_companies(dev=Depends(_require_developer),db:Session=Depends(get_db)):
    return developer_overview(dev,db)["companies"]

@app.patch("/api/developer/companies/{company_id}")
def developer_update_company(company_id:int,payload:DeveloperCompanyUpdate,developer=Depends(_require_developer),db:Session=Depends(get_db)):
    previous=_developer_unscoped(db)
    try:
        c=db.query(models.Company).filter(models.Company.id == company_id).with_for_update().first()
        if c is None: raise HTTPException(status_code=404,detail="Company not found.")
        changes=payload.model_dump(exclude_unset=True)
        status_change = changes.get("is_active") is not None and changes.get("is_active") != c.is_active
        reason = (changes.pop("reason", None) or "").strip()
        if status_change and not changes.get("is_active") and len(reason)<5:
            raise HTTPException(status_code=422,detail="A suspension reason of at least 5 characters is required.")
        if "name" in changes:
            normalized_name = str(changes.get("name") or "").strip()
            if len(normalized_name) < 2:
                raise HTTPException(status_code=422,detail="Company name must contain at least 2 non-whitespace characters.")
            changes["name"] = normalized_name
        effective_start = changes.get("subscription_starts_at", c.subscription_starts_at)
        effective_expiry = changes.get("subscription_expires_at", c.subscription_expires_at)
        if effective_start and effective_expiry and effective_expiry <= effective_start:
            raise HTTPException(status_code=422, detail="Subscription expiry must be later than the start date.")
        if changes.get("plan_id") is not None:
            plan=db.get(models.SubscriptionPlan,changes["plan_id"])
            if plan is None or not plan.is_active: raise HTTPException(status_code=404,detail="Active subscription plan not found.")
            changes.update(max_employees=plan.max_employees,max_admins=plan.max_admins,storage_limit_mb=plan.storage_limit_mb)
        status_value = changes.pop("is_active", None)
        before={k:(getattr(c,k).isoformat() if isinstance(getattr(c,k),datetime) else getattr(c,k)) for k in changes}
        for k,v in changes.items(): setattr(c,k,v)
        if "name" in changes:
            accounts = db.query(models.AdminUser).filter(models.AdminUser.company_id == c.id).all()
            for account in accounts:
                account.company_name = c.name
        if status_change:
            now = datetime.utcnow()
            if status_value is False:
                c.is_active = False
                c.suspension_reason = reason
                c.suspended_at = now
                c.suspended_by = developer["sub"]
                c.suspension_expires_at = None
                _phase28_record_company_status(db, c, developer["sub"], "company_suspended",
                    "active", "suspended", reason)
            else:
                old_expiry = c.suspension_expires_at
                c.is_active = True
                c.suspension_reason = None
                c.suspended_at = None
                c.suspended_by = None
                c.suspension_expires_at = None
                _phase28_record_company_status(db, c, developer["sub"], "company_reactivated",
                    "suspended", "active", reason or "Access restored by Developer.", old_expiry)
        _dev_audit(db,developer["sub"],"developer.company_updated","company",str(c.id),{"before":before,"after":changes,"reason":reason or None});db.commit()
        return {"message":"Company updated.","company_id":c.id,"company_name":c.name,"is_active":c.is_active,"plan_id":c.plan_id}
    finally: _restore_scope(db,previous)

@app.get("/api/developer/plans")
def developer_plans(_dev=Depends(_require_developer),db:Session=Depends(get_db)):
    previous=_developer_unscoped(db)
    try:
        return [{"id":p.id,"name":p.name,"monthly_price":p.monthly_price,"annual_price":p.annual_price,"max_employees":p.max_employees,"max_admins":p.max_admins,"storage_limit_mb":p.storage_limit_mb,"features":_json.loads(p.features_json or "[]"),"is_active":p.is_active} for p in db.query(models.SubscriptionPlan).order_by(models.SubscriptionPlan.id).all()]
    finally: _restore_scope(db,previous)

@app.post("/api/developer/plans",status_code=201)
def developer_create_plan(payload:DeveloperPlanPayload,developer=Depends(_require_developer),db:Session=Depends(get_db)):
    previous=_developer_unscoped(db)
    try:
        name=payload.name.strip()
        if db.query(models.SubscriptionPlan).filter(models.SubscriptionPlan.name.ilike(name)).first(): raise HTTPException(status_code=409,detail="A plan with this name already exists.")
        p=models.SubscriptionPlan(name=name,monthly_price=payload.monthly_price,annual_price=payload.annual_price,max_employees=payload.max_employees,max_admins=payload.max_admins,storage_limit_mb=payload.storage_limit_mb,features_json=_json.dumps(payload.features),is_active=payload.is_active)
        db.add(p);db.flush();_dev_audit(db,developer["sub"],"developer.plan_created","subscription_plan",str(p.id),{"name":name});db.commit()
        return {"id":p.id,"name":p.name,"monthly_price":p.monthly_price,"annual_price":p.annual_price,"max_employees":p.max_employees,"max_admins":p.max_admins,"storage_limit_mb":p.storage_limit_mb,"features":payload.features,"is_active":p.is_active}
    finally: _restore_scope(db,previous)

@app.patch("/api/developer/plans/{plan_id}")
def developer_update_plan(plan_id:int,payload:DeveloperPlanPayload,developer=Depends(_require_developer),db:Session=Depends(get_db)):
    previous=_developer_unscoped(db)
    try:
        p=db.get(models.SubscriptionPlan,plan_id)
        if p is None: raise HTTPException(status_code=404,detail="Plan not found.")
        changes=payload.model_dump();changes["features_json"]=_json.dumps(changes.pop("features"));before={k:getattr(p,k) for k in changes}
        for k,v in changes.items():setattr(p,k,v)
        _dev_audit(db,developer["sub"],"developer.plan_updated","subscription_plan",str(p.id),{"before":before,"after":changes});db.commit()
        return {"message":"Plan updated."}
    finally: _restore_scope(db,previous)

@app.get("/api/developer/audit")
def developer_audit(limit:int=200,_dev=Depends(_require_developer),db:Session=Depends(get_db)):
    return [{"id":x.id,"actor_username":x.actor_username,"action":x.action,"entity_type":x.entity_type,"entity_id":x.entity_id,"details":x.details,"created_at":x.created_at.isoformat()} for x in db.query(models.DeveloperAuditLog).order_by(models.DeveloperAuditLog.created_at.desc()).limit(max(1,min(limit,500))).all()]

@app.get("/api/developer/system")
def developer_system(_dev=Depends(_require_developer),db:Session=Depends(get_db)):
    from shutil import disk_usage
    import platform
    out={"api":"healthy","database":"connected","app_version":APP_VERSION,"database_dialect":engine.dialect.name,"python_version":platform.python_version()}
    out["deployment"]={"provider":"Render" if os.getenv("RENDER") else "Unknown","service_name":os.getenv("RENDER_SERVICE_NAME"),"deployment_id":os.getenv("RENDER_DEPLOY_ID"),"commit":os.getenv("RENDER_GIT_COMMIT"),"created_at":os.getenv("RENDER_DEPLOY_CREATED_AT")}
    try: db.execute(text("SELECT 1"))
    except Exception: out["database"]="unavailable"
    try:
        d=disk_usage(PRIVATE_DATA_DIR if PRIVATE_DATA_DIR.exists() else BASE_DIR)
        out["disk"]={"total_bytes":d.total,"used_bytes":d.used,"free_bytes":d.free,"path_available":True}
    except Exception: out["disk"]={"path_available":False}
    model_dir=Path(os.getenv("FACE_MODEL_DIR",str(BASE_DIR/"models")))
    out["face_models"]={"yunet":(model_dir/"face_detection_yunet_2023mar.onnx").exists(),"sface":(model_dir/"face_recognition_sface_2021dec.onnx").exists()}
    out["private_storage_path_exists"]=PRIVATE_DATA_DIR.exists()
    return out


@app.get("/api/developer/monitoring")
def developer_monitoring(_dev=Depends(_require_developer), db: Session=Depends(get_db)):
    """Small operational snapshot of offline attendance sync outcomes."""
    since = datetime.utcnow() - timedelta(days=7)
    recent = db.query(
        models.OfflinePunchReceipt,
        models.Company.company_name.label("company_name"),
    ).outerjoin(
        models.Company, models.Company.id == models.OfflinePunchReceipt.company_id,
    ).filter(
        models.OfflinePunchReceipt.received_at >= since,
    )
    accepted = db.query(models.OfflinePunchReceipt).filter(
        models.OfflinePunchReceipt.received_at >= since,
        models.OfflinePunchReceipt.status == "accepted",
    ).count()
    pending = db.query(models.OfflinePunchReceipt).filter(
        models.OfflinePunchReceipt.received_at >= since,
        models.OfflinePunchReceipt.status == "pending_review",
    ).count()
    rows = recent.filter(
        models.OfflinePunchReceipt.status == "pending_review",
    ).order_by(
        models.OfflinePunchReceipt.received_at.desc(),
        models.OfflinePunchReceipt.id.desc(),
    ).limit(25).all()
    return {
        "period_days": 7,
        "sync": {
            "accepted_events": accepted,
            "pending_review_events": pending,
            "last_receipt_at": db.query(func.max(models.OfflinePunchReceipt.received_at)).scalar(),
        },
        "recent_sync_reviews": [
            {
                "id": receipt.id,
                "company_id": receipt.company_id,
                "company_name": company_name or f"Company #{receipt.company_id}",
                "device_id": receipt.device_id,
                "employee_id": receipt.employee_id,
                "event_type": receipt.event_type,
                "status": receipt.status,
                "reason": receipt.reason,
                "received_at": receipt.received_at.isoformat() if receipt.received_at else None,
            }
            for receipt, company_name in rows
        ],
        "backend_error_history": {
            "available": False,
            "message": "Persistent backend error history is not currently collected by AtendEase.",
        },
    }



# Phase 25: developer-scoped attendance test workspace.
# These routes intentionally require a developer token and an explicit tenant ID.
def _developer_test_company(db: Session, company_id: int, developer):
    previous = db.info.get("company_id")
    db.info.pop("company_id", None)
    try:
        company = db.query(models.Company).filter(models.Company.id == company_id).first()
        if company is None:
            raise HTTPException(status_code=404, detail="Company not found.")
        db.info["company_id"] = company_id
        return company, previous
    except Exception:
        # Restore the prior scope even when lookup/validation fails. Callers
        # begin their try/finally only after this helper returns.
        db.info.pop("company_id", None)
        if previous is not None:
            db.info["company_id"] = previous
        raise


def _developer_test_restore_scope(db: Session, previous):
    db.info.pop("company_id", None)
    if previous is not None:
        db.info["company_id"] = previous

_DEVELOPER_SANDBOX_NAME = "AtendEase Developer Sandbox [Internal]"
_DEVELOPER_SANDBOX_EMAIL = "developer-sandbox@internal.atendease"

def _require_developer_sandbox(company: models.Company):
    if company.email != _DEVELOPER_SANDBOX_EMAIL or company.name != _DEVELOPER_SANDBOX_NAME:
        raise HTTPException(status_code=403, detail="Developer testing is restricted to the isolated Developer Sandbox. Customer company attendance cannot be used here.")

@app.get("/api/developer/sandbox")
def developer_get_sandbox(developer=Depends(_require_developer), db: Session=Depends(get_db)):
    """Provision and return the isolated developer-only test tenant."""
    previous = _developer_unscoped(db)
    try:
        company = db.query(models.Company).filter(models.Company.email == _DEVELOPER_SANDBOX_EMAIL, models.Company.name == _DEVELOPER_SANDBOX_NAME).first()
        created = False
        if company is None:
            company = models.Company(name=_DEVELOPER_SANDBOX_NAME, email=_DEVELOPER_SANDBOX_EMAIL, is_active=True, max_employees=25, max_admins=0, storage_limit_mb=50)
            db.add(company)
            db.flush()
            created = True
        db.info["company_id"] = company.id
        employees = db.query(models.Employee).order_by(models.Employee.employee_code.asc()).all()
        if not employees:
            seed = [("TEST001", "Sandbox Employee 01"), ("TEST002", "Sandbox Employee 02"), ("TEST003", "Sandbox Employee 03"), ("TEST004", "Sandbox Employee 04"), ("TEST005", "Sandbox Employee 05"), ("TEST006", "Sandbox Employee 06")]
            for code, name in seed:
                db.add(models.Employee(company_id=company.id, employee_code=code, full_name=name, is_active=True))
            db.flush()
            employees = db.query(models.Employee).order_by(models.Employee.employee_code.asc()).all()
        db.commit()
        return {"company_id": company.id, "name": "Developer Sandbox", "created": created, "employee_count": len(employees), "employees": [{"id": employee.id, "employee_code": employee.employee_code, "full_name": employee.full_name} for employee in employees], "is_isolated": True}
    except Exception:
        db.rollback()
        raise
    finally:
        _restore_scope(db, previous)



@app.get("/api/developer/companies/{company_id}/testing/employees")
def developer_testing_employees(company_id: int, developer=Depends(_require_developer), db: Session=Depends(get_db)):
    company, previous = _developer_test_company(db, company_id, developer)
    try:
        _require_developer_sandbox(company)
        employees = db.query(models.Employee).filter(models.Employee.is_active.is_(True)).order_by(models.Employee.employee_code).all()
        return [employee_to_read(employee, db).model_dump() for employee in employees]
    finally:
        _developer_test_restore_scope(db, previous)


@app.get("/api/developer/companies/{company_id}/employees")
def developer_employee_directory(
    company_id: int,
    search: str = "",
    page: int = 1,
    page_size: int = 50,
    developer=Depends(_require_developer),
    db: Session = Depends(get_db),
):
    """List active and inactive employees for Developer-only permanent cleanup."""
    if page < 1 or page_size < 1 or page_size > 200:
        raise HTTPException(status_code=422, detail="Page must be positive and page size must be between 1 and 200.")

    company, previous = _developer_test_company(db, company_id, developer)
    try:
        query = db.query(models.Employee, models.Department.name.label("department_name")).outerjoin(
            models.Department,
            (models.Department.id == models.Employee.department_id)
            & (models.Department.company_id == company_id),
        ).filter(models.Employee.company_id == company_id)

        term = search.strip()
        if term:
            pattern = f"%{term}%"
            query = query.filter(
                (models.Employee.employee_code.ilike(pattern))
                | (models.Employee.full_name.ilike(pattern))
                | (models.Department.name.ilike(pattern))
            )

        total = query.count()
        rows = query.order_by(
            models.Employee.employee_code.asc(),
            models.Employee.id.asc(),
        ).offset((page - 1) * page_size).limit(page_size).all()
        return {
            "total": total,
            "page": page,
            "page_size": page_size,
            "pages": (total + page_size - 1) // page_size,
            "employees": [
                {
                    "id": employee.id,
                    "employee_code": employee.employee_code,
                    "full_name": employee.full_name,
                    "department_id": employee.department_id,
                    "department_name": department_name,
                    "is_active": employee.is_active,
                    "created_at": employee.created_at.isoformat() if employee.created_at else None,
                }
                for employee, department_name in rows
            ],
        }
    finally:
        _developer_test_restore_scope(db, previous)


def _employee_deletion_record_counts(db: Session, employee_id: int, company_id: int) -> dict[str, int]:
    dependent_models = {
        "department_assignments": models.EmployeeDepartmentAssignment,
        "face_templates": models.FaceTemplate,
        "face_enrollment_images": models.FaceEnrollmentImage,
        "punch_events": models.PunchEvent,
        "attendance_sessions": models.AttendanceSession,
        "pending_attendance_punches": models.PendingAttendancePunch,
        "daily_attendance": models.DailyAttendance,
        "face_recognition_grants": models.FaceRecognitionGrant,
    }
    return {
        name: db.query(model).filter(
            model.employee_id == employee_id,
            model.company_id == company_id,
        ).count()
        for name, model in dependent_models.items()
    }


@app.get("/api/developer/companies/{company_id}/employees/{employee_id}/permanent-delete-preview")
def developer_employee_permanent_delete_preview(
    company_id: int,
    employee_id: int,
    developer=Depends(_require_developer),
    db: Session = Depends(get_db),
):
    """Show exactly which employee-owned records will be removed."""
    company, previous = _developer_test_company(db, company_id, developer)
    try:
        employee = db.query(models.Employee).filter(
            models.Employee.id == employee_id,
            models.Employee.company_id == company_id,
        ).first()
        if employee is None:
            raise HTTPException(status_code=404, detail="Employee not found in the selected company.")
        return {
            "company_id": company_id,
            "employee": {
                "id": employee.id,
                "employee_code": employee.employee_code,
                "full_name": employee.full_name,
                "department_name": employee.department.name if employee.department else None,
                "is_active": employee.is_active,
            },
            "related_record_counts": _employee_deletion_record_counts(db, employee_id, company_id),
            "enrollment_folder_exists": (ENROLLMENT_DIR / str(employee_id)).is_dir(),
        }
    finally:
        _developer_test_restore_scope(db, previous)


@app.post("/api/developer/companies/{company_id}/employees/{employee_id}/permanent-delete")
def developer_permanently_delete_employee(
    company_id: int,
    employee_id: int,
    payload: DeveloperEmployeePermanentDeletePayload,
    developer=Depends(_require_developer),
    db: Session = Depends(get_db),
):
    """Permanently remove one company employee and all employee-owned records."""
    company, previous = _developer_test_company(db, company_id, developer)
    try:
        employee = db.query(models.Employee).filter(
            models.Employee.id == employee_id,
            models.Employee.company_id == company_id,
        ).with_for_update().first()
        if employee is None:
            raise HTTPException(status_code=404, detail="Employee not found in the selected company.")

        expected_code = employee.employee_code.strip().upper()
        supplied_code = payload.confirm_employee_code.strip().upper()
        if supplied_code != expected_code:
            raise HTTPException(
                status_code=422,
                detail="Confirmation failed. Enter the employee code exactly as shown.",
            )

        employee_snapshot = {
            "employee_id": employee.id,
            "employee_code": employee.employee_code,
            "full_name": employee.full_name,
            "department_id": employee.department_id,
            "department_name": employee.department.name if employee.department else None,
            "is_active": employee.is_active,
        }

        deleted_counts = _employee_deletion_record_counts(db, employee_id, company_id)

        enrollment_root = ENROLLMENT_DIR.resolve()
        employee_enrollment_dir = (enrollment_root / str(employee_id)).resolve()
        remove_enrollment_dir = (
            employee_enrollment_dir != enrollment_root
            and employee_enrollment_dir.is_relative_to(enrollment_root)
        )

        reason = payload.reason.strip() or "Developer permanent deletion for employee-ID reuse/testing."

        # Remove child rows before parents. Pending punches reference attendance
        # sessions, while sessions and punches both reference the employee.
        deletion_order = [
            models.PendingAttendancePunch,
            models.AttendanceSession,
            models.FaceRecognitionGrant,
            models.FaceTemplate,
            models.FaceEnrollmentImage,
            models.DailyAttendance,
            models.EmployeeDepartmentAssignment,
            models.PunchEvent,
        ]
        for model in deletion_order:
            db.query(model).filter(
                model.employee_id == employee_id,
                model.company_id == company_id,
            ).delete(synchronize_session=False)

        _dev_audit(
            db,
            developer["sub"],
            "developer.employee_permanently_deleted",
            "employee",
            str(employee_id),
            {
                "company_id": company_id,
                "employee": employee_snapshot,
                "reason": reason,
                "deleted_related_records": deleted_counts,
            },
        )
        db.delete(employee)
        db.commit()

        biometric_files_removed = True
        if remove_enrollment_dir and employee_enrollment_dir.exists():
            try:
                import shutil
                shutil.rmtree(employee_enrollment_dir)
            except OSError:
                biometric_files_removed = False
                logger.exception(
                    "Developer deleted employee %s but could not remove enrollment files at %s",
                    employee_id,
                    employee_enrollment_dir,
                )

        return {
            "message": "Employee permanently deleted. Its employee code can now be reused in this company.",
            "company_id": company_id,
            "employee": employee_snapshot,
            "deleted_related_records": deleted_counts,
            "biometric_files_removed": biometric_files_removed,
            "audit_recorded": True,
        }
    except HTTPException:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        logger.exception(
            "Developer permanent employee deletion failed for company %s employee %s",
            company_id,
            employee_id,
        )
        raise HTTPException(
            status_code=409,
            detail="Employee could not be permanently deleted. No database changes were committed.",
        ) from exc
    finally:
        _developer_test_restore_scope(db, previous)


@app.get("/api/developer/companies/{company_id}/testing/punches")
def developer_testing_punches(company_id:int, year:int, month:int, developer=Depends(_require_developer), db:Session=Depends(get_db)):
    if year < 2000 or year > 2100 or month not in range(1,13):
        raise HTTPException(status_code=422,detail="Provide a valid year and month")
    company, previous = _developer_test_company(db, company_id, developer)
    try:
        _require_developer_sandbox(company)
        from calendar import monthrange
        start = datetime(year,month,1)
        end = datetime(year,month,monthrange(year,month)[1],23,59,59)
        rows = db.query(models.PunchEvent,models.Employee).join(models.Employee,models.Employee.id==models.PunchEvent.employee_id).filter(
            models.PunchEvent.company_id==company_id,models.PunchEvent.source=="testing",
            models.PunchEvent.occurred_at>=start,models.PunchEvent.occurred_at<=end,
        ).order_by(models.PunchEvent.occurred_at.desc()).all()
        return [{"id":event.id,"employee_id":employee.id,"employee_code":employee.employee_code,
            "full_name":employee.full_name,"event_type":event.event_type,
            "occurred_at":event.occurred_at.isoformat(sep=" ",timespec="seconds")} for event,employee in rows]
    finally:
        _developer_test_restore_scope(db, previous)


@app.post("/api/developer/companies/{company_id}/testing/punches",status_code=201)
def developer_create_testing_punch(company_id:int,payload:TestingPunchPayload,developer=Depends(_require_developer),db:Session=Depends(get_db)):
    company, previous = _developer_test_company(db,company_id,developer)
    try:
        _require_developer_sandbox(company)
        employee=db.query(models.Employee).filter(models.Employee.id==payload.employee_id,models.Employee.is_active.is_(True)).first()
        if employee is None: raise HTTPException(status_code=404,detail="Active employee not found")
        stamp=payload.occurred_at
        if stamp.tzinfo is not None: stamp=stamp.astimezone(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)
        event=models.PunchEvent(employee_id=employee.id,event_type=payload.event_type,occurred_at=stamp,source="testing",confidence=None)
        db.add(event)
        db.flush()
        _dev_audit(db,developer["sub"],"developer.testing_punch_created","punch_event",str(event.id),{"company_id":company_id,"employee_id":employee.id,"event_type":payload.event_type,"occurred_at":stamp.isoformat(sep=" ")})
        db.commit();db.refresh(event)
        from .session_service import get_or_reconcile_session
        settings=db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
        get_or_reconcile_session(db,employee,settings,now_ist_naive());db.commit()
        refresh_daily_record(db,employee,attendance_work_date(db,stamp))
        return {"id":event.id,"employee_id":employee.id,"employee_code":employee.employee_code,"full_name":employee.full_name,"event_type":event.event_type,"occurred_at":event.occurred_at.isoformat(sep=" ",timespec="seconds"),"source":"testing"}
    finally:
        _developer_test_restore_scope(db,previous)


@app.post("/api/developer/companies/{company_id}/testing/punches/bulk",status_code=201)
def developer_bulk_testing_punches(company_id:int,payload:TestingPunchBulkPayload,developer=Depends(_require_developer),db:Session=Depends(get_db)):
    company, previous = _developer_test_company(db,company_id,developer)
    try:
        _require_developer_sandbox(company)
        employee=db.query(models.Employee).filter(models.Employee.id==payload.employee_id,models.Employee.is_active.is_(True)).first()
        if employee is None: raise HTTPException(status_code=404,detail="Active employee not found")
        records=[]
        for index,row in enumerate(payload.rows,start=1):
            try:
                event_type=str(row.get("event_type","")).upper().strip()
                occurred_at=_datetime.fromisoformat(str(row.get("occurred_at","")))
                if event_type not in {"IN","OUT"}: raise ValueError()
                if occurred_at.tzinfo is not None: occurred_at=occurred_at.astimezone(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)
            except Exception as exc:
                raise HTTPException(status_code=422,detail=f"Row {index}: provide a valid ISO date/time and IN or OUT event") from exc
            records.append(models.PunchEvent(employee_id=employee.id,event_type=event_type,occurred_at=occurred_at,source="testing"))
        db.add_all(records)
        _dev_audit(db,developer["sub"],"developer.testing_punches_bulk_created","employee",str(employee.id),{"company_id":company_id,"count":len(records)})
        db.commit()
        from .session_service import get_or_reconcile_session
        settings=db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
        get_or_reconcile_session(db,employee,settings,now_ist_naive());db.commit()
        for row in records: refresh_daily_record(db,employee,attendance_work_date(db,row.occurred_at))
        return {"created_count":len(records),"message":f"Created {len(records)} testing punches."}
    finally:
        _developer_test_restore_scope(db,previous)


@app.delete("/api/developer/companies/{company_id}/testing/punches/{event_id}")
def developer_delete_testing_punch(company_id:int,event_id:int,developer=Depends(_require_developer),db:Session=Depends(get_db)):
    company, previous = _developer_test_company(db,company_id,developer)
    try:
        _require_developer_sandbox(company)
        event=db.query(models.PunchEvent).filter(models.PunchEvent.id==event_id,models.PunchEvent.company_id==company_id,models.PunchEvent.source=="testing").first()
        if event is None: raise HTTPException(status_code=404,detail="Testing punch not found")
        employee=db.query(models.Employee).filter(models.Employee.id==event.employee_id).first()
        work_date=attendance_work_date(db,event.occurred_at)
        related=db.query(models.AttendanceSession).filter((models.AttendanceSession.in_event_id==event_id)|(models.AttendanceSession.out_event_id==event_id)).all()
        for session in related:
            if session.in_event_id==event_id:
                session.status="void";session.resolved_by=developer["sub"];session.resolved_at=now_ist_naive();session.resolution_reason="Developer removed a test punch."
            elif session.out_event_id==event_id:
                session.out_event_id=None;session.ended_at=None;session.status="open"
        db.delete(event)
        _dev_audit(db,developer["sub"],"developer.testing_punch_deleted","punch_event",str(event_id),{"company_id":company_id,"employee_id":employee.id if employee else None})
        db.commit()
        if employee:
            from .session_service import get_or_reconcile_session
            settings=db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
            get_or_reconcile_session(db,employee,settings,now_ist_naive());db.commit();refresh_daily_record(db,employee,work_date)
        return {"message":"Testing punch deleted"}
    finally:
        _developer_test_restore_scope(db,previous)


# Phase 26 - SaaS overview and company management APIs
class DeveloperCompanyCreatePayload(BaseModel):
    company_name: str = Field(min_length=2, max_length=160)
    admin_username: str = Field(min_length=3, max_length=80)
    admin_password: str = Field(min_length=8, max_length=200)
class DeveloperCompanyEditPayload(BaseModel):
    name: str = Field(min_length=2, max_length=160)
class DeveloperCompanyStatusPayload(BaseModel):
    is_active: bool
    reason: str = Field(default="", max_length=1000)

@app.get("/api/developer/saas-overview")
def developer_saas_overview(period: str = "30d", developer=Depends(_require_developer), db: Session=Depends(get_db)):
    previous = _developer_unscoped(db)
    try:
        _phase28_restore_expired_companies(db)
        companies = db.query(models.Company).filter(models.Company.name != "AtendEase Developer Sandbox [Internal]").order_by(models.Company.created_at.desc()).all()
        usage_by_company = _company_usage_map(db, [company.id for company in companies])
        employees = sum(int(item["employees"]) for item in usage_by_company.values())
        accounts = sum(int(item["accounts"]) for item in usage_by_company.values())
        admins = sum(int(item["admins"]) for item in usage_by_company.values())
        recent_usage = {
            company_id: usage_by_company[company_id]
            for company_id in [company.id for company in companies[:8]]
        }
        active = sum(1 for c in companies if c.is_active)
        suspended = len(companies)-active
        now=datetime.utcnow()
        if period not in {"7d","30d","90d","12m","all"}: period="30d"
        if period=="7d": start=now-timedelta(days=6); bucket="day"
        elif period=="30d": start=now-timedelta(days=29); bucket="day"
        elif period=="90d": start=now-timedelta(days=89); bucket="day"
        elif period=="12m": start=now-timedelta(days=365); bucket="month"
        else: start=datetime.min; bucket="month"
        registrations={}
        for c in companies:
            dt=c.created_at
            if not dt or dt<start: continue
            key=dt.strftime("%Y-%m" if bucket=="month" else "%Y-%m-%d")
            registrations[key]=registrations.get(key,0)+1
        # Generate zero-value buckets for selected windows so chart gaps are explicit.
        if period!="all":
            if bucket=="day":
                cursor=start.date()
                while cursor<=now.date():
                    key=cursor.isoformat(); registrations.setdefault(key,0); cursor+=timedelta(days=1)
            else:
                cursor=start.date().replace(day=1)
                while cursor<=now.date():
                    key=cursor.strftime("%Y-%m"); registrations.setdefault(key,0)
                    cursor=(cursor.replace(year=cursor.year+1,month=1) if cursor.month==12 else cursor.replace(month=cursor.month+1))
        activity=db.query(models.DeveloperAuditLog).filter(models.DeveloperAuditLog.entity_type=="company").order_by(models.DeveloperAuditLog.created_at.desc()).limit(20).all()
        company_names={c.id:c.name for c in companies}
        recent_activity=[{"id":"audit-"+str(a.id),"action":a.action,"company_id":int(a.entity_id) if a.entity_id and a.entity_id.isdigit() else None,"company_name":company_names.get(int(a.entity_id), "Company") if a.entity_id and a.entity_id.isdigit() else "Platform","actor":a.actor_username,"details":a.details,"created_at":a.created_at.isoformat() if a.created_at else None} for a in activity]
        recent_activity.extend([{"id":"registration-"+str(c.id),"action":"company.registered","company_id":c.id,"company_name":c.name,"actor":"Registration","details":"Company workspace registered.","created_at":c.created_at.isoformat() if c.created_at else None} for c in companies if c.created_at])
        recent_activity.sort(key=lambda x:x.get("created_at") or "",reverse=True)
        recent_activity=recent_activity[:20]
        return {"period":period,"bucket":bucket,"stats":{"total_companies":len(companies),"active_companies":active,"suspended_companies":suspended,"total_employees":employees,"total_users":accounts,"total_admins":admins},
            "registrations":[{"period":k,"count":v} for k,v in sorted(registrations.items())],"status_breakdown":[{"status":"Active","count":active},{"status":"Suspended","count":suspended}],
            "recent_companies":[{"company_id":c.id,"company_name":c.name,"created_at":c.created_at.isoformat() if c.created_at else None,"is_active":c.is_active,**recent_usage[c.id]} for c in companies[:8]],
            "recent_activity":recent_activity,
            "attention":[{"company_id":c.id,"name":c.name,"reason":"Company is suspended","is_active":False,"created_at":c.created_at.isoformat() if c.created_at else None} for c in companies if not c.is_active][:8]}
    finally: _restore_scope(db,previous)

@app.get("/api/developer/companies/list")
def developer_company_list(search:str="",status:str="all",sort:str="created_desc",created_after:str="",created_before:str="",min_employees:int|None=None,max_employees:int|None=None,page:int=1,page_size:int=25,developer=Depends(_require_developer),db:Session=Depends(get_db)):
    previous=_developer_unscoped(db)
    try:
        _phase28_restore_expired_companies(db)
        q=db.query(models.Company).filter(models.Company.name != "AtendEase Developer Sandbox [Internal]")
        if search.strip():
            if search.strip().isdigit(): q=q.filter(models.Company.id==int(search.strip()))
            else: q=q.filter(models.Company.name.ilike(f"%{search.strip()}%"))
        if status=="active": q=q.filter(models.Company.is_active.is_(True))
        elif status=="suspended": q=q.filter(models.Company.is_active.is_(False))
        if created_after:
            try: q=q.filter(models.Company.created_at>=datetime.combine(date.fromisoformat(created_after),time.min))
            except ValueError: raise HTTPException(status_code=422,detail="created_after must be YYYY-MM-DD.")
        if created_before:
            try: q=q.filter(models.Company.created_at<=datetime.combine(date.fromisoformat(created_before),time.max))
            except ValueError: raise HTTPException(status_code=422,detail="created_before must be YYYY-MM-DD.")
        employee_count_query=db.query(models.Employee.company_id.label("company_id"),func.count(models.Employee.id).label("employee_count")).group_by(models.Employee.company_id).subquery()
        q=q.outerjoin(employee_count_query,models.Company.id==employee_count_query.c.company_id)
        activity_query=db.query(models.AuditLog.company_id.label("company_id"),func.max(models.AuditLog.created_at).label("last_activity")).group_by(models.AuditLog.company_id).subquery()
        punch_activity_query=db.query(models.PunchEvent.company_id.label("company_id"),func.max(models.PunchEvent.occurred_at).label("last_punch")).group_by(models.PunchEvent.company_id).subquery()
        q=q.outerjoin(activity_query,models.Company.id==activity_query.c.company_id).outerjoin(punch_activity_query,models.Company.id==punch_activity_query.c.company_id)
        last_activity_expr=case((activity_query.c.last_activity.is_(None),punch_activity_query.c.last_punch),(punch_activity_query.c.last_punch.is_(None),activity_query.c.last_activity),(punch_activity_query.c.last_punch>=activity_query.c.last_activity,punch_activity_query.c.last_punch),else_=activity_query.c.last_activity)
        if min_employees is not None: q=q.filter(func.coalesce(employee_count_query.c.employee_count,0)>=max(0,min_employees))
        if max_employees is not None: q=q.filter(func.coalesce(employee_count_query.c.employee_count,0)<=max(0,max_employees))
        sort_map={"name_asc":models.Company.name.asc(),"name_desc":models.Company.name.desc(),"created_asc":models.Company.created_at.asc(),"created_desc":models.Company.created_at.desc(),"employees_asc":func.coalesce(employee_count_query.c.employee_count,0).asc(),"employees_desc":func.coalesce(employee_count_query.c.employee_count,0).desc(),"last_activity_asc":last_activity_expr.asc(),"last_activity_desc":last_activity_expr.desc()}
        q=q.order_by(sort_map.get(sort,models.Company.created_at.desc()))
        total=q.count(); page=max(1,page); page_size=max(1,min(100,page_size))
        rows=q.offset((page-1)*page_size).limit(page_size).all()
        ids=[c.id for c in rows]
        usage_by_company = _company_usage_map(db, ids)
        activity_map={cid:dt for cid,dt in db.query(models.AuditLog.company_id,func.max(models.AuditLog.created_at)).filter(models.AuditLog.company_id.in_(ids)).group_by(models.AuditLog.company_id).all()} if ids else {}
        punch_map={cid:dt for cid,dt in db.query(models.PunchEvent.company_id,func.max(models.PunchEvent.occurred_at)).filter(models.PunchEvent.company_id.in_(ids)).group_by(models.PunchEvent.company_id).all()} if ids else {}
        last_activity_map={cid:max([dt for dt in (activity_map.get(cid),punch_map.get(cid)) if dt is not None]) if activity_map.get(cid) or punch_map.get(cid) else None for cid in ids}
        return {"total":total,"page":page,"page_size":page_size,"pages":max(1,(total+page_size-1)//page_size),"companies":[{"company_id":c.id,"name":c.name,"created_at":c.created_at.isoformat() if c.created_at else None,"last_activity":last_activity_map.get(c.id).isoformat() if last_activity_map.get(c.id) else None,"is_active":c.is_active,"suspension_reason":c.suspension_reason,"suspended_at":c.suspended_at.isoformat() if c.suspended_at else None,"suspended_by":c.suspended_by,"suspension_expires_at":c.suspension_expires_at.isoformat() if c.suspension_expires_at else None,**usage_by_company[c.id]} for c in rows]}
    finally: _restore_scope(db,previous)

@app.post("/api/developer/companies/create",status_code=201)
def developer_create_company(payload:DeveloperCompanyCreatePayload,developer=Depends(_require_developer),db:Session=Depends(get_db)):
    previous=_developer_unscoped(db)
    try:
        name=payload.company_name.strip()
        username=payload.admin_username.strip()
        if len(name)<2: raise HTTPException(status_code=422,detail="Company name must contain at least 2 non-whitespace characters.")
        if len(username)<3: raise HTTPException(status_code=422,detail="Admin username must contain at least 3 non-whitespace characters.")
        if db.query(models.AdminUser).filter(models.AdminUser.username==username).first(): raise HTTPException(status_code=409,detail="Username already exists.")
        company=models.Company(name=name,is_active=True); db.add(company); db.flush()
        starter=db.query(models.SubscriptionPlan).filter(models.SubscriptionPlan.name=="Free",models.SubscriptionPlan.is_active.is_(True)).first()
        if starter:
            company.plan_id=starter.id; company.max_employees=starter.max_employees; company.max_admins=starter.max_admins; company.storage_limit_mb=starter.storage_limit_mb
        user=models.AdminUser(username=username,password_hash=hash_password(payload.admin_password, min_length=8),role="admin",company_name=name,company_id=company.id,is_active=True)
        db.add(user); db.flush()
        _dev_audit(db,developer["sub"],"developer.company_created","company",str(company.id),{"name":name,"admin_username":username})
        db.commit(); return {"company_id":company.id,"name":company.name,"admin_username":username}
    except HTTPException: raise
    except IntegrityError as e: db.rollback(); raise HTTPException(status_code=409,detail="Company or account conflicts with existing data.") from e
    finally: _restore_scope(db,previous)

@app.get("/api/developer/companies/{company_id}/profile")
def developer_company_profile(company_id:int,developer=Depends(_require_developer),db:Session=Depends(get_db)):
    previous=_developer_unscoped(db)
    try:
        _phase28_restore_expired_companies(db, company_id)
        c=db.query(models.Company).filter(models.Company.id==company_id).first()
        if c is None: raise HTTPException(status_code=404,detail="Company not found.")
        emp=db.query(models.Employee).filter(models.Employee.company_id==c.id).all()
        admins=db.query(models.AdminUser).filter(models.AdminUser.company_id==c.id).all()
        punches=db.query(models.PunchEvent).filter(models.PunchEvent.company_id==c.id).count()
        recent_punches=db.query(models.PunchEvent).filter(models.PunchEvent.company_id==c.id).order_by(models.PunchEvent.occurred_at.desc()).limit(1).all()
        audit=db.query(models.AuditLog).filter(models.AuditLog.company_id==c.id).order_by(models.AuditLog.created_at.desc()).limit(30).all()
        latest_audit=db.query(func.max(models.AuditLog.created_at)).filter(models.AuditLog.company_id==c.id).scalar()
        latest_punch=db.query(func.max(models.PunchEvent.occurred_at)).filter(models.PunchEvent.company_id==c.id).scalar()
        last_activity=max([dt for dt in (latest_audit,latest_punch) if dt is not None]) if latest_audit or latest_punch else None
        plan=db.get(models.SubscriptionPlan,c.plan_id) if c.plan_id else None
        settings=db.query(models.AttendanceSettings).filter(models.AttendanceSettings.company_id==c.id).first()
        shifts=db.query(models.ShiftRule).filter(models.ShiftRule.company_id==c.id).all()
        developer_history=db.query(models.DeveloperAuditLog).filter(models.DeveloperAuditLog.entity_type=="company",models.DeveloperAuditLog.entity_id==str(c.id)).order_by(models.DeveloperAuditLog.created_at.desc()).limit(50).all()
        access_history=db.query(models.CompanySuspensionHistory).filter(models.CompanySuspensionHistory.company_id==c.id).order_by(models.CompanySuspensionHistory.created_at.desc()).limit(50).all()
        return {"company":{"company_id":c.id,"name":c.name,"created_at":c.created_at.isoformat() if c.created_at else None,"is_active":c.is_active,"plan_name":plan.name if plan else "Custom / unassigned","max_employees":c.max_employees,"max_admins":c.max_admins,"storage_limit_mb":c.storage_limit_mb,"subscription_starts_at":c.subscription_starts_at.isoformat() if c.subscription_starts_at else None,"subscription_expires_at":c.subscription_expires_at.isoformat() if c.subscription_expires_at else None,"subscription_status":_developer_subscription_status(c),"last_activity_at":last_activity.isoformat() if last_activity else None,"suspension_reason":c.suspension_reason,"suspended_at":c.suspended_at.isoformat() if c.suspended_at else None,"suspended_by":c.suspended_by,"suspension_expires_at":c.suspension_expires_at.isoformat() if c.suspension_expires_at else None},
        "developer_history":[{"id":x.id,"actor":x.actor_username,"action":x.action,"details":x.details,"created_at":x.created_at.isoformat() if x.created_at else None} for x in developer_history],
        "access_history":[{"id":x.id,"action":x.action,"previous_status":x.previous_status,"new_status":x.new_status,"reason":x.reason,"actor":x.actor_username,"actor_role":x.actor_role,"automatic":x.is_automatic,"suspension_expires_at":x.suspension_expires_at.isoformat() if x.suspension_expires_at else None,"created_at":x.created_at.isoformat() if x.created_at else None} for x in access_history],
        "employees":{"total":len(emp),"active":sum(x.is_active for x in emp),"inactive":sum(not x.is_active for x in emp),"items":[{"id":x.id,"employee_code":x.employee_code,"full_name":x.full_name,"is_active":x.is_active,"created_at":x.created_at.isoformat() if x.created_at else None} for x in emp[:100]]},
        "accounts":{"total":len(admins),"admins":sum(x.role=="admin" for x in admins),"items":[{"id":x.id,"username":x.username,"role":x.role,"is_active":x.is_active,"created_at":x.created_at.isoformat() if x.created_at else None} for x in admins]},
        "attendance":{"punch_events":punches,"latest_punch_at":recent_punches[0].occurred_at.isoformat() if recent_punches and recent_punches[0].occurred_at else None},
        "settings":{"attendance":({"standard_required_hours":settings.standard_required_hours,"night_required_hours":settings.night_required_hours,"night_window_start":settings.night_window_start.strftime("%H:%M"),"night_window_end":settings.night_window_end.strftime("%H:%M"),"night_window_enabled":settings.night_window_enabled,"ot_minimum_minutes":settings.ot_minimum_minutes,"ot_half_hour_threshold":settings.ot_half_hour_threshold,"attendance_day_start":settings.attendance_day_start.strftime("%H:%M")} if settings else None),"shifts":[{"id":x.id,"name":x.name,"required_hours":x.required_hours,"is_default":x.is_default,"is_active":x.is_active} for x in shifts]},
        "activity":[{"id":x.id,"actor_username":x.actor_username,"action":x.action,"entity_type":x.entity_type,"entity_id":x.entity_id,"details":x.details,"created_at":x.created_at.isoformat() if x.created_at else None} for x in audit]}
    finally: _restore_scope(db,previous)


# ---------------------------------------------------------------------------
# Phase 28 — Developer-only company access and platform user management
# ---------------------------------------------------------------------------

class DeveloperCompanySuspendPayload(BaseModel):
    reason: str = Field(min_length=5, max_length=1000)
    expires_at: datetime | None = None


class DeveloperCompanyReactivatePayload(BaseModel):
    reason: str = Field(default="Access restored by Developer.", max_length=1000)


class DeveloperCompanySuspensionEditPayload(BaseModel):
    reason: str = Field(min_length=5, max_length=1000)
    expires_at: datetime | None = None


class DeveloperUserActionPayload(BaseModel):
    reason: str = Field(default="", max_length=1000)


class DeveloperUserLockPayload(BaseModel):
    duration_minutes: int = Field(ge=1, le=525600)
    reason: str = Field(min_length=3, max_length=1000)


class DeveloperUserEventFilter(BaseModel):
    pass


def _phase28_utc_naive(value: datetime | None) -> datetime | None:
    if value is None:
        return None
    if value.tzinfo is not None:
        return value.astimezone(ZoneInfo("UTC")).replace(tzinfo=None)
    return value


def _phase28_client_ip(request: Request | None) -> str | None:
    return request.client.host if request and request.client else None


def _phase28_restore_expired_companies(db: Session, company_id: int | None = None) -> int:
    now = datetime.utcnow()
    query = db.query(models.Company).filter(
        models.Company.is_active.is_(False),
        models.Company.suspension_expires_at.is_not(None),
        models.Company.suspension_expires_at <= now,
    )
    if company_id is not None:
        query = query.filter(models.Company.id == company_id)
    expired = query.with_for_update().all()
    for company in expired:
        previous_expiry = company.suspension_expires_at
        reason = company.suspension_reason or "Temporary company suspension expired."
        company.is_active = True
        company.suspension_reason = None
        company.suspended_at = None
        company.suspended_by = None
        company.suspension_expires_at = None
        db.add(models.CompanySuspensionHistory(
            company_id=company.id,
            company_name_snapshot=company.name,
            previous_status="suspended",
            new_status="active",
            action="suspension_expired",
            reason=reason,
            actor_username="system",
            actor_role="system",
            suspension_expires_at=previous_expiry,
            is_automatic=True,
        ))
        _dev_audit(db, "system", "company.suspension_expired", "company", str(company.id),
            {"company_name": company.name, "reason": reason, "automatic": True})
    if expired:
        db.commit()
    return len(expired)


def _phase28_company_or_404(db: Session, company_id: int):
    _phase28_restore_expired_companies(db, company_id)
    company = db.query(models.Company).filter(models.Company.id == company_id).with_for_update().first()
    if company is None:
        raise HTTPException(status_code=404, detail="Company not found.")
    return company


def _phase28_record_company_status(
    db: Session, company: models.Company, actor: str, action: str,
    previous_status: str, new_status: str, reason: str,
    expires_at: datetime | None = None, automatic: bool = False,
):
    db.add(models.CompanySuspensionHistory(
        company_id=company.id,
        company_name_snapshot=company.name,
        previous_status=previous_status,
        new_status=new_status,
        action=action,
        reason=reason,
        actor_username=actor,
        actor_role="system" if automatic else "developer",
        suspension_expires_at=expires_at,
        is_automatic=automatic,
    ))
    _dev_audit(db, actor, action, "company", str(company.id), {
        "company_name": company.name,
        "previous_status": previous_status,
        "new_status": new_status,
        "reason": reason,
        "suspension_expires_at": expires_at.isoformat() if expires_at else None,
        "automatic": automatic,
    })


def _phase28_user_event(
    db: Session, user: models.AdminUser, event_type: str, actor: str,
    actor_role: str = "developer", result: str = "success",
    reason: str | None = None, ip_address: str | None = None,
):
    db.add(models.PlatformUserEvent(
        user_id=user.id, company_id=user.company_id, username=user.username,
        role=user.role, event_type=event_type, result=result, reason=reason,
        ip_address=ip_address, actor_username=actor, actor_role=actor_role,
    ))


def _phase28_revoke_sessions(db: Session, user: models.AdminUser, actor: str, reason: str) -> int:
    now = datetime.utcnow()
    active = db.query(models.UserSession).filter(
        models.UserSession.user_id == user.id,
        models.UserSession.revoked_at.is_(None),
        models.UserSession.expires_at > now,
    ).all()
    for session in active:
        session.revoked_at = now
        session.revoked_by = actor
        session.revocation_reason = reason
    # Token-version invalidation also invalidates legacy signed tokens which
    # predate persistent session records.
    user.token_version = int(user.token_version or 0) + 1
    return len(active)


def _phase28_user_or_404(db: Session, user_id: int):
    user = db.query(models.AdminUser).filter(models.AdminUser.id == user_id).with_for_update().first()
    if user is None:
        raise HTTPException(status_code=404, detail="User account not found.")
    if user.role == "developer":
        raise HTTPException(status_code=403, detail="Developer identities are managed through platform environment credentials.")
    return user


@app.post("/api/developer/companies/{company_id}/access/suspend")
def developer_suspend_company(
    company_id: int, payload: DeveloperCompanySuspendPayload,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        company = _phase28_company_or_404(db, company_id)
        if not company.is_active:
            raise HTTPException(status_code=409, detail="Company access is already suspended.")
        reason = payload.reason.strip()
        if len(reason) < 5:
            raise HTTPException(status_code=422, detail="Enter a suspension reason of at least 5 characters.")
        expires_at = _phase28_utc_naive(payload.expires_at)
        now = datetime.utcnow()
        if expires_at and expires_at <= now:
            raise HTTPException(status_code=422, detail="Suspension expiry must be in the future.")
        company.is_active = False
        company.suspension_reason = reason
        company.suspended_at = now
        company.suspended_by = developer["sub"]
        company.suspension_expires_at = expires_at
        _phase28_record_company_status(db, company, developer["sub"], "company_suspended",
            "active", "suspended", reason, expires_at)
        db.commit()
        return {"message": "Company access suspended.", "company_id": company.id,
            "is_active": False, "suspension_reason": reason,
            "suspended_at": now.isoformat(), "suspension_expires_at": expires_at.isoformat() if expires_at else None}
    finally:
        _restore_scope(db, previous)


@app.post("/api/developer/companies/{company_id}/access/reactivate")
def developer_reactivate_company(
    company_id: int, payload: DeveloperCompanyReactivatePayload,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        company = _phase28_company_or_404(db, company_id)
        if company.is_active:
            raise HTTPException(status_code=409, detail="Company access is already active.")
        reason = payload.reason.strip() or "Access restored by Developer."
        old_expiry = company.suspension_expires_at
        old_reason = company.suspension_reason or reason
        company.is_active = True
        company.suspension_reason = None
        company.suspended_at = None
        company.suspended_by = None
        company.suspension_expires_at = None
        _phase28_record_company_status(db, company, developer["sub"], "company_reactivated",
            "suspended", "active", reason or old_reason, old_expiry)
        db.commit()
        return {"message": "Company access reactivated.", "company_id": company.id, "is_active": True}
    finally:
        _restore_scope(db, previous)


@app.patch("/api/developer/companies/{company_id}/access/suspension")
def developer_edit_company_suspension(
    company_id: int, payload: DeveloperCompanySuspensionEditPayload,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        company = _phase28_company_or_404(db, company_id)
        if company.is_active:
            raise HTTPException(status_code=409, detail="Only a suspended company has editable suspension details.")
        reason = payload.reason.strip()
        expires_at = _phase28_utc_naive(payload.expires_at)
        now = datetime.utcnow()
        if expires_at and expires_at <= now:
            raise HTTPException(status_code=422, detail="Suspension expiry must be in the future.")
        old_expiry = company.suspension_expires_at
        company.suspension_reason = reason
        company.suspension_expires_at = expires_at
        _phase28_record_company_status(db, company, developer["sub"], "company_suspension_updated",
            "suspended", "suspended", reason, expires_at)
        db.commit()
        return {"message": "Suspension details updated.", "company_id": company.id,
            "suspension_reason": reason, "suspension_expires_at": expires_at.isoformat() if expires_at else None}
    finally:
        _restore_scope(db, previous)


@app.get("/api/developer/companies/{company_id}/access-history")
def developer_company_access_history(
    company_id: int, page: int = 1, page_size: int = 25,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        company = _phase28_company_or_404(db, company_id)
        query = db.query(models.CompanySuspensionHistory).filter(
            models.CompanySuspensionHistory.company_id == company.id)
        total = query.count()
        page = max(1, page)
        page_size = max(1, min(100, page_size))
        rows = query.order_by(models.CompanySuspensionHistory.created_at.desc(),
            models.CompanySuspensionHistory.id.desc()).offset((page - 1) * page_size).limit(page_size).all()
        return {"total": total, "page": page, "page_size": page_size,
            "pages": max(1, (total + page_size - 1) // page_size),
            "history": [{"id": row.id, "company_id": row.company_id,
                "company_name": row.company_name_snapshot, "previous_status": row.previous_status,
                "new_status": row.new_status, "action": row.action, "reason": row.reason,
                "actor": row.actor_username, "actor_role": row.actor_role,
                "created_at": row.created_at.isoformat() if row.created_at else None,
                "suspension_expires_at": row.suspension_expires_at.isoformat() if row.suspension_expires_at else None,
                "automatic": row.is_automatic} for row in rows]}
    finally:
        _restore_scope(db, previous)


@app.get("/api/developer/users")
def developer_list_users(
    search: str = "", company_id: int | None = None, role: str = "all",
    status: str = "all", sort: str = "created_desc", page: int = 1, page_size: int = 25,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        _phase28_restore_expired_companies(db)
        now = datetime.utcnow()
        query = db.query(models.AdminUser, models.Company).join(
            models.Company, models.Company.id == models.AdminUser.company_id)
        if search.strip():
            term = f"%{search.strip()}%"
            query = query.filter((models.AdminUser.username.ilike(term)) | (models.Company.name.ilike(term)))
        if company_id is not None:
            query = query.filter(models.AdminUser.company_id == company_id)
        if role in {"admin", "terminal"}:
            query = query.filter(models.AdminUser.role == role)
        elif role == "developer":
            query = query.filter(models.AdminUser.role == "developer")
        elif role != "all":
            raise HTTPException(status_code=422, detail="Unsupported role filter.")
        cutoff_map = {"inactive_7d": 7, "inactive_30d": 30, "inactive_90d": 90}
        if status == "active":
            query = query.filter(models.AdminUser.is_active.is_(True),
                (models.AdminUser.locked_until.is_(None)) | (models.AdminUser.locked_until <= now),
                models.AdminUser.force_password_reset.is_(False))
        elif status == "deactivated":
            query = query.filter(models.AdminUser.is_active.is_(False))
        elif status == "locked":
            query = query.filter(models.AdminUser.is_active.is_(True), models.AdminUser.locked_until > now)
        elif status == "password_reset_required":
            query = query.filter(models.AdminUser.force_password_reset.is_(True))
        elif status == "never_logged_in":
            query = query.filter(models.AdminUser.last_login_at.is_(None),
                models.AdminUser.login_tracking_started_at.is_not(None))
        elif status == "login_unknown":
            query = query.filter(models.AdminUser.last_login_at.is_(None),
                models.AdminUser.login_tracking_started_at.is_(None))
        elif status in cutoff_map:
            query = query.filter(models.AdminUser.last_login_at.is_not(None),
                models.AdminUser.last_login_at <= now - timedelta(days=cutoff_map[status]))
        elif status != "all":
            raise HTTPException(status_code=422, detail="Unsupported account status filter.")
        sort_map = {
            "username": models.AdminUser.username.asc(),
            "created_asc": models.AdminUser.created_at.asc(),
            "created_desc": models.AdminUser.created_at.desc(),
            "last_login_asc": models.AdminUser.last_login_at.asc().nullsfirst(),
            "last_login_desc": models.AdminUser.last_login_at.desc().nullslast(),
            "role": models.AdminUser.role.asc(),
            "company": models.Company.name.asc(),
        }
        if sort not in sort_map:
            raise HTTPException(status_code=422, detail="Unsupported sort order.")
        query = query.order_by(sort_map[sort], models.AdminUser.id.asc())
        total = query.count()
        page = max(1, page)
        page_size = max(1, min(100, page_size))
        rows = query.offset((page - 1) * page_size).limit(page_size).all()
        users = []
        for user, company in rows:
            locked = bool(user.locked_until and user.locked_until > now)
            status_label = "Deactivated" if not user.is_active else (
                "Locked" if locked else ("Password Reset Required" if user.force_password_reset else "Active"))
            if not user.last_login_at and not user.login_tracking_started_at:
                login_state = "unknown"
            elif not user.last_login_at:
                login_state = "never"
            else:
                login_state = "known"
            users.append({"id": user.id, "username": user.username, "role": user.role,
                "company_id": user.company_id, "company_name": company.name,
                "is_active": user.is_active, "status": status_label,
                "created_at": user.created_at.isoformat() if user.created_at else None,
                "last_login_at": user.last_login_at.isoformat() if user.last_login_at else None,
                "last_activity_at": user.last_activity_at.isoformat() if user.last_activity_at else None,
                "locked_until": user.locked_until.isoformat() if user.locked_until else None,
                "force_password_reset": bool(user.force_password_reset),
                "failed_login_attempts": int(user.failed_login_attempts or 0),
                "login_state": login_state})
        return {"total": total, "page": page, "page_size": page_size,
            "pages": max(1, (total + page_size - 1) // page_size), "users": users}
    finally:
        _restore_scope(db, previous)


@app.get("/api/developer/users/{user_id}")
def developer_user_profile(
    user_id: int, developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        user = _phase28_user_or_404(db, user_id)
        company = db.get(models.Company, user.company_id)
        now = datetime.utcnow()
        sessions = db.query(models.UserSession).filter(models.UserSession.user_id == user.id).order_by(
            models.UserSession.created_at.desc()).limit(50).all()
        events = db.query(models.PlatformUserEvent).filter(models.PlatformUserEvent.user_id == user.id).order_by(
            models.PlatformUserEvent.created_at.desc(), models.PlatformUserEvent.id.desc()).limit(50).all()
        active_sessions = sum(1 for session in sessions if session.revoked_at is None and session.expires_at > now)
        is_locked = bool(user.locked_until and user.locked_until > now)
        return {"user": {"id": user.id, "username": user.username, "role": user.role,
            "company_id": user.company_id, "company_name": company.name if company else user.company_name,
            "is_active": user.is_active, "status": "Deactivated" if not user.is_active else (
                "Locked" if is_locked else ("Password Reset Required" if user.force_password_reset else "Active")),
            "created_at": user.created_at.isoformat() if user.created_at else None,
            "last_login_at": user.last_login_at.isoformat() if user.last_login_at else None,
            "last_activity_at": user.last_activity_at.isoformat() if user.last_activity_at else None},
            "security": {"failed_login_attempts": int(user.failed_login_attempts or 0),
                "locked_at": user.locked_at.isoformat() if user.locked_at else None,
                "locked_until": user.locked_until.isoformat() if user.locked_until else None,
                "lock_reason": user.lock_reason, "is_locked": is_locked,
                "force_password_reset": bool(user.force_password_reset),
                "password_reset_requested_at": user.password_reset_requested_at.isoformat() if user.password_reset_requested_at else None,
                "active_sessions": active_sessions, "session_records": len(sessions),
                "login_tracking_started_at": user.login_tracking_started_at.isoformat() if user.login_tracking_started_at else None},
            "sessions": [{"session_id": session.session_id, "created_at": session.created_at.isoformat() if session.created_at else None,
                "last_activity_at": session.last_activity_at.isoformat() if session.last_activity_at else None,
                "expires_at": session.expires_at.isoformat() if session.expires_at else None,
                "ip_address": session.ip_address, "revoked_at": session.revoked_at.isoformat() if session.revoked_at else None,
                "status": "Revoked" if session.revoked_at else ("Expired" if session.expires_at <= now else "Active")}
                for session in sessions],
            "events": [{"id": event.id, "event_type": event.event_type, "result": event.result,
                "reason": event.reason, "ip_address": event.ip_address, "actor": event.actor_username,
                "actor_role": event.actor_role, "created_at": event.created_at.isoformat() if event.created_at else None}
                for event in events]}
    finally:
        _restore_scope(db, previous)


@app.get("/api/developer/users/{user_id}/sessions")
def developer_user_sessions(
    user_id: int, page: int = 1, page_size: int = 25,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        user = _phase28_user_or_404(db, user_id)
        query = db.query(models.UserSession).filter(models.UserSession.user_id == user.id)
        total = query.count()
        page, page_size = max(1, page), max(1, min(100, page_size))
        rows = query.order_by(models.UserSession.created_at.desc()).offset((page - 1) * page_size).limit(page_size).all()
        now = datetime.utcnow()
        return {"total": total, "page": page, "page_size": page_size,
            "sessions": [{"session_id": row.session_id, "created_at": row.created_at.isoformat(),
                "last_activity_at": row.last_activity_at.isoformat() if row.last_activity_at else None,
                "expires_at": row.expires_at.isoformat(), "ip_address": row.ip_address,
                "revoked_at": row.revoked_at.isoformat() if row.revoked_at else None,
                "status": "Revoked" if row.revoked_at else ("Expired" if row.expires_at <= now else "Active")}
                for row in rows]}
    finally:
        _restore_scope(db, previous)


@app.get("/api/developer/users/{user_id}/events")
def developer_user_events(
    user_id: int, page: int = 1, page_size: int = 25,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        user = _phase28_user_or_404(db, user_id)
        query = db.query(models.PlatformUserEvent).filter(models.PlatformUserEvent.user_id == user.id)
        total = query.count()
        page, page_size = max(1, page), max(1, min(100, page_size))
        rows = query.order_by(models.PlatformUserEvent.created_at.desc()).offset((page - 1) * page_size).limit(page_size).all()
        return {"total": total, "page": page, "page_size": page_size,
            "events": [{"id": row.id, "event_type": row.event_type, "result": row.result,
                "reason": row.reason, "ip_address": row.ip_address, "actor": row.actor_username,
                "actor_role": row.actor_role, "created_at": row.created_at.isoformat() if row.created_at else None}
                for row in rows]}
    finally:
        _restore_scope(db, previous)


@app.post("/api/developer/users/{user_id}/deactivate")
def developer_deactivate_user(
    user_id: int, payload: DeveloperUserActionPayload,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        user = _phase28_user_or_404(db, user_id)
        if not user.is_active:
            raise HTTPException(status_code=409, detail="Account is already deactivated.")
        user.is_active = False
        user.deactivated_at = datetime.utcnow()
        reason = payload.reason.strip() or "Account deactivated by Developer."
        count = _phase28_revoke_sessions(db, user, developer["sub"], reason)
        _phase28_user_event(db, user, "account.deactivated", developer["sub"], reason=reason)
        _dev_audit(db, developer["sub"], "user.account_deactivated", "admin_user", str(user.id),
            {"username": user.username, "company_id": user.company_id, "reason": reason, "sessions_revoked": count})
        db.commit()
        return {"message": "Account deactivated and existing sessions revoked.", "revoked_sessions": count}
    finally:
        _restore_scope(db, previous)


@app.post("/api/developer/users/{user_id}/reactivate")
def developer_reactivate_user(
    user_id: int, payload: DeveloperUserActionPayload,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        user = _phase28_user_or_404(db, user_id)
        if user.is_active:
            raise HTTPException(status_code=409, detail="Account is already active.")
        user.is_active = True
        user.deactivated_at = None
        user.token_version = int(user.token_version or 0) + 1
        reason = payload.reason.strip() or "Account reactivated by Developer."
        _phase28_user_event(db, user, "account.reactivated", developer["sub"], reason=reason)
        _dev_audit(db, developer["sub"], "user.account_reactivated", "admin_user", str(user.id),
            {"username": user.username, "company_id": user.company_id, "reason": reason})
        db.commit()
        return {"message": "Account reactivated. User must sign in again."}
    finally:
        _restore_scope(db, previous)


@app.post("/api/developer/users/{user_id}/lock")
def developer_lock_user(
    user_id: int, payload: DeveloperUserLockPayload,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        user = _phase28_user_or_404(db, user_id)
        if not user.is_active:
            raise HTTPException(status_code=409, detail="Reactivate the account before applying a temporary lock.")
        now = datetime.utcnow()
        user.locked_at = now
        user.locked_until = now + timedelta(minutes=payload.duration_minutes)
        user.lock_reason = payload.reason.strip()
        count = _phase28_revoke_sessions(db, user, developer["sub"], user.lock_reason)
        _phase28_user_event(db, user, "account.locked", developer["sub"], reason=user.lock_reason)
        _dev_audit(db, developer["sub"], "user.account_locked", "admin_user", str(user.id),
            {"username": user.username, "company_id": user.company_id, "reason": user.lock_reason,
             "locked_until": user.locked_until.isoformat(), "sessions_revoked": count})
        db.commit()
        return {"message": "Account locked and existing sessions revoked.",
            "locked_until": user.locked_until.isoformat(), "revoked_sessions": count}
    finally:
        _restore_scope(db, previous)


@app.post("/api/developer/users/{user_id}/unlock")
def developer_unlock_user(
    user_id: int, payload: DeveloperUserActionPayload,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        user = _phase28_user_or_404(db, user_id)
        if not user.locked_until:
            raise HTTPException(status_code=409, detail="Account is not locked.")
        reason = payload.reason.strip() or "Account unlocked by Developer."
        user.locked_at = None
        user.locked_until = None
        user.lock_reason = None
        _phase28_user_event(db, user, "account.unlocked", developer["sub"], reason=reason)
        _dev_audit(db, developer["sub"], "user.account_unlocked", "admin_user", str(user.id),
            {"username": user.username, "company_id": user.company_id, "reason": reason})
        db.commit()
        return {"message": "Account unlocked. User must sign in again."}
    finally:
        _restore_scope(db, previous)


@app.post("/api/developer/users/{user_id}/force-password-reset")
def developer_force_password_reset(
    user_id: int, payload: DeveloperUserActionPayload,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        user = _phase28_user_or_404(db, user_id)
        user.force_password_reset = True
        user.password_reset_requested_at = datetime.utcnow()
        reason = payload.reason.strip() or "Password reset required by Developer."
        count = _phase28_revoke_sessions(db, user, developer["sub"], reason)
        _phase28_user_event(db, user, "password.reset_required", developer["sub"], reason=reason)
        _dev_audit(db, developer["sub"], "user.force_password_reset_enabled", "admin_user", str(user.id),
            {"username": user.username, "company_id": user.company_id, "reason": reason, "sessions_revoked": count})
        db.commit()
        return {"message": "Password change is required at the next login.", "revoked_sessions": count}
    finally:
        _restore_scope(db, previous)


@app.post("/api/developer/users/{user_id}/revoke-sessions")
def developer_revoke_user_sessions(
    user_id: int, payload: DeveloperUserActionPayload,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        user = _phase28_user_or_404(db, user_id)
        reason = payload.reason.strip() or "Sessions revoked by Developer."
        count = _phase28_revoke_sessions(db, user, developer["sub"], reason)
        _phase28_user_event(db, user, "session.revoked", developer["sub"], reason=reason)
        _dev_audit(db, developer["sub"], "user.sessions_revoked", "admin_user", str(user.id),
            {"username": user.username, "company_id": user.company_id, "reason": reason, "sessions_revoked": count})
        db.commit()
        return {"message": "All active sessions revoked.", "revoked_sessions": count}
    finally:
        _restore_scope(db, previous)


@app.get("/api/developer/user-events")
def developer_platform_user_events(
    company_id: int | None = None, event_type: str = "all", result: str = "all",
    start_date: str = "", end_date: str = "", page: int = 1, page_size: int = 50,
    developer=Depends(_require_developer), db: Session = Depends(get_db),
):
    previous = _developer_unscoped(db)
    try:
        query = db.query(models.PlatformUserEvent)
        if company_id is not None:
            query = query.filter(models.PlatformUserEvent.company_id == company_id)
        if event_type != "all":
            query = query.filter(models.PlatformUserEvent.event_type == event_type)
        if result in {"success", "failure"}:
            query = query.filter(models.PlatformUserEvent.result == result)
        elif result != "all":
            raise HTTPException(status_code=422, detail="Unsupported result filter.")
        if start_date:
            try:
                query = query.filter(models.PlatformUserEvent.created_at >= datetime.combine(date.fromisoformat(start_date), time.min))
            except ValueError as exc:
                raise HTTPException(status_code=422, detail="start_date must be YYYY-MM-DD.") from exc
        if end_date:
            try:
                query = query.filter(models.PlatformUserEvent.created_at <= datetime.combine(date.fromisoformat(end_date), time.max))
            except ValueError as exc:
                raise HTTPException(status_code=422, detail="end_date must be YYYY-MM-DD.") from exc
        total = query.count()
        page, page_size = max(1, page), max(1, min(200, page_size))
        rows = query.order_by(models.PlatformUserEvent.created_at.desc(), models.PlatformUserEvent.id.desc()).offset((page - 1) * page_size).limit(page_size).all()
        return {"total": total, "page": page, "page_size": page_size,
            "pages": max(1, (total + page_size - 1) // page_size),
            "events": [{"id": row.id, "user_id": row.user_id, "username": row.username,
                "role": row.role, "company_id": row.company_id, "event_type": row.event_type,
                "result": row.result, "reason": row.reason, "ip_address": row.ip_address,
                "actor": row.actor_username, "actor_role": row.actor_role,
                "created_at": row.created_at.isoformat() if row.created_at else None}
                for row in rows]}
    finally:
        _restore_scope(db, previous)
