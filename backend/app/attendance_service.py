from datetime import datetime, date, time, timedelta
from zoneinfo import ZoneInfo
from sqlalchemy.orm import Session

from . import models

IST = ZoneInfo("Asia/Kolkata")


def now_ist_naive() -> datetime:
    """Return India local wall-clock time as naive datetime for existing DB schema."""
    return datetime.now(IST).replace(tzinfo=None)


def next_punch_for_employee(db: Session, employee_id: int) -> str:
    last = db.query(models.PunchEvent).filter(
        models.PunchEvent.employee_id == employee_id,
        models.PunchEvent.is_voided.is_(False),
    ).order_by(models.PunchEvent.occurred_at.desc(), models.PunchEvent.id.desc()).first()
    return "IN" if last is None or last.event_type == "OUT" else "OUT"


def get_required_minutes(sessions: list[dict], work_date: date, settings=None) -> int:
    """Seven-hour shift applies only when one continuous session covers 01:30–08:30."""
    # A night shift is attributed to the date on which its IN punch occurs.
    # Therefore, when an employee clocks in before midnight (for example
    # 23:00 on Nov 5), the qualifying 01:30–08:30 window is on the following
    # calendar date (Nov 6). Also check the work_date itself for shifts that
    # begin after midnight.
    window_start_time = settings.night_window_start if settings else time(1, 30)
    window_end_time = settings.night_window_end if settings else time(8, 30)
    night_hours = settings.night_required_hours if settings else 7
    standard_hours = settings.standard_required_hours if settings else 8
    enabled = settings.night_window_enabled if settings else True
    window_dates = (work_date, work_date + timedelta(days=1))
    for session in sessions:
        started = session.get("in_at")
        ended = session.get("out_at")
        if not started or not ended:
            continue
        if enabled:
            for window_date in window_dates:
                window_start = datetime.combine(window_date, window_start_time)
                window_end = datetime.combine(window_date, window_end_time)
                if started <= window_start and ended >= window_end:
                    return night_hours * 60
    return standard_hours * 60



def calculate_excel_overtime(extra_minutes: int, settings=None) -> float:
    """Apply the company-configured overtime rounding thresholds."""
    extra_minutes = max(0, int(extra_minutes))
    minimum = settings.ot_minimum_minutes if settings else 60
    threshold = settings.ot_half_hour_threshold if settings else 30
    if extra_minutes < minimum:
        return 0.0
    whole_hours, remaining_minutes = divmod(extra_minutes, 60)
    return float(whole_hours) + (0.5 if remaining_minutes >= threshold else 0.0)



def calendar_day_info(db: Session, work_date: date) -> dict:
    """Resolve a date's explicit company calendar entry.

    Unmarked dates are treated as scheduled workdays. Weekly offs are not
    inferred from weekdays because the company's schedule may vary.
    """
    entry = db.query(models.AttendanceCalendarDay).filter(
        models.AttendanceCalendarDay.calendar_date == work_date
    ).first()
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


def attendance_work_date(db: Session, timestamp: datetime) -> date:
    from .settings_service import settings_for_date
    cfg = settings_for_date(db, timestamp.date())
    boundary = cfg.attendance_day_start if cfg else time(0, 0)
    return timestamp.date() if timestamp.time() >= boundary else timestamp.date() - timedelta(days=1)


def employee_day_summary(
    db: Session,
    employee: models.Employee,
    work_date: date,
    *,
    settings_override=None,
    events_override=None,
    day_info_override=None,
):
    # Include the previous date so an overnight session that started yesterday
    # is paired correctly, and two following dates for overnight OUT punches.
    from .settings_service import settings_for_date, shift_assignment_for_date, settings_with_shift
    settings = settings_for_date(db, work_date, employee.company_id)
    if settings is None:
        settings = settings_override if settings_override is not None else db.query(
            models.AttendanceSettings
        ).filter(models.AttendanceSettings.company_id == employee.company_id).first()
    shift_assignment = shift_assignment_for_date(db, employee.id, employee.company_id, work_date)
    if shift_assignment is not None:
        settings = settings_with_shift(settings, shift_assignment)
    day_start = settings.attendance_day_start if settings else time(0, 0)
    start = datetime.combine(work_date - timedelta(days=1), day_start)
    end = datetime.combine(work_date + timedelta(days=2), day_start)
    if events_override is None:
        events = db.query(models.PunchEvent).filter(
            models.PunchEvent.employee_id == employee.id,
            models.PunchEvent.is_voided.is_(False),
            models.PunchEvent.occurred_at >= start,
            models.PunchEvent.occurred_at <= end,
        ).order_by(models.PunchEvent.occurred_at.asc(), models.PunchEvent.id.asc()).all()
    else:
        events = [event for event in events_override if start <= event.occurred_at <= end]

    open_in = None
    sessions = []
    for event in events:
        if event.event_type == "IN":
            if open_in is None:
                open_in = event
        elif event.event_type == "OUT" and open_in is not None:
            if datetime.combine(work_date, day_start) <= open_in.occurred_at < datetime.combine(work_date + timedelta(days=1), day_start):
                duration = max(0, int((event.occurred_at - open_in.occurred_at).total_seconds() // 60))
                sessions.append({
                    "in_at": open_in.occurred_at,
                    "out_at": event.occurred_at,
                    "minutes": duration,
                    "in_event_id": open_in.id,
                    "out_event_id": event.id,
                })
            open_in = None

    open_session = None
    if open_in is not None and datetime.combine(work_date, day_start) <= open_in.occurred_at < datetime.combine(work_date + timedelta(days=1), day_start):
        open_session = {
            "in_at": open_in.occurred_at,
            "out_at": None,
            "minutes": 0,
            "in_event_id": open_in.id,
            "out_event_id": None,
        }

    all_sessions = sessions + ([open_session] if open_session else [])
    first_in = all_sessions[0]["in_at"] if all_sessions else None
    total_minutes = sum(item["minutes"] for item in sessions)
    required_minutes = get_required_minutes(sessions, work_date, settings) if sessions else (settings.standard_required_hours * 60 if settings else 480)
    # An open session is incomplete: do not publish an exaggerated negative
    # extra-minutes value until its OUT time is known.
    extra_minutes = 0 if open_session else total_minutes - required_minutes
    ot_hours = calculate_excel_overtime(extra_minutes, settings)
    day_info = day_info_override if day_info_override is not None else calendar_day_info(db, work_date)
    has_punch = bool(all_sessions)
    if not has_punch:
        status = "absent" if day_info["is_scheduled_workday"] else day_info["calendar_day_type"]
    elif open_session:
        status = "in_progress"
    elif not day_info["is_scheduled_workday"]:
        status = "worked_on_off_day"
    elif total_minutes >= required_minutes:
        status = "completed"
    else:
        status = "short_hours"

    return {
        "employee_id": employee.id,
        "employee_code": employee.employee_code,
        "full_name": employee.full_name,
        "work_date": work_date.isoformat(),
        **day_info,
        "has_punch": has_punch,
        "first_in": first_in.isoformat(sep=" ", timespec="minutes") if first_in else None,
        "last_out": sessions[-1]["out_at"].isoformat(sep=" ", timespec="minutes") if sessions else None,
        "total_minutes": total_minutes,
        "total_hours": round(total_minutes / 60, 2),
        "required_minutes": required_minutes,
        "required_hours": round(required_minutes / 60, 2),
        "extra_minutes": extra_minutes,
        "ot_hours": ot_hours,
        "has_extra_time": extra_minutes > 0,
        "status": status,
        "open_session": bool(open_session),
        "sessions": [
            {
                **item,
                "in_at": item["in_at"].isoformat(sep=" ", timespec="minutes"),
                "out_at": item["out_at"].isoformat(sep=" ", timespec="minutes") if item["out_at"] else None,
            } for item in all_sessions
        ],
    }


def refresh_daily_record(db: Session, employee: models.Employee, work_date: date):
    summary = employee_day_summary(db, employee, work_date)
    record = db.query(models.DailyAttendance).filter(
        models.DailyAttendance.employee_id == employee.id,
        models.DailyAttendance.work_date == work_date,
    ).first()
    if record is None:
        record = models.DailyAttendance(employee_id=employee.id, work_date=work_date)
        db.add(record)
    record.total_minutes = summary["total_minutes"]
    record.required_minutes = summary["required_minutes"]
    record.extra_minutes = summary["extra_minutes"]
    record.ot_hours = summary["ot_hours"]
    record.calculation_status = summary["status"]
    db.commit()
    return summary
