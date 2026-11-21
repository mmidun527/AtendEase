"""Company-scoped settings, shift assignment and recurring calendar helpers."""
import json
from datetime import date, timedelta, time
from types import SimpleNamespace
from zoneinfo import ZoneInfo
from datetime import datetime as _datetime

from sqlalchemy import or_

from . import models

SETTINGS_FIELDS = (
    "standard_required_hours", "night_required_hours", "night_window_start",
    "night_window_end", "night_window_enabled", "ot_minimum_minutes",
    "ot_half_hour_threshold", "attendance_day_start", "max_open_session_hours",
    "punch_cooldown_minutes", "face_stability_seconds",
    "recognition_consistent_frames", "face_rearm_seconds",
    "manual_scan_button_enabled",
)


def india_today() -> date:
    return _datetime.now(ZoneInfo("Asia/Kolkata")).date()


def settings_snapshot(settings) -> dict:
    result = {}
    for field in SETTINGS_FIELDS:
        value = getattr(settings, field)
        result[field] = value.isoformat() if hasattr(value, "isoformat") else value
    return result


def settings_namespace(values: dict):
    """Normalize a stored snapshot and fill fields absent from older snapshots.

    Settings revisions are persisted as JSON. When the schema evolves, a
    previously stored snapshot may not contain every field required by the
    current Settings response. Supply the same defaults as AttendanceSettings
    so reading historical snapshots remains backward-compatible.
    """
    defaults = {
        "standard_required_hours": 8,
        "night_required_hours": 7,
        "night_window_start": time(1, 30),
        "night_window_end": time(8, 30),
        "night_window_enabled": True,
        "ot_minimum_minutes": 60,
        "ot_half_hour_threshold": 30,
        "attendance_day_start": time(0, 0),
        "max_open_session_hours": 20,
        "punch_cooldown_minutes": 2,
        "face_stability_seconds": 2,
        "recognition_consistent_frames": 3,
        "face_rearm_seconds": 3,
        "manual_scan_button_enabled": True,
    }
    parsed = dict(defaults)
    parsed.update({key: value for key, value in dict(values).items() if value is not None})
    for field in ("night_window_start", "night_window_end", "attendance_day_start"):
        value = parsed.get(field)
        if isinstance(value, str):
            parsed[field] = time.fromisoformat(value)
    return SimpleNamespace(**parsed)


def ensure_settings_baseline(db, settings, actor: str = "phase23_baseline"):
    existing = db.query(models.AttendanceSettingsRevision).filter(
        models.AttendanceSettingsRevision.company_id == settings.company_id
    ).order_by(models.AttendanceSettingsRevision.effective_from.asc()).first()
    if existing:
        return existing
    revision = models.AttendanceSettingsRevision(
        company_id=settings.company_id,
        effective_from=date(1900, 1, 1),
        values_json=json.dumps(settings_snapshot(settings), separators=(",", ":")),
        created_by=actor,
    )
    db.add(revision)
    db.flush()
    return revision


def settings_for_date(db, work_date: date, company_id: int | None = None):
    company_id = company_id or db.info.get("company_id")
    query = db.query(models.AttendanceSettingsRevision).filter(
        models.AttendanceSettingsRevision.effective_from <= work_date
    )
    if company_id is not None:
        query = query.filter(models.AttendanceSettingsRevision.company_id == company_id)
    revision = query.order_by(
        models.AttendanceSettingsRevision.effective_from.desc(),
        models.AttendanceSettingsRevision.id.desc(),
    ).first()
    if revision:
        try:
            return settings_namespace(json.loads(revision.values_json))
        except (TypeError, ValueError, json.JSONDecodeError):
            pass
    fallback = db.query(models.AttendanceSettings)
    if company_id is not None:
        fallback = fallback.filter(models.AttendanceSettings.company_id == company_id)
    return fallback.order_by(models.AttendanceSettings.id.asc()).first()


def save_settings_revision(db, settings, values: dict, effective_from: date, actor: str):
    snapshot = {}
    for field in SETTINGS_FIELDS:
        value = values[field]
        snapshot[field] = value.isoformat() if hasattr(value, "isoformat") else value
    existing = db.query(models.AttendanceSettingsRevision).filter(
        models.AttendanceSettingsRevision.company_id == settings.company_id,
        models.AttendanceSettingsRevision.effective_from == effective_from,
    ).first()
    if existing:
        existing.values_json = json.dumps(snapshot, separators=(",", ":"))
        existing.created_by = actor
    else:
        db.add(models.AttendanceSettingsRevision(
            company_id=settings.company_id,
            effective_from=effective_from,
            values_json=json.dumps(snapshot, separators=(",", ":")),
            created_by=actor,
        ))
    return snapshot


def shift_assignment_for_date(db, employee_id: int, company_id: int, work_date: date):
    return db.query(models.EmployeeShiftAssignment).filter(
        models.EmployeeShiftAssignment.company_id == company_id,
        models.EmployeeShiftAssignment.employee_id == employee_id,
        models.EmployeeShiftAssignment.effective_from <= work_date,
        or_(
            models.EmployeeShiftAssignment.effective_to.is_(None),
            models.EmployeeShiftAssignment.effective_to > work_date,
        ),
    ).order_by(
        models.EmployeeShiftAssignment.effective_from.desc(),
        models.EmployeeShiftAssignment.id.desc(),
    ).first()


def settings_with_shift(settings, assignment):
    defaults = {
        "standard_required_hours": 8,
        "night_required_hours": 7,
        "night_window_start": time(1, 30),
        "night_window_end": time(8, 30),
        "night_window_enabled": True,
        "ot_minimum_minutes": 60,
        "ot_half_hour_threshold": 30,
        "attendance_day_start": time(0, 0),
        "max_open_session_hours": 20,
        "punch_cooldown_minutes": 2,
        "face_stability_seconds": 2,
        "recognition_consistent_frames": 3,
        "face_rearm_seconds": 3,
        "manual_scan_button_enabled": True,
    }
    if settings is not None:
        defaults.update({field: getattr(settings, field) for field in SETTINGS_FIELDS})
    defaults["standard_required_hours"] = assignment.required_hours_snapshot
    defaults["night_required_hours"] = assignment.required_hours_snapshot
    return SimpleNamespace(**defaults)


def assign_employee_shift(
    db, employee_id: int, shift_id: int, company_id: int,
    actor: str, reason: str, effective_from: date,
):
    reason = (reason or "").strip()
    if len(reason) < 3:
        raise ValueError("A reason of at least 3 characters is required.")
    employee = db.query(models.Employee).filter(
        models.Employee.id == employee_id,
        models.Employee.company_id == company_id,
    ).first()
    if employee is None:
        raise LookupError("Employee not found in this company.")
    shift = db.query(models.ShiftRule).filter(
        models.ShiftRule.id == shift_id,
        models.ShiftRule.company_id == company_id,
    ).first()
    if shift is None or not shift.is_active:
        raise LookupError("Active shift not found in this company.")
    current = db.query(models.EmployeeShiftAssignment).filter(
        models.EmployeeShiftAssignment.company_id == company_id,
        models.EmployeeShiftAssignment.employee_id == employee_id,
        models.EmployeeShiftAssignment.effective_to.is_(None),
    ).order_by(
        models.EmployeeShiftAssignment.effective_from.desc(),
        models.EmployeeShiftAssignment.id.desc(),
    ).first()
    values = {
        "shift_rule_id": shift.id,
        "shift_name_snapshot": shift.name,
        "required_hours_snapshot": shift.required_hours,
        "start_time_snapshot": shift.start_time,
        "end_time_snapshot": shift.end_time,
        "grace_period_minutes_snapshot": shift.grace_period_minutes,
    }
    if current and current.effective_from > effective_from:
        raise ValueError("The effective date conflicts with a later shift assignment.")
    if current and current.effective_from == effective_from:
        for key, value in values.items():
            setattr(current, key, value)
        current.created_by = actor
        current.reason = reason
        return current
    if current:
        current.effective_to = effective_from
    assignment = models.EmployeeShiftAssignment(
        company_id=company_id, employee_id=employee_id,
        effective_from=effective_from, created_by=actor, reason=reason,
        **values,
    )
    db.add(assignment)
    db.flush()
    return assignment


def current_weekly_schedule(db, company_id: int, on_date: date):
    rows = db.query(models.WeeklyCalendarRule).filter(
        models.WeeklyCalendarRule.company_id == company_id,
        models.WeeklyCalendarRule.effective_from <= on_date,
        or_(
            models.WeeklyCalendarRule.effective_to.is_(None),
            models.WeeklyCalendarRule.effective_to >= on_date,
        ),
    ).order_by(
        models.WeeklyCalendarRule.weekday.asc(),
        models.WeeklyCalendarRule.effective_from.desc(),
    ).all()
    by_weekday = {}
    for row in rows:
        by_weekday.setdefault(row.weekday, row)
    return [
        {"weekday": weekday, "day_type": by_weekday[weekday].day_type if weekday in by_weekday else "working_day"}
        for weekday in range(7)
    ]


def _rule_for_day(rules, day: date):
    matches = [
        row for row in rules
        if row.weekday == day.weekday()
        and row.effective_from <= day
        and (row.effective_to is None or row.effective_to >= day)
    ]
    return max(matches, key=lambda row: (row.effective_from, row.id)) if matches else None


def apply_weekly_schedule(db, company_id: int, schedule: list[dict], effective_from: date, actor: str):
    if effective_from < india_today():
        raise ValueError("Recurring schedules can only be changed from today onward.")
    normalized = {}
    for item in schedule:
        weekday = int(item["weekday"])
        day_type = item["day_type"]
        if weekday not in range(7) or day_type not in {"working_day", "weekly_off"}:
            raise ValueError("Each weekday must be marked working_day or weekly_off.")
        if weekday in normalized:
            raise ValueError("Each weekday can appear only once.")
        normalized[weekday] = day_type
    if set(normalized) != set(range(7)):
        raise ValueError("Provide one schedule entry for each weekday.")
    for weekday, day_type in normalized.items():
        current = db.query(models.WeeklyCalendarRule).filter(
            models.WeeklyCalendarRule.company_id == company_id,
            models.WeeklyCalendarRule.weekday == weekday,
            models.WeeklyCalendarRule.effective_to.is_(None),
        ).order_by(models.WeeklyCalendarRule.effective_from.desc()).first()
        if current and current.effective_from > effective_from:
            raise ValueError("The effective date conflicts with a later scheduled calendar change.")
        if current and current.effective_from == effective_from:
            current.day_type = day_type
            current.created_by = actor
        else:
            if current:
                current.effective_to = effective_from - timedelta(days=1)
            db.add(models.WeeklyCalendarRule(
                company_id=company_id, weekday=weekday, day_type=day_type,
                effective_from=effective_from, created_by=actor,
            ))
    db.flush()
    end_date = effective_from + timedelta(days=730)
    rules = db.query(models.WeeklyCalendarRule).filter(
        models.WeeklyCalendarRule.company_id == company_id,
        models.WeeklyCalendarRule.effective_from <= end_date,
        or_(
            models.WeeklyCalendarRule.effective_to.is_(None),
            models.WeeklyCalendarRule.effective_to >= effective_from,
        ),
    ).all()
    entries = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.company_id == company_id,
        models.AttendanceCalendarDay.calendar_date >= effective_from,
        models.AttendanceCalendarDay.calendar_date <= end_date,
    ).all()
    by_date = {row.calendar_date: row for row in entries}
    generated = updated = removed = 0
    current_day = effective_from
    while current_day <= end_date:
        rule = _rule_for_day(rules, current_day)
        row = by_date.get(current_day)
        if rule and rule.day_type == "weekly_off":
            if row is None:
                db.add(models.AttendanceCalendarDay(
                    company_id=company_id, calendar_date=current_day,
                    title="Weekly off", day_type="weekly_off",
                    source="weekly_schedule", source_record_id=rule.id,
                    created_by=actor,
                ))
                generated += 1
            elif row.source == "weekly_schedule":
                row.day_type = "weekly_off"
                row.title = "Weekly off"
                row.source_record_id = rule.id
                updated += 1
        elif row is not None and row.source == "weekly_schedule":
            db.delete(row)
            removed += 1
        current_day += timedelta(days=1)
    return {"generated": generated, "updated": updated, "removed": removed, "through": end_date.isoformat()}


def create_annual_holiday(db, company_id: int, month: int, day_number: int, title: str, effective_from: date, actor: str):
    from calendar import monthrange
    if month not in range(1, 13) or day_number < 1 or day_number > monthrange(2000, month)[1]:
        raise ValueError("Provide a valid month and day.")
    title = (title or "").strip()
    if not title:
        raise ValueError("Holiday name is required.")
    if effective_from < india_today():
        raise ValueError("Recurring holidays cannot be backdated.")
    duplicate = db.query(models.AnnualHolidayRule).filter(
        models.AnnualHolidayRule.company_id == company_id,
        models.AnnualHolidayRule.month == month,
        models.AnnualHolidayRule.day == day_number,
        models.AnnualHolidayRule.title.ilike(title),
        models.AnnualHolidayRule.is_active.is_(True),
    ).first()
    if duplicate:
        raise ValueError("This recurring annual holiday already exists.")
    rule = models.AnnualHolidayRule(
        company_id=company_id, month=month, day=day_number,
        title=title, effective_from=effective_from, created_by=actor,
    )
    db.add(rule)
    db.flush()
    for year in range(effective_from.year, min(effective_from.year + 5, 2100) + 1):
        try:
            holiday_date = date(year, month, day_number)
        except ValueError:
            continue
        if holiday_date < effective_from:
            continue
        existing = db.query(models.AttendanceCalendarDay).filter(
            models.AttendanceCalendarDay.company_id == company_id,
            models.AttendanceCalendarDay.calendar_date == holiday_date,
        ).first()
        if existing is None:
            db.add(models.AttendanceCalendarDay(
                company_id=company_id, calendar_date=holiday_date,
                title=title, day_type="holiday", source="annual_holiday",
                source_record_id=rule.id, created_by=actor,
            ))
    return rule


def deactivate_annual_holiday(db, company_id: int, rule_id: int, today: date | None = None):
    today = today or india_today()
    rule = db.query(models.AnnualHolidayRule).filter(
        models.AnnualHolidayRule.company_id == company_id,
        models.AnnualHolidayRule.id == rule_id,
    ).first()
    if rule is None:
        raise LookupError("Recurring holiday not found.")
    rule.is_active = False
    rows = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.company_id == company_id,
        models.AttendanceCalendarDay.source == "annual_holiday",
        models.AttendanceCalendarDay.source_record_id == rule.id,
        models.AttendanceCalendarDay.calendar_date >= today,
    ).all()
    for row in rows:
        db.delete(row)
    return len(rows)
