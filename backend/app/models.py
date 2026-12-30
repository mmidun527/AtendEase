from datetime import datetime, date, time
from sqlalchemy import (
    String, Integer, Date, DateTime, Time, ForeignKey, Text,
    Boolean, UniqueConstraint, Index, Float, text
)
from sqlalchemy.orm import Mapped, mapped_column, relationship, declared_attr, Session as OrmSession, with_loader_criteria
from sqlalchemy import event
from .database import Base

class TenantMixin:
    @declared_attr
    def company_id(cls):
        return mapped_column(Integer, nullable=False, default=1, index=True)

class Company(Base):
    __tablename__ = "companies"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(160), nullable=False, index=True)
    email: Mapped[str | None] = mapped_column(String(254), nullable=True, unique=True, index=True)
    contact_number: Mapped[str | None] = mapped_column(String(30), nullable=True)
    address: Mapped[str | None] = mapped_column(Text, nullable=True)
    gstin: Mapped[str | None] = mapped_column(String(15), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    plan_id: Mapped[int | None] = mapped_column(ForeignKey("subscription_plans.id"), nullable=True)
    max_employees: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    max_admins: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    storage_limit_mb: Mapped[int] = mapped_column(Integer, default=250, nullable=False)
    subscription_starts_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    subscription_expires_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    suspension_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    suspended_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    suspension_expires_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    suspended_by: Mapped[str | None] = mapped_column(String(80), nullable=True)

class SubscriptionPlan(Base):
    __tablename__ = "subscription_plans"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(80), unique=True, nullable=False)
    monthly_price: Mapped[float] = mapped_column(Float, default=0, nullable=False)
    annual_price: Mapped[float] = mapped_column(Float, default=0, nullable=False)
    max_employees: Mapped[int] = mapped_column(Integer, default=25, nullable=False)
    max_admins: Mapped[int] = mapped_column(Integer, default=1, nullable=False)
    storage_limit_mb: Mapped[int] = mapped_column(Integer, default=250, nullable=False)
    features_json: Mapped[str] = mapped_column(Text, default="[]", nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)

class DeveloperAccount(Base):
    __tablename__ = "developer_accounts"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    username: Mapped[str] = mapped_column(String(80), unique=True, nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    token_version: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    session_ttl_hours: Mapped[int] = mapped_column(Integer, default=8, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)


class DeveloperSession(Base):
    __tablename__ = "developer_sessions"
    session_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    username: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    ip_address: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False, index=True)
    last_activity_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, index=True)

class DeveloperAuditLog(Base):
    __tablename__ = "developer_audit_logs"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    actor_username: Mapped[str] = mapped_column(String(80), nullable=False)
    action: Mapped[str] = mapped_column(String(100), nullable=False, index=True)
    entity_type: Mapped[str] = mapped_column(String(60), nullable=False)
    entity_id: Mapped[str | None] = mapped_column(String(80), nullable=True)
    details: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False, index=True)

class Department(TenantMixin, Base):
    __tablename__ = "departments"
    __table_args__ = (UniqueConstraint("name", "company_id", name="uq_department_company_name"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    employees: Mapped[list["Employee"]] = relationship(back_populates="department")

class Employee(TenantMixin, Base):
    __tablename__ = "employees"
    __table_args__ = (
        UniqueConstraint("company_id", "employee_code", name="uq_employee_company_code"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    employee_code: Mapped[str] = mapped_column(String(40), nullable=False)
    full_name: Mapped[str] = mapped_column(String(160), nullable=False)
    department_id: Mapped[int | None] = mapped_column(ForeignKey("departments.id"))
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)
    department: Mapped[Department | None] = relationship(back_populates="employees")
    enrollment_images: Mapped[list["FaceEnrollmentImage"]] = relationship(
        back_populates="employee", cascade="all, delete-orphan"
    )

class EmployeeDepartmentAssignment(TenantMixin, Base):
    """Effective-dated department attribution for one employee."""

    __tablename__ = "employee_department_assignments"
    __table_args__ = (
        Index(
            "ix_department_assignment_employee_date",
            "company_id", "employee_id", "effective_from",
        ),
        Index(
            "ix_department_assignment_open",
            "company_id", "employee_id", "effective_to",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    employee_id: Mapped[int] = mapped_column(
        ForeignKey("employees.id"), nullable=False, index=True
    )
    department_id: Mapped[int | None] = mapped_column(
        ForeignKey("departments.id"), nullable=True, index=True
    )
    effective_from: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    effective_to: Mapped[date | None] = mapped_column(Date, nullable=True)
    created_at: Mapped[datetime] = mapped_column(
        DateTime, default=datetime.utcnow, nullable=False
    )
    created_by: Mapped[str] = mapped_column(String(80), nullable=False)
    reason: Mapped[str] = mapped_column(Text, nullable=False)


class ShiftRule(TenantMixin, Base):
    __tablename__ = "shift_rules"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    name: Mapped[str] = mapped_column(String(100), nullable=False)
    required_hours: Mapped[int] = mapped_column(Integer, nullable=False)
    applies_from: Mapped[time | None] = mapped_column(Time, nullable=True)
    is_default: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)

class FaceTemplate(TenantMixin, Base):
    __tablename__ = "face_templates"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    employee_id: Mapped[int] = mapped_column(ForeignKey("employees.id"), nullable=False, index=True)
    embedding_json: Mapped[str] = mapped_column(Text, nullable=False)
    model_version: Mapped[str] = mapped_column(String(80), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)

class FaceEnrollmentImage(TenantMixin, Base):
    __tablename__ = "face_enrollment_images"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    employee_id: Mapped[int] = mapped_column(ForeignKey("employees.id"), nullable=False, index=True)
    stored_filename: Mapped[str] = mapped_column(String(255), unique=True, nullable=False)
    content_type: Mapped[str] = mapped_column(String(80), nullable=False)
    file_size: Mapped[int] = mapped_column(Integer, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)
    employee: Mapped[Employee] = relationship(back_populates="enrollment_images")

class PunchEvent(TenantMixin, Base):
    __tablename__ = "punch_events"
    __table_args__ = (Index("ix_punch_employee_time", "employee_id", "occurred_at"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    employee_id: Mapped[int] = mapped_column(ForeignKey("employees.id"), nullable=False)
    event_type: Mapped[str] = mapped_column(String(3), nullable=False)
    occurred_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    source: Mapped[str] = mapped_column(String(30), default="mobile_camera", nullable=False)
    confidence: Mapped[float | None] = mapped_column(Float, nullable=True)
    is_voided: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    voided_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    voided_by: Mapped[str | None] = mapped_column(String(80), nullable=True)
    void_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)

class OfflinePunchReceipt(Base):
    """Idempotency and reconciliation receipt for one native-terminal offline event."""
    __tablename__ = "offline_punch_receipts"
    __table_args__ = (
        UniqueConstraint("company_id", "device_id", "event_id", name="uq_offline_receipt_company_device_event"),
        Index("ix_offline_receipt_company_status_time", "company_id", "status", "received_at"),
        Index("ix_offline_receipt_employee_time", "company_id", "employee_id", "captured_at"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    company_id: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    device_id: Mapped[str] = mapped_column(String(128), nullable=False)
    event_id: Mapped[str] = mapped_column(String(36), nullable=False)
    employee_id: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    event_type: Mapped[str] = mapped_column(String(3), nullable=False)
    captured_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    confidence: Mapped[float] = mapped_column(Float, nullable=False)
    status: Mapped[str] = mapped_column(String(24), nullable=False, default="pending")
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    punch_event_id: Mapped[int | None] = mapped_column(Integer, nullable=True, index=True)
    received_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)


class AttendanceSession(TenantMixin, Base):
    __tablename__ = "attendance_sessions"
    __table_args__ = (
        Index(
            "uq_attendance_active_session_employee",
            "company_id", "employee_id", unique=True,
            postgresql_where=text("status IN ('open', 'stale_pending_review')"),
            sqlite_where=text("status IN ('open', 'stale_pending_review')"),
        ),
        Index("ix_attendance_session_employee_status", "employee_id", "status"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    employee_id: Mapped[int] = mapped_column(ForeignKey("employees.id"), nullable=False, index=True)
    in_event_id: Mapped[int] = mapped_column(Integer, nullable=False, unique=True)
    out_event_id: Mapped[int | None] = mapped_column(Integer, nullable=True, unique=True)
    started_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)
    ended_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    status: Mapped[str] = mapped_column(String(30), default="open", nullable=False, index=True)
    resolved_by: Mapped[str | None] = mapped_column(String(80), nullable=True)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    resolution_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)

class PendingAttendancePunch(TenantMixin, Base):
    __tablename__ = "pending_attendance_punches"
    __table_args__ = (
        Index(
            "uq_pending_attendance_punch_employee",
            "company_id", "employee_id", unique=True,
            postgresql_where=text("status = 'pending_admin_review'"),
            sqlite_where=text("status = 'pending_admin_review'"),
        ),
        Index("ix_pending_attendance_punch_status_time", "status", "captured_at"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    employee_id: Mapped[int] = mapped_column(ForeignKey("employees.id"), nullable=False, index=True)
    session_id: Mapped[int] = mapped_column(ForeignKey("attendance_sessions.id"), nullable=False, index=True)
    recognition_grant_id: Mapped[int] = mapped_column(Integer, nullable=False, unique=True)
    captured_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)
    confidence: Mapped[float] = mapped_column(Float, nullable=False)
    source: Mapped[str] = mapped_column(String(40), default="auto_face", nullable=False)
    status: Mapped[str] = mapped_column(String(30), default="pending_admin_review", nullable=False)
    resolved_action: Mapped[str | None] = mapped_column(String(50), nullable=True)
    previous_out_event_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    new_in_event_id: Mapped[int | None] = mapped_column(Integer, nullable=True)
    resolved_by: Mapped[str | None] = mapped_column(String(80), nullable=True)
    resolved_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    resolution_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)


class DailyAttendance(TenantMixin, Base):
    __tablename__ = "daily_attendance"
    __table_args__ = (UniqueConstraint("employee_id", "work_date", name="uq_daily_employee_date"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    employee_id: Mapped[int] = mapped_column(ForeignKey("employees.id"), nullable=False)
    work_date: Mapped[date] = mapped_column(Date, nullable=False)
    total_minutes: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    required_minutes: Mapped[int] = mapped_column(Integer, default=480, nullable=False)
    extra_minutes: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    ot_hours: Mapped[float] = mapped_column(Float, default=0.0, nullable=False)
    calculation_status: Mapped[str] = mapped_column(String(30), default="pending", nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

class AdminUser(TenantMixin, Base):
    __tablename__ = "admin_users"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    username: Mapped[str] = mapped_column(String(80), unique=True, nullable=False)
    password_hash: Mapped[str] = mapped_column(String(255), nullable=False)
    role: Mapped[str] = mapped_column(String(30), default="admin", nullable=False)
    company_name: Mapped[str] = mapped_column(String(160), default="", nullable=False)
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)
    locked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    locked_until: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    lock_reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    deactivated_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    force_password_reset: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    password_reset_requested_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    token_version: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    failed_login_attempts: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    last_login_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    last_activity_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    login_tracking_started_at: Mapped[datetime | None] = mapped_column(DateTime, default=datetime.utcnow, nullable=True)

class AuditLog(TenantMixin, Base):
    __tablename__ = "audit_logs"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    actor_username: Mapped[str] = mapped_column(String(80), nullable=False)
    action: Mapped[str] = mapped_column(String(100), nullable=False)
    entity_type: Mapped[str] = mapped_column(String(60), nullable=False)
    entity_id: Mapped[str | None] = mapped_column(String(80), nullable=True)
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    details: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)


class FaceRecognitionGrant(TenantMixin, Base):
    __tablename__ = "face_recognition_grants"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    employee_id: Mapped[int] = mapped_column(ForeignKey("employees.id"), nullable=False, index=True)
    confidence: Mapped[float] = mapped_column(Float, nullable=False)
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False)
    consumed_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)


class AttendanceCalendarDay(TenantMixin, Base):
    __tablename__ = "attendance_calendar_days"
    __table_args__ = (UniqueConstraint("calendar_date", "company_id", name="uq_calendar_company_date"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    calendar_date: Mapped[date] = mapped_column(Date, nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(160), nullable=False)
    day_type: Mapped[str] = mapped_column(String(30), default="holiday", nullable=False)
    created_by: Mapped[str] = mapped_column(String(80), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)


class AttendanceSettings(TenantMixin, Base):
    __tablename__ = "attendance_settings"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    standard_required_hours: Mapped[int] = mapped_column(Integer, default=8, nullable=False)
    night_required_hours: Mapped[int] = mapped_column(Integer, default=7, nullable=False)
    night_window_start: Mapped[time] = mapped_column(Time, default=time(1, 30), nullable=False)
    night_window_end: Mapped[time] = mapped_column(Time, default=time(8, 30), nullable=False)
    night_window_enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    ot_minimum_minutes: Mapped[int] = mapped_column(Integer, default=60, nullable=False)
    ot_half_hour_threshold: Mapped[int] = mapped_column(Integer, default=30, nullable=False)
    attendance_day_start: Mapped[time] = mapped_column(Time, default=time(0, 0), nullable=False)
    max_open_session_hours: Mapped[int] = mapped_column(Integer, default=20, nullable=False)
    punch_cooldown_minutes: Mapped[int] = mapped_column(Integer, default=2, nullable=False)
    face_stability_seconds: Mapped[int] = mapped_column(Integer, default=2, nullable=False)
    recognition_consistent_frames: Mapped[int] = mapped_column(Integer, default=3, nullable=False)
    face_rearm_seconds: Mapped[int] = mapped_column(Integer, default=3, nullable=False)
    manual_scan_button_enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)


class NotificationSubscription(TenantMixin, Base):
    __tablename__ = "notification_subscriptions"
    __table_args__ = (UniqueConstraint("endpoint", name="uq_notification_endpoint"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("admin_users.id", ondelete="CASCADE"), nullable=False, index=True)
    endpoint: Mapped[str] = mapped_column(Text, nullable=False)
    p256dh: Mapped[str] = mapped_column(Text, nullable=False)
    auth: Mapped[str] = mapped_column(String(255), nullable=False)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)
    last_success_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class NotificationEvent(TenantMixin, Base):
    __tablename__ = "notification_events"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    recipient_user_id: Mapped[int | None] = mapped_column(ForeignKey("admin_users.id", ondelete="SET NULL"), nullable=True, index=True)
    event_type: Mapped[str] = mapped_column(String(60), nullable=False, index=True)
    title: Mapped[str] = mapped_column(String(160), nullable=False)
    body: Mapped[str] = mapped_column(String(500), nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False, index=True)
    delivered_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    read_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, index=True)


_TENANT_MODELS = [Department, Employee, EmployeeDepartmentAssignment, ShiftRule, FaceTemplate, FaceEnrollmentImage, PunchEvent, AttendanceSession, PendingAttendancePunch, DailyAttendance, AdminUser, AuditLog, FaceRecognitionGrant, AttendanceCalendarDay, AttendanceSettings, NotificationSubscription, NotificationEvent]

@event.listens_for(OrmSession, "do_orm_execute")
def _apply_company_scope(execute_state):
    company_id = execute_state.session.info.get("company_id")
    if company_id is None:
        return
    for model in _TENANT_MODELS:
        execute_state.statement = execute_state.statement.options(
            with_loader_criteria(model, lambda cls: cls.company_id == company_id, include_aliases=True)
        )

@event.listens_for(OrmSession, "before_flush")
def _assign_company_scope(session, flush_context, instances):
    company_id = session.info.get("company_id")
    if company_id is None:
        return
    for obj in session.new:
        if isinstance(obj, tuple(_TENANT_MODELS)):
            # The active request tenant is authoritative. Several tenant models
            # default company_id to 1 for legacy compatibility; allowing that
            # default to survive in a scoped session can write into the wrong tenant.
            obj.company_id = company_id



# Restored legacy Developer Console models (Phase 26 must not remove these).
class DeveloperFeatureSetting(Base):
    __tablename__ = "developer_feature_settings"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    feature_key: Mapped[str] = mapped_column(String(80), unique=True, nullable=False, index=True)
    enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    updated_by: Mapped[str] = mapped_column(String(80), nullable=False, default="system")
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)

class CompanyFeatureOverride(Base):
    __tablename__ = "company_feature_overrides"
    __table_args__ = (UniqueConstraint("company_id", "feature_key", name="uq_company_feature_override"),)
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    company_id: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    feature_key: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    enabled: Mapped[bool] = mapped_column(Boolean, nullable=False)
    updated_by: Mapped[str] = mapped_column(String(80), nullable=False)
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)

class DeveloperRegistrationSetting(Base):
    __tablename__ = "developer_registration_settings"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    registration_enabled: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    registration_message: Mapped[str] = mapped_column(Text, default="Company registration is currently unavailable.", nullable=False)
    updated_by: Mapped[str] = mapped_column(String(80), nullable=False, default="system")
    updated_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)

class CompanySuspensionHistory(Base):
    __tablename__ = "company_suspension_history"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    company_id: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    company_name_snapshot: Mapped[str | None] = mapped_column(String(160), nullable=True)
    previous_status: Mapped[str | None] = mapped_column(String(30), nullable=True)
    new_status: Mapped[str | None] = mapped_column(String(30), nullable=True)
    action: Mapped[str] = mapped_column(String(50), nullable=False)
    reason: Mapped[str] = mapped_column(Text, nullable=False)
    actor_username: Mapped[str] = mapped_column(String(80), nullable=False)
    actor_role: Mapped[str] = mapped_column(String(30), default="developer", nullable=False)
    suspension_expires_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    is_automatic: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False, index=True)

class UserSession(Base):
    __tablename__ = "user_sessions"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    session_id: Mapped[str] = mapped_column(String(64), unique=True, nullable=False, index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("admin_users.id"), nullable=False, index=True)
    company_id: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    username: Mapped[str] = mapped_column(String(80), nullable=False)
    token_version: Mapped[int] = mapped_column(Integer, default=0, nullable=False)
    ip_address: Mapped[str | None] = mapped_column(String(64), nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False, index=True)
    last_activity_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    expires_at: Mapped[datetime] = mapped_column(DateTime, nullable=False, index=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True, index=True)
    revoked_by: Mapped[str | None] = mapped_column(String(80), nullable=True)
    revocation_reason: Mapped[str | None] = mapped_column(Text, nullable=True)

class TerminalDevice(Base):
    """One registered native Android device per company Terminal account."""
    __tablename__ = "terminal_devices"
    __table_args__ = (
        UniqueConstraint("user_id", name="uq_terminal_device_user"),
        UniqueConstraint("device_id", name="uq_terminal_device_installation"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    company_id: Mapped[int] = mapped_column(Integer, nullable=False, index=True)
    user_id: Mapped[int] = mapped_column(ForeignKey("admin_users.id"), nullable=False, index=True)
    username: Mapped[str] = mapped_column(String(80), nullable=False)
    device_id: Mapped[str] = mapped_column(String(128), nullable=False)
    device_name: Mapped[str] = mapped_column(String(160), nullable=False, default="Android terminal")
    is_active: Mapped[bool] = mapped_column(Boolean, default=True, nullable=False)
    registered_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False)
    last_seen_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime, nullable=True)


class PlatformUserEvent(Base):
    __tablename__ = "platform_user_events"
    __table_args__ = (
        Index("ix_platform_user_event_user_time", "user_id", "created_at"),
        Index("ix_platform_user_event_company_time", "company_id", "created_at"),
        Index("ix_platform_user_event_type_time", "event_type", "created_at"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    user_id: Mapped[int | None] = mapped_column(ForeignKey("admin_users.id"), nullable=True, index=True)
    company_id: Mapped[int | None] = mapped_column(Integer, nullable=True, index=True)
    username: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    role: Mapped[str | None] = mapped_column(String(30), nullable=True)
    event_type: Mapped[str] = mapped_column(String(80), nullable=False, index=True)
    result: Mapped[str] = mapped_column(String(20), default="success", nullable=False)
    reason: Mapped[str | None] = mapped_column(Text, nullable=True)
    ip_address: Mapped[str | None] = mapped_column(String(64), nullable=True)
    actor_username: Mapped[str | None] = mapped_column(String(80), nullable=True)
    actor_role: Mapped[str] = mapped_column(String(30), default="system", nullable=False)
    details: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime, default=datetime.utcnow, nullable=False, index=True)
