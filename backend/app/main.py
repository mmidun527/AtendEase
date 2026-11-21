import os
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
from datetime import time, datetime, date, timedelta
from zoneinfo import ZoneInfo
from math import ceil
from contextlib import asynccontextmanager

import cv2
import numpy as np
from fastapi import FastAPI, Depends, HTTPException, UploadFile, File, Form
from fastapi.middleware.cors import CORSMiddleware
from sqlalchemy import text, inspect, update
from sqlalchemy.orm import Session
from sqlalchemy.exc import IntegrityError

from .database import Base, engine, get_db, SessionLocal
from . import models
from .report_service import build_monthly_report, build_advanced_monthly_report
from .report_export import create_monthly_workbook
from .attendance_management import build_attendance_rows, build_attendance_analytics, query_punch_events, export_rows
from fastapi.responses import StreamingResponse
from .attendance_service import now_ist_naive, next_punch_for_employee, employee_day_summary, refresh_daily_record, attendance_work_date
from .face_service import build_template, recognize, detect_face_count, FaceModelUnavailable, FaceProcessingError
from .auth_service import get_current_admin, require_admin, verify_password, issue_token, hash_password
from .department_service import ensure_initial_assignment, change_employee_department, india_business_date
from .settings_service import (ensure_settings_baseline, settings_for_date, save_settings_revision, assign_employee_shift, apply_weekly_schedule, current_weekly_schedule, create_annual_holiday, deactivate_annual_holiday, india_today)
from .schemas import (
    HealthResponse, DepartmentCreate, DepartmentRead, DepartmentUpdate, DepartmentDeactivate, EmployeeDepartmentAssignmentRequest,
    EmployeeCreate, EmployeeUpdate, EmployeeRead, PunchCreate, AutoPunchPayload, PendingPunchResolutionPayload
)

APP_VERSION = "0.16.0"
BASE_DIR = Path(__file__).resolve().parents[1]
PRIVATE_DATA_DIR = Path(os.getenv("PRIVATE_DATA_DIR", str(BASE_DIR / "private_data")))
ENROLLMENT_DIR = PRIVATE_DATA_DIR / "face_enrollment"
MAX_IMAGE_BYTES = 5 * 1024 * 1024
MAX_IMAGES_PER_EMPLOYEE = 10
ALLOWED_CONTENT_TYPES = {"image/jpeg", "image/png", "image/webp"}

logger = logging.getLogger("attendease.phase15")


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
                settings = settings_for_date(db, now.date(), company_id)
                if settings is None:
                    settings = models.AttendanceSettings(company_id=company_id)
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
            additions = {"is_active":"BOOLEAN NOT NULL DEFAULT TRUE","plan_id":"INTEGER", "max_employees":"INTEGER NOT NULL DEFAULT 25", "max_admins":"INTEGER NOT NULL DEFAULT 1", "storage_limit_mb":"INTEGER NOT NULL DEFAULT 250", "subscription_expires_at":"TIMESTAMP NULL"}
            for column, definition in additions.items():
                if column not in company_columns:
                    connection.execute(text(f"ALTER TABLE companies ADD COLUMN {column} {definition}"))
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
        if "shift_rules" in tables:
            cols = {c["name"] for c in inspect(engine).get_columns("shift_rules")}
            for column, definition in {
                "start_time": "TIME NULL",
                "end_time": "TIME NULL",
                "grace_period_minutes": "INTEGER NOT NULL DEFAULT 0",
            }.items():
                if column not in cols:
                    connection.execute(text(f"ALTER TABLE shift_rules ADD COLUMN {column} {definition}"))
        if "attendance_calendar_days" in tables:
            cols = {c["name"] for c in inspect(engine).get_columns("attendance_calendar_days")}
            for column, definition in {
                "source": "VARCHAR(30) NOT NULL DEFAULT 'manual'",
                "source_record_id": "INTEGER NULL",
            }.items():
                if column not in cols:
                    connection.execute(text(f"ALTER TABLE attendance_calendar_days ADD COLUMN {column} {definition}"))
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
        companies = db.query(models.Company).order_by(models.Company.id.asc()).all()
        for company in companies:
            setting = db.query(models.AttendanceSettings).filter(
                models.AttendanceSettings.company_id == company.id
            ).order_by(models.AttendanceSettings.id.asc()).first()
            if setting is None:
                setting = models.AttendanceSettings(company_id=company.id)
                db.add(setting)
                db.flush()
            ensure_settings_baseline(db, setting)
        if not companies and db.query(models.AttendanceSettings).count() == 0:
            setting = models.AttendanceSettings(company_id=1)
            db.add(setting)
            db.flush()
            ensure_settings_baseline(db, setting)
        db.commit()
        if db.query(models.SubscriptionPlan).count() == 0:
            db.add_all([
                models.SubscriptionPlan(name="Starter", monthly_price=499, annual_price=4990, max_employees=25, max_admins=2, storage_limit_mb=250, features_json='["Attendance","Monthly reports","Excel export"]'),
                models.SubscriptionPlan(name="Growth", monthly_price=999, annual_price=9990, max_employees=75, max_admins=5, storage_limit_mb=1000, features_json='["Attendance","Monthly reports","Excel export","Multiple administrators"]'),
                models.SubscriptionPlan(name="Business", monthly_price=1999, annual_price=19990, max_employees=200, max_admins=15, storage_limit_mb=5000, features_json='["Attendance","Monthly reports","Excel export","Priority support"]'),
            ])
            db.commit()
        if db.query(models.ShiftRule).count() == 0:
            db.add_all([
                models.ShiftRule(name="Standard shift", required_hours=8,
                                 applies_from=time(0, 0), is_default=True),
                models.ShiftRule(name="Evening shift", required_hours=7,
                                 applies_from=time(19, 0), is_default=False),
            ])
            db.commit()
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



# ---------------- CORS CONFIGURATION ----------------

allowed_origins = os.getenv(
    "CORS_ORIGINS",
    "https://atend-ease.vercel.app,http://localhost:5173,http://127.0.0.1:5173"
).split(",")

app.add_middleware(
    CORSMiddleware,
    allow_origins=[origin.strip().rstrip("/") for origin in allowed_origins if origin.strip()],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.get("/")
def root():
    return {"message": "Employee Attendance API is running", "docs": "/docs", "version": APP_VERSION}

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
    employees = db.query(models.Employee).all()
    employee_ids = [employee.id for employee in employees]
    template_ids = {
        row[0] for row in db.query(models.FaceTemplate.employee_id).filter(
            models.FaceTemplate.employee_id.in_(employee_ids or [-1])
        ).distinct().all()
    }
    active = [employee for employee in employees if employee.is_active]
    inactive = len(employees) - len(active)
    completed = sum(1 for employee in employees if employee.id in template_ids)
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

    query = db.query(models.Employee)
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

@app.post("/api/employees", response_model=EmployeeRead, status_code=201)
def create_employee(payload: EmployeeCreate, db: Session = Depends(get_db), admin=Depends(require_admin)):
    code = payload.employee_code.strip().upper()
    name = payload.full_name.strip()
    if not code or not name:
        raise HTTPException(status_code=422, detail="Employee ID and name are required")

    company = db.get(models.Company, admin.company_id)
    employee_count = db.query(models.Employee).filter(models.Employee.company_id == admin.company_id).count()
    if company and employee_count >= company.max_employees:
        raise HTTPException(status_code=403, detail=f"Employee limit reached for your subscription ({company.max_employees}). Contact AttendEase support to upgrade.")
    if db.query(models.Employee).filter(
        models.Employee.employee_code == code
    ).first():
        raise HTTPException(status_code=409, detail="Employee ID already exists")

    if payload.department_id is not None:
        department = db.query(models.Department).filter(
            models.Department.id == payload.department_id,
            models.Department.company_id == admin.company_id,
            models.Department.is_active.is_(True),
        ).first()
        if department is None:
            raise HTTPException(status_code=404, detail="Department not found")

    employee = models.Employee(
        employee_code=code,
        full_name=name,
        department_id=payload.department_id,
        company_id=admin.company_id,
    )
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


def _preview_employee_import(content: bytes, filename: str, db: Session) -> dict:
    parsed = _employee_import_rows(content, filename)
    existing_codes = {
        str(code).strip().upper()
        for (code,) in db.query(models.Employee.employee_code).all()
    }
    existing_names = {
        str(name).strip().casefold()
        for (name,) in db.query(models.Employee.full_name).all()
    }
    departments = {
        department.name.strip().casefold(): department.id
        for department in db.query(models.Department).filter(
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
    query = db.query(models.Employee)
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
    return _preview_employee_import(content, file.filename or "", db)


@app.post("/api/employees/import")
async def import_employees(
    file: UploadFile = File(...),
    db: Session = Depends(get_db), admin=Depends(require_admin),
):
    content = await file.read()
    await file.close()
    if not content or len(content) > 10 * 1024 * 1024:
        raise HTTPException(status_code=413, detail="Employee import file must be between 1 byte and 10 MB")
    preview = _preview_employee_import(content, file.filename or "", db)
    accepted = [row for row in preview["rows"] if row["valid"]]
    company = db.get(models.Company, admin.company_id)
    current_count = db.query(models.Employee).count()
    capacity = max(0, (company.max_employees - current_count)) if company else len(accepted)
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
            failed.append({
                "row_number": row["row_number"], "employee_code": row["employee_code"],
                "status": "failed", "message": "Employee ID conflicts with an existing record",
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
        models.Employee.id == employee_id
    ).first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Employee not found")
    if history_days < 7 or history_days > 90:
        raise HTTPException(status_code=422, detail="History days must be between 7 and 90")

    today = attendance_work_date(db, now_ist_naive())
    start_date = today - timedelta(days=history_days - 1)
    # Broad prefetch: individual daily summaries use the effective day-start.
    event_start = datetime.combine(start_date - timedelta(days=1), time(0, 0))
    event_end = datetime.combine(today + timedelta(days=3), time(0, 0))
    events = db.query(models.PunchEvent).filter(
        models.PunchEvent.employee_id == employee.id,
        models.PunchEvent.is_voided.is_(False),
        models.PunchEvent.source != "testing",
        models.PunchEvent.occurred_at >= event_start,
        models.PunchEvent.occurred_at <= event_end,
    ).order_by(models.PunchEvent.occurred_at.asc(), models.PunchEvent.id.asc()).all()

    history = []
    for offset in range(history_days):
        work_date = start_date + timedelta(days=offset)
        summary = employee_day_summary(
            db, employee, work_date,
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
            "history_days": history_days,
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
    db: Session = Depends(get_db), admin=Depends(require_admin)
):
    employee = db.query(models.Employee).filter(
        models.Employee.id == employee_id,
        models.Employee.company_id == admin.company_id,
    ).with_for_update().first()
    if employee is None:
        raise HTTPException(status_code=404, detail="Employee not found")

    changes = payload.model_dump(exclude_unset=True)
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
    employee = db.get(models.Employee, employee_id)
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
    employee = db.get(models.Employee, employee_id)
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
    employee = db.get(models.Employee, employee_id)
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
    employee = db.get(models.Employee, employee_id)
    if employee is None or not employee.is_active:
        raise HTTPException(status_code=404, detail="Active employee not found")
    last = db.query(models.PunchEvent).filter(
        models.PunchEvent.employee_id == employee_id,
        models.PunchEvent.is_voided.is_(False),
    ).order_by(models.PunchEvent.occurred_at.desc(), models.PunchEvent.id.desc()).first()
    timestamp = now_ist_naive()
    settings = settings_for_date(db, timestamp.date(), employee.company_id) or models.AttendanceSettings(company_id=employee.company_id)
    from .session_service import get_or_reconcile_session, session_age_hours
    current_session = get_or_reconcile_session(db, employee, settings, timestamp)
    db.commit()
    last = db.query(models.PunchEvent).filter(models.PunchEvent.employee_id == employee_id, models.PunchEvent.is_voided.is_(False)).order_by(models.PunchEvent.occurred_at.desc(), models.PunchEvent.id.desc()).first()
    return {
        "employee_id": employee.id, "employee_code": employee.employee_code,
        "full_name": employee.full_name, "last_event": last.event_type if last else None,
        "last_event_at": last.occurred_at.isoformat(sep=" ", timespec="minutes") if last else None,
        "next_punch": "OUT" if current_session and current_session.status == "open" else ("REVIEW" if current_session and current_session.status == "stale_pending_review" else "IN"),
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

    settings = settings_for_date(db, attendance_work_date(db, timestamp), employee.company_id)
    if settings is None:
        settings = models.AttendanceSettings(company_id=employee.company_id)

    current = get_or_reconcile_session(db, employee, settings, timestamp)
    is_stale_session = bool(current and current.status == "stale_pending_review")
    if is_stale_session and source != "auto_face":
        age = round((timestamp - current.started_at).total_seconds() / 3600, 2)
        db.commit()
        raise HTTPException(status_code=409, detail=f"Attendance requires administrator review. This IN session has been open for {age} hours.")

    if is_stale_session:
        existing_pending = db.query(models.PendingAttendancePunch).filter(
            models.PendingAttendancePunch.employee_id == employee.id,
            models.PendingAttendancePunch.status == "pending_admin_review",
        ).first()
        if existing_pending:
            db.commit()
            return {
                "status": "pending_admin_review",
                "pending_punch_id": existing_pending.id,
                "observed_at": existing_pending.captured_at.isoformat(sep=" "),
                "employee_id": employee.id, "employee_code": employee.employee_code,
                "full_name": employee.full_name,
                "message": "Your punch is already waiting for administrator approval.",
            }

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

    if is_stale_session:
        pending = models.PendingAttendancePunch(
            employee_id=employee.id,
            session_id=current.id,
            recognition_grant_id=grant.id,
            captured_at=timestamp,
            confidence=confidence,
            source=source,
            status="pending_admin_review",
        )
        db.add(pending)
        _audit(
            db, "system", "attendance.pending_punch_recorded", "pending_attendance_punch",
            None, "A touchless punch was captured during a stale open session and requires Admin approval.",
            {"employee_id": employee.id, "session_id": current.id, "captured_at": timestamp.isoformat(sep=" "), "source": source},
        )
        try:
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            existing = db.query(models.PendingAttendancePunch).filter(
                models.PendingAttendancePunch.employee_id == employee.id,
                models.PendingAttendancePunch.status == "pending_admin_review",
            ).first()
            if existing:
                return {
                    "status": "pending_admin_review", "pending_punch_id": existing.id,
                    "observed_at": existing.captured_at.isoformat(sep=" ", timespec="seconds"),
                    "employee_id": employee.id, "employee_code": employee.employee_code,
                    "full_name": employee.full_name,
                    "message": "Your punch is already waiting for administrator approval.",
                }
            raise HTTPException(status_code=409, detail="A pending punch could not be saved. Please try again.") from exc
        db.refresh(pending)
        return {
            "status": "pending_admin_review",
            "pending_punch_id": pending.id,
            "observed_at": timestamp.isoformat(sep=" "),
            "employee_id": employee.id,
            "employee_code": employee.employee_code,
            "full_name": employee.full_name,
            "message": "Your punch was captured and sent to the administrator for approval.",
        }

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
        current.status = "closed"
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
        models.Employee.is_active.is_(True)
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
    settings = settings_for_date(db, work_date, admin.company_id)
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

    # Explicit calendar entries can represent either non-working dates or
    # a special working-day override; unmarked dates remain scheduled workdays.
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
                "is_scheduled_workday": entry.day_type == "working_day",
            }
        return {
            "calendar_day_type": "working_day",
            "calendar_title": None,
            "is_scheduled_workday": True,
        }

    def summaries_for(selected_date):
        return [
            employee_day_summary(
                db,
                employee,
                selected_date,
                settings_override=settings,
                events_override=events_by_employee.get(employee.id, []),
                day_info_override=day_info(selected_date),
            )
            for employee in active_employees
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
            (models.AttendanceSession.status == "stale_pending_review")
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


@app.get("/api/reports/monthly/export")
def export_monthly_attendance_report(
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
    password: str = Field(min_length=12, max_length=200)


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

class ShiftCreatePayload(BaseModel):
    name: str = Field(min_length=2, max_length=100)
    required_hours: int = Field(ge=1, le=24)
    start_time: time | None = None
    end_time: time | None = None
    applies_from: time | None = None
    grace_period_minutes: int = Field(default=0, ge=0, le=180)
    is_default: bool = False


class ShiftUpdatePayload(ShiftCreatePayload):
    is_active: bool = True


class ShiftAssignmentPayload(BaseModel):
    employee_ids: list[int] = Field(default_factory=list, max_length=500)
    department_id: int | None = None
    effective_from: date = Field(default_factory=india_today)
    reason: str = Field(min_length=3, max_length=1000)


class WeeklySchedulePayload(BaseModel):
    schedule: list[dict] = Field(min_length=7, max_length=7)
    effective_from: date = Field(default_factory=india_today)


class AnnualHolidayPayload(BaseModel):
    month: int = Field(ge=1, le=12)
    day: int = Field(ge=1, le=31)
    title: str = Field(min_length=1, max_length=160)
    effective_from: date = Field(default_factory=india_today)


class CompanySettingsPayload(BaseModel):
    name: str = Field(min_length=2, max_length=160)


class AccountUsernamePayload(BaseModel):
    username: str = Field(min_length=3, max_length=80)


class PasswordChangePayload(BaseModel):
    current_password: str = Field(min_length=1, max_length=200)
    new_password: str = Field(min_length=12, max_length=200)


class AccountStatusPayload(BaseModel):
    is_active: bool


class AnnualHolidayUpdatePayload(AnnualHolidayPayload):
    is_active: bool = True


class SessionResolutionPayload(BaseModel):
    action: str = Field(pattern=r"^(record_out|void_in)$")
    occurred_at: _datetime | None = None
    reason: str = Field(min_length=5, max_length=1000)


class AdminLoginPayload(BaseModel):
    username: str = Field(min_length=1, max_length=80)
    password: str = Field(min_length=1, max_length=200)


class AttendanceCorrectionPayload(BaseModel):
    event_type: str = Field(pattern=r"^(IN|OUT)$")
    occurred_at: _datetime
    reason: str = Field(min_length=5, max_length=1000)


class CalendarDayPayload(BaseModel):
    calendar_date: date
    title: str = Field(min_length=1, max_length=160)
    day_type: str = Field(pattern=r"^(holiday|weekly_off|company_closed|working_day)$")


class TestingPunchPayload(BaseModel):
    employee_id: int
    event_type: str = Field(pattern=r"^(IN|OUT)$")
    occurred_at: _datetime

class TestingPunchBulkPayload(BaseModel):
    employee_id: int
    rows: list[dict] = Field(min_length=1, max_length=500)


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
        starter = db.query(models.SubscriptionPlan).filter(models.SubscriptionPlan.name == "Starter", models.SubscriptionPlan.is_active.is_(True)).first()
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
        password_hash = hash_password(payload.password)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    user = models.AdminUser(username=username, password_hash=password_hash, role=payload.role,
                            company_name=company.name, company_id=company.id)
    db.add(user); db.commit(); db.refresh(user)
    return {"id": user.id, "username": user.username, "role": user.role, "company_name": company.name, "company_id": company.id}


@app.get("/api/auth/bootstrap-status")
def bootstrap_status(db: Session = Depends(get_db)):
    return {"registration_open": True}


def _settings_response(cfg, effective_from: date | None = None):
    return {
        "standard_required_hours": cfg.standard_required_hours,
        "night_required_hours": cfg.night_required_hours,
        "night_window_start": cfg.night_window_start.strftime("%H:%M"),
        "night_window_end": cfg.night_window_end.strftime("%H:%M"),
        "night_window_enabled": cfg.night_window_enabled,
        "ot_minimum_minutes": cfg.ot_minimum_minutes,
        "ot_half_hour_threshold": cfg.ot_half_hour_threshold,
        "attendance_day_start": cfg.attendance_day_start.strftime("%H:%M"),
        "max_open_session_hours": cfg.max_open_session_hours,
        "punch_cooldown_minutes": cfg.punch_cooldown_minutes,
        "face_stability_seconds": cfg.face_stability_seconds,
        "recognition_consistent_frames": cfg.recognition_consistent_frames,
        "face_rearm_seconds": cfg.face_rearm_seconds,
        "manual_scan_button_enabled": cfg.manual_scan_button_enabled,
        "effective_from": (effective_from or india_today()).isoformat(),
    }


@app.get("/api/admin/settings")
def read_attendance_settings(db: Session = Depends(get_db), user=Depends(require_admin)):
    today = india_today()
    cfg = settings_for_date(db, today, user.company_id)
    if cfg is None:
        cfg = db.query(models.AttendanceSettings).filter(
            models.AttendanceSettings.company_id == user.company_id
        ).order_by(models.AttendanceSettings.id.asc()).first()
    if cfg is None:
        cfg = models.AttendanceSettings(company_id=user.company_id)
        db.add(cfg)
        db.flush()
    ensure_settings_baseline(db, cfg, actor=user.username)
    db.commit()
    return _settings_response(settings_for_date(db, today, user.company_id) or cfg)


@app.get("/api/admin/settings/revisions")
def list_attendance_settings_revisions(db: Session = Depends(get_db), user=Depends(require_admin)):
    rows = db.query(models.AttendanceSettingsRevision).filter(
        models.AttendanceSettingsRevision.company_id == user.company_id
    ).order_by(models.AttendanceSettingsRevision.effective_from.desc()).all()
    return [{"id": row.id, "effective_from": row.effective_from.isoformat(),
             "created_by": row.created_by} for row in rows]


@app.put("/api/admin/settings")
def update_attendance_settings(payload: AttendanceSettingsPayload, db: Session = Depends(get_db), user=Depends(require_admin)):
    if payload.night_window_start >= payload.night_window_end:
        raise HTTPException(status_code=422, detail="Night shift window end must be later than its start.")
    today = india_today()
    effective_from = payload.effective_from
    if effective_from < today:
        raise HTTPException(status_code=422, detail="Settings cannot be scheduled for a past date.")
    cfg = db.query(models.AttendanceSettings).filter(
        models.AttendanceSettings.company_id == user.company_id
    ).order_by(models.AttendanceSettings.id.asc()).first()
    if cfg is None:
        cfg = models.AttendanceSettings(company_id=user.company_id)
        db.add(cfg)
        db.flush()
    ensure_settings_baseline(db, cfg, actor=user.username)
    values = payload.model_dump(exclude={"effective_from"})
    before = {key: (getattr(cfg, key).isoformat() if hasattr(getattr(cfg, key), "isoformat") else getattr(cfg, key)) for key in values}
    save_settings_revision(db, cfg, values, effective_from, user.username)
    if effective_from == today:
        for key, value in values.items():
            setattr(cfg, key, value)
    _audit(db, user.username, "settings.attendance_rules_scheduled", "attendance_settings", str(cfg.id),
           "Attendance and overtime rules scheduled", {
               "effective_from": effective_from.isoformat(),
               "before": before,
               "after": payload.model_dump(mode="json"),
           })
    db.commit()
    return _settings_response(settings_for_date(db, today, user.company_id) or cfg, effective_from)


@app.get("/api/admin/company")
def get_company_settings(db: Session = Depends(get_db), user=Depends(require_admin)):
    company = db.query(models.Company).filter(models.Company.id == user.company_id).first()
    if company is None:
        raise HTTPException(status_code=404, detail="Company not found.")
    return {"id": company.id, "name": company.name, "is_active": company.is_active,
            "created_at": company.created_at.isoformat() if company.created_at else None}


@app.patch("/api/admin/company")
def update_company_settings(payload: CompanySettingsPayload, db: Session = Depends(get_db), user=Depends(require_admin)):
    company = db.query(models.Company).filter(models.Company.id == user.company_id).first()
    if company is None:
        raise HTTPException(status_code=404, detail="Company not found.")
    name = payload.name.strip()
    if len(name) < 2:
        raise HTTPException(status_code=422, detail="Company name is required.")
    before = company.name
    company.name = name
    for account in db.query(models.AdminUser).filter(
        models.AdminUser.company_id == user.company_id
    ).all():
        account.company_name = name
    _audit(db, user.username, "company.settings_updated", "company", str(company.id),
           "Company name updated", {"before": before, "after": name})
    db.commit()
    return {"id": company.id, "name": company.name, "is_active": company.is_active}


@app.get("/api/admin/accounts")
def list_company_accounts(db: Session = Depends(get_db), user=Depends(require_admin)):
    rows = db.query(models.AdminUser).filter(
        models.AdminUser.company_id == user.company_id
    ).order_by(models.AdminUser.created_at.asc(), models.AdminUser.id.asc()).all()
    return [{"id": row.id, "username": row.username, "role": row.role,
             "is_active": row.is_active, "created_at": row.created_at.isoformat(),
             "is_current": row.id == user.id} for row in rows]


@app.patch("/api/admin/account")
def update_own_account(payload: AccountUsernamePayload, db: Session = Depends(get_db), user=Depends(require_admin)):
    username = payload.username.strip()
    duplicate_id = db.execute(text(
        "SELECT id FROM admin_users WHERE username = :username AND id <> :current_id"
    ), {"username": username, "current_id": user.id}).scalar_one_or_none()
    if duplicate_id is not None:
        raise HTTPException(status_code=409, detail="Username already exists.")
    previous = user.username
    user.username = username
    _audit(db, previous, "account.username_updated", "admin_user", str(user.id),
           "Account username updated", {"before": previous, "after": username})
    db.commit()
    return {"message": "Username updated. Sign in again with the new username.", "username": username}


@app.post("/api/admin/account/change-password")
def change_own_password(payload: PasswordChangePayload, db: Session = Depends(get_db), user=Depends(require_admin)):
    if not verify_password(payload.current_password, user.password_hash):
        raise HTTPException(status_code=400, detail="Current password is incorrect.")
    try:
        user.password_hash = hash_password(payload.new_password)
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc
    _audit(db, user.username, "account.password_changed", "admin_user", str(user.id),
           "Password changed", None)
    db.commit()
    return {"message": "Password changed. Sign in again."}


@app.patch("/api/admin/accounts/{account_id}/status")
def set_company_account_status(account_id: int, payload: AccountStatusPayload,
                               db: Session = Depends(get_db), user=Depends(require_admin)):
    account = db.query(models.AdminUser).filter(
        models.AdminUser.id == account_id,
        models.AdminUser.company_id == user.company_id,
    ).first()
    if account is None:
        raise HTTPException(status_code=404, detail="Account not found.")
    if account.id == user.id and not payload.is_active:
        raise HTTPException(status_code=409, detail="You cannot deactivate your own signed-in account.")
    if account.role == "admin" and account.is_active and not payload.is_active:
        active_admins = db.query(models.AdminUser).filter(
            models.AdminUser.company_id == user.company_id,
            models.AdminUser.role == "admin",
            models.AdminUser.is_active.is_(True),
        ).count()
        if active_admins <= 1:
            raise HTTPException(status_code=409, detail="The company must retain at least one active Admin.")
    account.is_active = payload.is_active
    _audit(db, user.username, "account.status_updated", "admin_user", str(account.id),
           "Account activation status updated", {"is_active": payload.is_active})
    db.commit()
    return {"id": account.id, "username": account.username, "role": account.role, "is_active": account.is_active}


@app.get("/api/admin/shifts")
def list_company_shifts(db: Session = Depends(get_db), user=Depends(require_admin)):
    rows = db.query(models.ShiftRule).filter(
        models.ShiftRule.company_id == user.company_id
    ).order_by(models.ShiftRule.is_active.desc(), models.ShiftRule.name.asc()).all()
    today = india_today()
    output = []
    for shift in rows:
        assignments = db.query(models.EmployeeShiftAssignment).filter(
            models.EmployeeShiftAssignment.company_id == user.company_id,
            models.EmployeeShiftAssignment.shift_rule_id == shift.id,
            models.EmployeeShiftAssignment.effective_from <= today,
            (models.EmployeeShiftAssignment.effective_to.is_(None))
            | (models.EmployeeShiftAssignment.effective_to > today),
        ).all()
        output.append({
            "id": shift.id, "name": shift.name, "required_hours": shift.required_hours,
            "start_time": shift.start_time.strftime("%H:%M") if shift.start_time else None,
            "end_time": shift.end_time.strftime("%H:%M") if shift.end_time else None,
            "applies_from": shift.applies_from.strftime("%H:%M") if shift.applies_from else None,
            "grace_period_minutes": shift.grace_period_minutes,
            "is_default": shift.is_default, "is_active": shift.is_active,
            "assigned_employee_count": len(assignments),
        })
    return output


def _validate_shift_times(payload):
    if (payload.start_time is None) != (payload.end_time is None):
        raise HTTPException(status_code=422, detail="Provide both shift start and end times, or leave both empty.")


@app.post("/api/admin/shifts", status_code=201)
def create_company_shift(payload: ShiftCreatePayload, db: Session = Depends(get_db), user=Depends(require_admin)):
    _validate_shift_times(payload)
    name = payload.name.strip()
    if db.query(models.ShiftRule).filter(
        models.ShiftRule.company_id == user.company_id,
        models.ShiftRule.name.ilike(name),
    ).first():
        raise HTTPException(status_code=409, detail="A shift with this name already exists.")
    if payload.is_default:
        db.query(models.ShiftRule).filter(
            models.ShiftRule.company_id == user.company_id,
            models.ShiftRule.is_default.is_(True),
        ).update({models.ShiftRule.is_default: False}, synchronize_session=False)
    shift = models.ShiftRule(
        company_id=user.company_id, name=name, required_hours=payload.required_hours,
        start_time=payload.start_time, end_time=payload.end_time,
        applies_from=payload.applies_from, grace_period_minutes=payload.grace_period_minutes,
        is_default=payload.is_default, is_active=True,
    )
    db.add(shift)
    db.flush()
    _audit(db, user.username, "shift.created", "shift_rule", str(shift.id),
           "Shift created", payload.model_dump(mode="json"))
    db.commit()
    return {"id": shift.id, "name": shift.name, "required_hours": shift.required_hours,
            "start_time": shift.start_time.strftime("%H:%M") if shift.start_time else None,
            "end_time": shift.end_time.strftime("%H:%M") if shift.end_time else None,
            "applies_from": shift.applies_from.strftime("%H:%M") if shift.applies_from else None,
            "grace_period_minutes": shift.grace_period_minutes,
            "is_default": shift.is_default, "is_active": shift.is_active,
            "assigned_employee_count": 0}


@app.patch("/api/admin/shifts/{shift_id}")
def update_company_shift(shift_id: int, payload: ShiftUpdatePayload,
                         db: Session = Depends(get_db), user=Depends(require_admin)):
    _validate_shift_times(payload)
    shift = db.query(models.ShiftRule).filter(
        models.ShiftRule.id == shift_id,
        models.ShiftRule.company_id == user.company_id,
    ).first()
    if shift is None:
        raise HTTPException(status_code=404, detail="Shift not found.")
    name = payload.name.strip()
    duplicate = db.query(models.ShiftRule).filter(
        models.ShiftRule.company_id == user.company_id,
        models.ShiftRule.name.ilike(name),
        models.ShiftRule.id != shift_id,
    ).first()
    if duplicate:
        raise HTTPException(status_code=409, detail="A shift with this name already exists.")
    if payload.is_default:
        db.query(models.ShiftRule).filter(
            models.ShiftRule.company_id == user.company_id,
            models.ShiftRule.id != shift_id,
        ).update({models.ShiftRule.is_default: False}, synchronize_session=False)
    before = {"name": shift.name, "required_hours": shift.required_hours,
              "is_active": shift.is_active}
    for key in ("name", "required_hours", "start_time", "end_time", "applies_from",
                "grace_period_minutes", "is_default", "is_active"):
        setattr(shift, key, name if key == "name" else getattr(payload, key))
    _audit(db, user.username, "shift.updated", "shift_rule", str(shift.id),
           "Shift edited; existing effective-dated assignment snapshots retained",
           {"before": before, "after": payload.model_dump(mode="json")})
    db.commit()
    return {"id": shift.id, "name": shift.name, "required_hours": shift.required_hours,
            "start_time": shift.start_time.strftime("%H:%M") if shift.start_time else None,
            "end_time": shift.end_time.strftime("%H:%M") if shift.end_time else None,
            "applies_from": shift.applies_from.strftime("%H:%M") if shift.applies_from else None,
            "grace_period_minutes": shift.grace_period_minutes,
            "is_default": shift.is_default, "is_active": shift.is_active}


@app.post("/api/admin/shifts/{shift_id}/assign")
def assign_company_shift(shift_id: int, payload: ShiftAssignmentPayload,
                         db: Session = Depends(get_db), user=Depends(require_admin)):
    ids = list(dict.fromkeys(payload.employee_ids))
    if payload.department_id is not None:
        department = db.query(models.Department).filter(
            models.Department.id == payload.department_id,
            models.Department.company_id == user.company_id,
            models.Department.is_active.is_(True),
        ).first()
        if department is None:
            raise HTTPException(status_code=404, detail="Active department not found.")
        ids.extend(row.id for row in db.query(models.Employee).filter(
            models.Employee.company_id == user.company_id,
            models.Employee.department_id == department.id,
            models.Employee.is_active.is_(True),
        ).all())
        ids = list(dict.fromkeys(ids))
    if not ids:
        raise HTTPException(status_code=422, detail="Select employees or a department.")
    if payload.effective_from < india_today():
        raise HTTPException(status_code=422, detail="Shift assignments cannot be backdated.")
    try:
        for employee_id in ids:
            assign_employee_shift(db, employee_id, shift_id, user.company_id,
                                  user.username, payload.reason, payload.effective_from)
        _audit(db, user.username, "shift.employees_assigned", "shift_rule", str(shift_id),
               payload.reason, {"employee_ids": ids, "effective_from": payload.effective_from.isoformat()})
        db.commit()
        return {"assigned_count": len(ids), "employee_ids": ids,
                "effective_from": payload.effective_from.isoformat()}
    except LookupError as exc:
        db.rollback()
        raise HTTPException(status_code=404, detail=str(exc)) from exc
    except ValueError as exc:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.get("/api/admin/shifts/assignments")
def list_shift_assignments(on_date: date | None = None, db: Session = Depends(get_db), user=Depends(require_admin)):
    selected_date = on_date or india_today()
    employees = db.query(models.Employee).filter(
        models.Employee.company_id == user.company_id
    ).order_by(models.Employee.employee_code).all()
    output = []
    for employee in employees:
        assignment = db.query(models.EmployeeShiftAssignment).filter(
            models.EmployeeShiftAssignment.company_id == user.company_id,
            models.EmployeeShiftAssignment.employee_id == employee.id,
            models.EmployeeShiftAssignment.effective_from <= selected_date,
            (models.EmployeeShiftAssignment.effective_to.is_(None))
            | (models.EmployeeShiftAssignment.effective_to > selected_date),
        ).order_by(models.EmployeeShiftAssignment.effective_from.desc()).first()
        output.append({
            "employee_id": employee.id, "employee_code": employee.employee_code,
            "full_name": employee.full_name, "department_id": employee.department_id,
            "department_name": employee.department.name if employee.department else "Unassigned",
            "shift_id": assignment.shift_rule_id if assignment else None,
            "shift_name": assignment.shift_name_snapshot if assignment else "Company default",
            "required_hours": assignment.required_hours_snapshot if assignment else None,
            "effective_from": assignment.effective_from.isoformat() if assignment else None,
        })
    return output


@app.get("/api/admin/calendar/weekly")
def get_weekly_calendar(db: Session = Depends(get_db), user=Depends(require_admin)):
    return {"schedule": current_weekly_schedule(db, user.company_id, india_today())}


@app.put("/api/admin/calendar/weekly")
def put_weekly_calendar(payload: WeeklySchedulePayload,
                        db: Session = Depends(get_db), user=Depends(require_admin)):
    try:
        result = apply_weekly_schedule(db, user.company_id, payload.schedule,
                                       payload.effective_from, user.username)
        _audit(db, user.username, "calendar.weekly_schedule_updated", "weekly_calendar",
               None, "Recurring weekly schedule updated", {
                   "effective_from": payload.effective_from.isoformat(),
                   "schedule": payload.schedule, "generated": result,
               })
        db.commit()
        return {"message": "Recurring schedule saved.", **result}
    except ValueError as exc:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.get("/api/admin/calendar/annual-holidays")
def list_annual_holidays(db: Session = Depends(get_db), user=Depends(require_admin)):
    rows = db.query(models.AnnualHolidayRule).filter(
        models.AnnualHolidayRule.company_id == user.company_id
    ).order_by(models.AnnualHolidayRule.month, models.AnnualHolidayRule.day).all()
    return [{"id": row.id, "month": row.month, "day": row.day, "title": row.title,
             "effective_from": row.effective_from.isoformat(), "is_active": row.is_active}
            for row in rows]


@app.post("/api/admin/calendar/annual-holidays", status_code=201)
def add_annual_holiday(payload: AnnualHolidayPayload,
                       db: Session = Depends(get_db), user=Depends(require_admin)):
    try:
        row = create_annual_holiday(db, user.company_id, payload.month, payload.day,
                                    payload.title, payload.effective_from, user.username)
        _audit(db, user.username, "calendar.annual_holiday_created", "annual_holiday",
               str(row.id), "Recurring annual holiday created", payload.model_dump(mode="json"))
        db.commit()
        return {"id": row.id, "month": row.month, "day": row.day, "title": row.title,
                "effective_from": row.effective_from.isoformat(), "is_active": row.is_active}
    except ValueError as exc:
        db.rollback()
        raise HTTPException(status_code=422, detail=str(exc)) from exc


@app.patch("/api/admin/calendar/annual-holidays/{rule_id}")
def update_annual_holiday(rule_id: int, payload: AnnualHolidayUpdatePayload,
                          db: Session = Depends(get_db), user=Depends(require_admin)):
    row = db.query(models.AnnualHolidayRule).filter(
        models.AnnualHolidayRule.id == rule_id,
        models.AnnualHolidayRule.company_id == user.company_id,
    ).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Recurring holiday not found.")
    duplicate_rule = db.query(models.AnnualHolidayRule).filter(
        models.AnnualHolidayRule.company_id == user.company_id,
        models.AnnualHolidayRule.month == payload.month,
        models.AnnualHolidayRule.day == payload.day,
        models.AnnualHolidayRule.title.ilike(payload.title.strip()),
        models.AnnualHolidayRule.id != rule_id,
    ).first()
    if duplicate_rule:
        raise HTTPException(status_code=409, detail="A matching recurring holiday already exists.")
    if payload.effective_from < india_today():
        raise HTTPException(status_code=422, detail="Recurring holiday changes cannot be backdated.")
    if payload.month not in range(1, 13) or payload.day > __import__("calendar").monthrange(2000, payload.month)[1]:
        raise HTTPException(status_code=422, detail="Provide a valid month and day.")
    old_title, old_month, old_day = row.title, row.month, row.day
    future = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.company_id == user.company_id,
        models.AttendanceCalendarDay.source == "annual_holiday",
        models.AttendanceCalendarDay.source_record_id == row.id,
        models.AttendanceCalendarDay.calendar_date >= india_today(),
    ).all()
    for entry in future:
        db.delete(entry)
    row.title = payload.title.strip()
    row.month = payload.month
    row.day = payload.day
    row.effective_from = payload.effective_from
    row.is_active = payload.is_active
    if row.is_active:
        from .settings_service import create_annual_holiday
        # Re-materialize via a separate active rule helper while preserving this rule id.
        for year in range(row.effective_from.year, min(row.effective_from.year + 5, 2100) + 1):
            try:
                holiday_date = date(year, row.month, row.day)
            except ValueError:
                continue
            if holiday_date < row.effective_from:
                continue
            existing = db.query(models.AttendanceCalendarDay).filter(
                models.AttendanceCalendarDay.company_id == user.company_id,
                models.AttendanceCalendarDay.calendar_date == holiday_date,
            ).first()
            if existing is None:
                db.add(models.AttendanceCalendarDay(
                    company_id=user.company_id, calendar_date=holiday_date,
                    title=row.title, day_type="holiday", source="annual_holiday",
                    source_record_id=row.id, created_by=user.username,
                ))
    _audit(db, user.username, "calendar.annual_holiday_updated", "annual_holiday", str(row.id),
           "Recurring annual holiday updated", {"before": {"title": old_title, "month": old_month, "day": old_day},
                                               "after": payload.model_dump(mode="json")})
    db.commit()
    return {"id": row.id, "month": row.month, "day": row.day, "title": row.title,
            "effective_from": row.effective_from.isoformat(), "is_active": row.is_active}


@app.post("/api/admin/calendar/annual-holidays/{rule_id}/deactivate")
def remove_annual_holiday(rule_id: int, db: Session = Depends(get_db), user=Depends(require_admin)):
    try:
        removed = deactivate_annual_holiday(db, user.company_id, rule_id, india_today())
        _audit(db, user.username, "calendar.annual_holiday_deactivated", "annual_holiday",
               str(rule_id), "Future generated dates removed; historical calendar retained",
               {"future_records_removed": removed})
        db.commit()
        return {"message": "Recurring holiday deactivated.", "future_records_removed": removed}
    except LookupError as exc:
        db.rollback()
        raise HTTPException(status_code=404, detail=str(exc)) from exc


@app.get("/api/admin/calendar/preview")
def preview_company_calendar(year: int, month: int, db: Session = Depends(get_db), user=Depends(require_admin)):
    if year < 2000 or year > 2100 or month not in range(1, 13):
        raise HTTPException(status_code=422, detail="Invalid year or month.")
    from calendar import monthrange
    start = date(year, month, 1)
    end = date(year, month, monthrange(year, month)[1])
    rows = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.company_id == user.company_id,
        models.AttendanceCalendarDay.calendar_date >= start,
        models.AttendanceCalendarDay.calendar_date <= end,
    ).order_by(models.AttendanceCalendarDay.calendar_date).all()
    return [{"id": row.id, "calendar_date": row.calendar_date.isoformat(), "title": row.title,
             "day_type": row.day_type, "source": row.source}
            for row in rows]


@app.patch("/api/admin/calendar/manual/{calendar_id}")
def edit_manual_calendar_day(calendar_id: int, payload: CalendarDayPayload,
                             db: Session = Depends(get_db), user=Depends(require_admin)):
    row = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.id == calendar_id,
        models.AttendanceCalendarDay.company_id == user.company_id,
        models.AttendanceCalendarDay.source == "manual",
    ).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Manual calendar entry not found.")
    if row.calendar_date < india_today() or payload.calendar_date < india_today():
        raise HTTPException(status_code=409, detail="Historical calendar entries cannot be edited.")
    duplicate = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.company_id == user.company_id,
        models.AttendanceCalendarDay.calendar_date == payload.calendar_date,
        models.AttendanceCalendarDay.id != calendar_id,
    ).first()
    if duplicate:
        raise HTTPException(status_code=409, detail="A calendar entry already exists for this date.")
    before = {"calendar_date": row.calendar_date.isoformat(), "title": row.title, "day_type": row.day_type}
    row.calendar_date = payload.calendar_date
    row.title = payload.title.strip()
    row.day_type = payload.day_type
    _audit(db, user.username, "calendar.manual_entry_updated", "calendar_day", str(row.id),
           "Manual calendar entry updated", {"before": before, "after": payload.model_dump(mode="json")})
    db.commit()
    return {"id": row.id, "calendar_date": row.calendar_date.isoformat(),
            "title": row.title, "day_type": row.day_type, "created_by": row.created_by}


@app.get("/api/admin/account/me")
def account_profile(db: Session = Depends(get_db), user=Depends(require_admin)):
    company = db.query(models.Company).filter(models.Company.id == user.company_id).first()
    return {"id": user.id, "username": user.username, "role": user.role,
            "company_name": company.name if company else user.company_name,
            "company_id": user.company_id, "is_active": user.is_active}


@app.get("/api/terminal/config")
def terminal_config(db: Session = Depends(get_db), user=Depends(get_current_admin)):
    company_id = getattr(user, "company_id", None)
    if company_id is None:
        # Compatibility for internal callers/tests without an authenticated
        # company context. Real requests always carry the tenant identifier.
        cfg = db.query(models.AttendanceSettings).first() or models.AttendanceSettings()
    else:
        cfg = settings_for_date(db, india_today(), company_id) or models.AttendanceSettings(company_id=company_id)
    return {
        "face_stability_seconds": cfg.face_stability_seconds,
        "recognition_consistent_frames": cfg.recognition_consistent_frames,
        "face_rearm_seconds": cfg.face_rearm_seconds,
        "punch_cooldown_minutes": cfg.punch_cooldown_minutes,
        "manual_scan_button_enabled": cfg.manual_scan_button_enabled,
    }


@app.post("/api/auth/login")
def admin_login(payload: AdminLoginPayload, db: Session = Depends(get_db)):
    user = db.query(models.AdminUser).filter(
        models.AdminUser.username == payload.username.strip(),
        models.AdminUser.is_active.is_(True)
    ).first()
    if user is None or not verify_password(payload.password, user.password_hash):
        raise HTTPException(status_code=401, detail="Incorrect username or password.")
    company = db.get(models.Company, user.company_id)
    if company is None or not company.is_active:
        raise HTTPException(status_code=403, detail="This company workspace is suspended. Contact AttendEase support.")
    if company.subscription_expires_at and company.subscription_expires_at <= datetime.utcnow():
        raise HTTPException(status_code=403, detail="This company's subscription has expired. Contact AttendEase support.")
    db.info["company_id"] = user.company_id
    token = issue_token(user.username, user.role, user.company_id)
    return {"access_token": token, "token_type": "bearer",
            "expires_in": int(os.getenv("ATTENDEASE_TOKEN_TTL_HOURS", "8")) * 3600,
            "username": user.username, "role": user.role, "company_id": user.company_id, "company_name": company.name}


@app.get("/api/auth/me")
def admin_me(user=Depends(get_current_admin)):
    return {"username": user.username, "role": user.role, "company_id": user.company_id, "company_name": user.company_name}


def _audit(db: Session, actor: str, action: str, entity_type: str,
           entity_id: str | None, reason: str | None, details: dict | None = None):
    db.add(models.AuditLog(
        actor_username=actor, action=action, entity_type=entity_type,
        entity_id=entity_id, reason=reason,
        details=_json.dumps(details, ensure_ascii=False) if details else None,
    ))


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
    ).filter(models.PunchEvent.source == "testing",
             models.PunchEvent.occurred_at >= start,
             models.PunchEvent.occurred_at <= end).order_by(
                 models.PunchEvent.occurred_at.desc()).all()
    return [{"id": e.id, "employee_id": emp.id, "employee_code": emp.employee_code,
             "full_name": emp.full_name, "event_type": e.event_type,
             "occurred_at": e.occurred_at.isoformat(sep=" ", timespec="seconds")}
            for e, emp in rows]


@app.post("/api/admin/testing/punches", status_code=201)
def create_testing_punch(
    payload: TestingPunchPayload, db: Session = Depends(get_db), user=Depends(require_admin)
):
    employee = db.get(models.Employee, payload.employee_id)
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
    settings = settings_for_date(db, attendance_work_date(db, now_ist_naive()), employee.company_id) or models.AttendanceSettings(company_id=employee.company_id)
    get_or_reconcile_session(db, employee, settings, now_ist_naive())
    db.commit()
    refresh_daily_record(db, employee, attendance_work_date(db, stamp))
    return {"id": event.id, "employee_id": employee.id, "employee_code": employee.employee_code,
            "full_name": employee.full_name, "event_type": event.event_type,
            "occurred_at": event.occurred_at.isoformat(sep=" ", timespec="seconds"),
            "source": "testing"}


@app.post("/api/admin/testing/punches/bulk", status_code=201)
def create_testing_punches_bulk(payload: TestingPunchBulkPayload, db: Session = Depends(get_db), user=Depends(require_admin)):
    employee = db.get(models.Employee, payload.employee_id)
    if employee is None or not employee.is_active:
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
    settings = settings_for_date(db, attendance_work_date(db, now_ist_naive()), employee.company_id) or models.AttendanceSettings(company_id=employee.company_id)
    get_or_reconcile_session(db, employee, settings, now_ist_naive())
    db.commit()
    return {"created_count": len(records), "message": f"Created {len(records)} testing punches."}


@app.delete("/api/admin/testing/punches/{event_id}")
def delete_testing_punch(
    event_id: int, db: Session = Depends(get_db), user=Depends(require_admin)
):
    event = db.get(models.PunchEvent, event_id)
    if event is None or event.source != "testing":
        raise HTTPException(status_code=404, detail="Testing punch not found")
    employee = db.get(models.Employee, event.employee_id)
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
        settings = settings_for_date(db, attendance_work_date(db, now_ist_naive()), employee.company_id) or models.AttendanceSettings(company_id=employee.company_id)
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
def list_pending_attendance_punches(db: Session = Depends(get_db), user=Depends(require_admin)):
    rows = db.query(
        models.PendingAttendancePunch, models.Employee, models.AttendanceSession
    ).join(
        models.Employee, models.Employee.id == models.PendingAttendancePunch.employee_id
    ).join(
        models.AttendanceSession, models.AttendanceSession.id == models.PendingAttendancePunch.session_id
    ).filter(
        models.PendingAttendancePunch.status == "pending_admin_review"
    ).order_by(models.PendingAttendancePunch.captured_at.asc()).all()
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
    employee = db.get(models.Employee, pending.employee_id)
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
def list_stale_attendance_sessions(db: Session = Depends(get_db), user=Depends(require_admin)):
    from .session_service import get_or_reconcile_session, session_age_hours
    now = now_ist_naive()
    settings = settings_for_date(db, attendance_work_date(db, now), user.company_id) or models.AttendanceSettings(company_id=user.company_id)
    employees = db.query(models.Employee).filter(models.Employee.is_active.is_(True)).all()
    for employee in employees:
        get_or_reconcile_session(db, employee, settings, now)
    db.commit()

    rows = db.query(models.AttendanceSession, models.Employee).join(
        models.Employee, models.Employee.id == models.AttendanceSession.employee_id
    ).filter(models.AttendanceSession.status == "stale_pending_review").order_by(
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
    return {"count": len(result), "sessions": result, "threshold_hours": settings.max_open_session_hours}


@app.post("/api/admin/attendance/sessions/{session_id}/resolve")
def resolve_stale_attendance_session(
    session_id: int, payload: SessionResolutionPayload,
    db: Session = Depends(get_db), user=Depends(require_admin)
):
    session = db.query(models.AttendanceSession).filter(
        models.AttendanceSession.id == session_id
    ).with_for_update().first()
    if session is None or session.status != "stale_pending_review":
        raise HTTPException(status_code=404, detail="Stale attendance session not found.")
    employee = db.get(models.Employee, session.employee_id)
    in_event = db.get(models.PunchEvent, session.in_event_id)
    if employee is None or in_event is None:
        raise HTTPException(status_code=409, detail="Session records are incomplete. Contact support.")
    reason = payload.reason.strip()
    if len(reason) < 5:
        raise HTTPException(status_code=422, detail="A meaningful resolution reason is required.")
    now = now_ist_naive()

    if payload.action == "record_out":
        if payload.occurred_at is None:
            raise HTTPException(status_code=422, detail="Provide the corrected OUT date and time.")
        corrected_at = payload.occurred_at
        if corrected_at.tzinfo is not None:
            corrected_at = corrected_at.astimezone(ZoneInfo("Asia/Kolkata")).replace(tzinfo=None)
        if corrected_at < session.started_at:
            raise HTTPException(status_code=422, detail="OUT time cannot be earlier than the original IN.")
        if corrected_at > now:
            raise HTTPException(status_code=422, detail="Corrected OUT time cannot be in the future.")
        out_event = models.PunchEvent(
            employee_id=employee.id, event_type="OUT", occurred_at=corrected_at,
            source="admin_correction", confidence=None,
        )
        db.add(out_event)
        db.flush()
        session.out_event_id = out_event.id
        session.ended_at = corrected_at
        resolution = {"action": "record_out", "out_event_id": out_event.id, "occurred_at": corrected_at.isoformat(sep=" ")}
    else:
        in_event.is_voided = True
        in_event.voided_at = now
        in_event.voided_by = user.username
        in_event.void_reason = reason
        session.out_event_id = None
        session.ended_at = None
        resolution = {"action": "void_in", "in_event_id": in_event.id}

    session.status = "resolved" if payload.action == "record_out" else "void"
    session.resolved_by = user.username
    session.resolved_at = now
    session.resolution_reason = reason
    session.updated_at = now
    _audit(db, user.username, "attendance.stale_session_resolved", "attendance_session",
           str(session.id), reason, resolution)
    db.commit()
    refresh_daily_record(db, employee, attendance_work_date(db, in_event.occurred_at))
    if session.ended_at is not None:
        refresh_daily_record(db, employee, attendance_work_date(db, session.ended_at))
    return {"message": "Attendance session reviewed and resolved.", "session_id": session.id, "status": session.status}


@app.patch("/api/admin/attendance/events/{event_id}")
def correct_attendance_event(
    event_id: int, payload: AttendanceCorrectionPayload,
    db: Session = Depends(get_db), user=Depends(require_admin)
):
    event = db.get(models.PunchEvent, event_id)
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
        raise HTTPException(
            status_code=409,
            detail="This punch is linked to a managed attendance session. Use Session Review to resolve or void the session rather than changing its IN/OUT type."
        )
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
    employee = db.get(models.Employee, event.employee_id)
    if employee:
        settings = settings_for_date(
            db, attendance_work_date(db, now_ist_naive()), employee.company_id
        ) or models.AttendanceSettings(company_id=employee.company_id)
        from .session_service import get_or_reconcile_session
        get_or_reconcile_session(db, employee, settings, now_ist_naive())
        db.commit()
        refresh_daily_record(db, employee, old_work_date)
        new_work_date = attendance_work_date(db, new_time)
        if new_work_date != old_work_date:
            refresh_daily_record(db, employee, new_work_date)
    return {"message": "Punch corrected and audit entry recorded.", "event_id": event.id}


@app.get("/api/admin/attendance/events/{event_id}/corrections")
def attendance_event_correction_history(
    event_id: int,
    db: Session = Depends(get_db),
    user=Depends(require_admin),
):
    event = db.query(models.PunchEvent).filter(models.PunchEvent.id == event_id).first()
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
    if payload.calendar_date < india_today():
        raise HTTPException(status_code=422, detail="New calendar overrides cannot be backdated.")
    existing = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.company_id == user.company_id,
        models.AttendanceCalendarDay.calendar_date == payload.calendar_date
    ).first()
    if existing and existing.source != "manual":
        existing.title = title
        existing.day_type = payload.day_type
        existing.source = "manual"
        existing.source_record_id = None
        row = existing
        action = "calendar.override_created"
    elif existing:
        raise HTTPException(status_code=409, detail="A manual calendar entry already exists for this date.")
    else:
        row = models.AttendanceCalendarDay(
            calendar_date=payload.calendar_date, title=title, day_type=payload.day_type,
            source="manual", created_by=user.username,
        )
        db.add(row)
        action = "calendar.created"
    _audit(db, user.username, action, "calendar_day", payload.calendar_date.isoformat(),
           None, {"title": title, "day_type": payload.day_type})
    db.commit()
    db.refresh(row)
    return {"id": row.id, "calendar_date": row.calendar_date.isoformat(),
            "title": row.title, "day_type": row.day_type, "created_by": row.created_by}


@app.delete("/api/admin/calendar/{calendar_id}")
def delete_attendance_calendar_day(
    calendar_id: int, db: Session = Depends(get_db), user=Depends(require_admin)
):
    row = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.id == calendar_id,
        models.AttendanceCalendarDay.company_id == user.company_id,
    ).first()
    if row is None:
        raise HTTPException(status_code=404, detail="Calendar entry not found.")
    if row.source != "manual":
        raise HTTPException(status_code=409, detail="Recurring calendar records must be changed through their recurring rule.")
    if row.calendar_date < india_today():
        raise HTTPException(status_code=409, detail="Historical calendar entries cannot be removed.")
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
class DeveloperCompanyUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=2, max_length=160)
    is_active: bool | None = None
    plan_id: int | None = None
    max_employees: int | None = Field(default=None, ge=1, le=100000)
    max_admins: int | None = Field(default=None, ge=1, le=1000)
    storage_limit_mb: int | None = Field(default=None, ge=1, le=1000000)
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

def _require_developer(credentials=Depends(__import__("app.auth_service", fromlist=["bearer"]).bearer)):
    from .auth_service import _b64, TOKEN_SECRET
    import hmac as _hmac, base64 as _base64
    if credentials is None: raise HTTPException(status_code=401, detail="Developer login required.")
    try:
        body, signature = credentials.credentials.split(".", 1)
        expected = _b64(_hmac.new(TOKEN_SECRET.encode(), body.encode(), hashlib.sha256).digest())
        data = _json.loads(_base64.urlsafe_b64decode(body + "=" * (-len(body) % 4)))
        if len(TOKEN_SECRET)<32 or not _hmac.compare_digest(signature,expected) or data.get("role")!="developer" or data.get("company_id")!=0 or data.get("sub")!=os.getenv("ATTENDEASE_DEVELOPER_USERNAME","Midun") or int(data.get("exp",0))<=int(datetime.now().timestamp()): raise ValueError()
    except Exception as exc: raise HTTPException(status_code=401,detail="Developer session is invalid or expired.") from exc
    return data

def _dev_audit(db, actor, action, entity_type, entity_id=None, details=None):
    db.add(models.DeveloperAuditLog(actor_username=actor,action=action,entity_type=entity_type,entity_id=entity_id,details=_json.dumps(details,ensure_ascii=False) if details else None))
def _developer_unscoped(db):
    return db.info.pop("company_id",None)
def _restore_scope(db, previous):
    if previous is not None: db.info["company_id"]=previous
def _company_usage(db, company):
    employees=db.query(models.Employee).filter(models.Employee.company_id==company.id).count()
    active=db.query(models.Employee).filter(models.Employee.company_id==company.id,models.Employee.is_active.is_(True)).count()
    admins=db.query(models.AdminUser).filter(models.AdminUser.company_id==company.id,models.AdminUser.role=="admin").count()
    accounts=db.query(models.AdminUser).filter(models.AdminUser.company_id==company.id).count()
    punches=db.query(models.PunchEvent).filter(models.PunchEvent.company_id==company.id).count()
    sizes=db.query(models.FaceEnrollmentImage.file_size).filter(models.FaceEnrollmentImage.company_id==company.id).all()
    storage=sum(int(x[0] or 0) for x in sizes)
    return {"employees":employees,"active_employees":active,"admins":admins,"accounts":accounts,"punch_events":punches,"storage_bytes":storage,"storage_mb":round(storage/1048576,2)}

@app.post("/api/developer/login")
def developer_login(payload:DeveloperLoginPayload,db:Session=Depends(get_db)):
    username=os.getenv("ATTENDEASE_DEVELOPER_USERNAME","Midun"); password=os.getenv("ATTENDEASE_DEVELOPER_PASSWORD","")
    if not password: raise HTTPException(status_code=503,detail="Developer login is not configured. Set ATTENDEASE_DEVELOPER_PASSWORD in the server environment.")
    if not secrets.compare_digest(payload.username,username) or not secrets.compare_digest(payload.password,password):
        _dev_audit(db,payload.username,"developer.login_failed","session");db.commit()
        raise HTTPException(status_code=401,detail="Incorrect developer credentials.")
    token=issue_token(username,"developer",0)
    _dev_audit(db,username,"developer.login_succeeded","session");db.commit()
    return {"access_token":token,"token_type":"bearer","role":"developer","username":username,"expires_in":int(os.getenv("ATTENDEASE_TOKEN_TTL_HOURS","8"))*3600}

@app.get("/api/developer/overview")
def developer_overview(_developer=Depends(_require_developer),db:Session=Depends(get_db)):
    previous=_developer_unscoped(db)
    try:
        companies=db.query(models.Company).order_by(models.Company.created_at.desc()).all(); rows=[]
        for c in companies:
            plan=db.get(models.SubscriptionPlan,c.plan_id) if c.plan_id else None
            rows.append({"company_id":c.id,"company_name":c.name,"created_at":c.created_at.isoformat() if c.created_at else None,
                "is_active":c.is_active,"plan_id":c.plan_id,"plan_name":plan.name if plan else "Custom / unassigned",
                "max_employees":c.max_employees,"max_admins":c.max_admins,"storage_limit_mb":c.storage_limit_mb,
                "subscription_expires_at":c.subscription_expires_at.isoformat() if c.subscription_expires_at else None,**_company_usage(db,c)})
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
        c=db.get(models.Company,company_id)
        if c is None: raise HTTPException(status_code=404,detail="Company not found.")
        changes=payload.model_dump(exclude_unset=True)
        if changes.get("plan_id") is not None:
            plan=db.get(models.SubscriptionPlan,changes["plan_id"])
            if plan is None or not plan.is_active: raise HTTPException(status_code=404,detail="Active subscription plan not found.")
            changes.update(max_employees=plan.max_employees,max_admins=plan.max_admins,storage_limit_mb=plan.storage_limit_mb)
        before={k:(getattr(c,k).isoformat() if isinstance(getattr(c,k),datetime) else getattr(c,k)) for k in changes}
        for k,v in changes.items(): setattr(c,k,v)
        if "name" in changes:
            accounts = db.query(models.AdminUser).filter(models.AdminUser.company_id == c.id).all()
            for account in accounts:
                account.company_name = c.name
        _dev_audit(db,developer["sub"],"developer.company_updated","company",str(c.id),{"before":before,"after":changes});db.commit()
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

