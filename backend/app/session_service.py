"""Company-scoped attendance-session state helpers for Phase 15."""
from datetime import datetime, timedelta
from sqlalchemy.orm import Session

from . import models


ACTIVE_SESSION_STATES = ("open", "stale_pending_review")


def last_valid_punch(db: Session, employee_id: int):
    return (
        db.query(models.PunchEvent)
        .filter(
            models.PunchEvent.employee_id == employee_id,
            models.PunchEvent.is_voided.is_(False),
        )
        .order_by(models.PunchEvent.occurred_at.desc(), models.PunchEvent.id.desc())
        .first()
    )


def get_or_reconcile_session(
    db: Session,
    employee: models.Employee,
    settings: models.AttendanceSettings,
    now: datetime,
):
    """Return the employee's current session, reconstructing legacy history safely.

    Existing Phase 14 databases only have punch events. If the latest valid event
    is IN, this helper creates a corresponding open session on first use.
    """
    session = (
        db.query(models.AttendanceSession)
        .filter(
            models.AttendanceSession.employee_id == employee.id,
            models.AttendanceSession.status.in_(ACTIVE_SESSION_STATES),
        )
        .with_for_update()
        .order_by(models.AttendanceSession.id.desc())
        .first()
    )
    last = last_valid_punch(db, employee.id)

    if session is not None:
        if last and last.id == session.in_event_id and last.event_type == "IN":
            pass
        elif last and last.event_type == "OUT" and last.occurred_at >= session.started_at:
            session.out_event_id = last.id
            session.ended_at = last.occurred_at
            # A stale session is closed for live punching, but remains in the
            # review queue until an administrator confirms or corrects it.
            session.status = (
                "closed_pending_review"
                if session.status == "stale_pending_review"
                else "closed"
            )
            session.updated_at = now
            session = None
        elif last and last.event_type == "IN" and last.id != session.in_event_id:
            # A second IN without a corresponding OUT is ambiguous. Never
            # auto-close the first session or silently begin a replacement.
            if session.status != "stale_pending_review":
                session.status = "stale_pending_review"
                session.updated_at = now
                db.add(models.AuditLog(
                    actor_username="system",
                    action="attendance.session_conflict_review_required",
                    entity_type="attendance_session",
                    entity_id=str(session.id),
                    reason="A later IN exists without a matching OUT for the current session.",
                    details=f'{{"employee_id":{employee.id},"current_in_event_id":{session.in_event_id},"later_in_event_id":{last.id}}}',
                ))
        elif last is None or last.is_voided:
            session.status = "void"
            session.resolved_at = now
            session.resolution_reason = "Session no longer has a valid IN punch."
            session.updated_at = now
            session = None

    if session is None and last is not None and last.event_type == "IN":
        session = models.AttendanceSession(
            employee_id=employee.id,
            in_event_id=last.id,
            started_at=last.occurred_at,
            status="open",
            updated_at=now,
        )
        db.add(session)
        db.flush()

    if session is not None and session.status == "open":
        threshold = max(1, int(settings.max_open_session_hours or 20))
        if now - session.started_at >= timedelta(hours=threshold):
            session.status = "stale_pending_review"
            session.updated_at = now
            db.add(models.AuditLog(
                actor_username="system",
                action="attendance.session_marked_stale",
                entity_type="attendance_session",
                entity_id=str(session.id),
                reason="Open session exceeded the configured stale-session threshold.",
                details=(
                    f'{{"employee_id":{employee.id},"started_at":"{session.started_at.isoformat()}",'
                    f'"threshold_hours":{threshold}}}'
                ),
            ))
            db.flush()

    return session


def rearm_session_from_history(
    db: Session,
    employee: models.Employee,
    settings: models.AttendanceSettings,
    now: datetime,
):
    """Reconcile the active session after a manual/testing/correction event."""
    return get_or_reconcile_session(db, employee, settings, now)


def session_age_hours(session: models.AttendanceSession, now: datetime) -> float:
    return round(max(0.0, (now - session.started_at).total_seconds() / 3600), 2)


def duplicate_cooldown_remaining_seconds(last_punch, now: datetime, cooldown_minutes: int) -> int:
    """Return seconds remaining in the per-employee punch cooldown."""
    cooldown_seconds = max(0, int(cooldown_minutes or 0)) * 60
    if last_punch is None or cooldown_seconds == 0:
        return 0
    elapsed = max(0, int((now - last_punch.occurred_at).total_seconds()))
    return max(0, cooldown_seconds - elapsed)
