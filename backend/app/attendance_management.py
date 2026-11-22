"""Reusable, calculation-safe query helpers for the Phase 19 attendance workspace.

All work-time values are derived from employee_day_summary. This module only
loads, filters, groups and exports those results; it does not implement a
second attendance calculator.
"""
from __future__ import annotations

import csv
from collections import defaultdict
from datetime import date, datetime, time, timedelta
from io import BytesIO, StringIO

from openpyxl import Workbook
from sqlalchemy import or_
from sqlalchemy.orm import Session

from . import models
from .attendance_service import employee_day_summary, now_ist_naive


def build_attendance_rows(
    db: Session,
    start_date: date,
    end_date: date,
    *,
    department_id: int | None = None,
    employee_id: int | None = None,
    search: str | None = None,
    status: str | None = None,
) -> list[dict]:
    """Return one existing-service summary per active employee and work date."""
    if end_date < start_date:
        raise ValueError("End date must be on or after start date")
    if (end_date - start_date).days > 365:
        raise ValueError("Date range cannot exceed 366 calendar days")

    employee_query = db.query(models.Employee).filter(models.Employee.is_active.is_(True))
    if department_id is not None:
        employee_query = employee_query.filter(models.Employee.department_id == department_id)
    if employee_id is not None:
        employee_query = employee_query.filter(models.Employee.id == employee_id)
    if search and search.strip():
        pattern = f"%{search.strip()}%"
        employee_query = employee_query.filter(
            or_(
                models.Employee.employee_code.ilike(pattern),
                models.Employee.full_name.ilike(pattern),
            )
        )
    employees = employee_query.order_by(models.Employee.employee_code).all()
    if not employees:
        return []

    settings = db.query(models.AttendanceSettings).first()
    day_start = settings.attendance_day_start if settings else time(0, 0)
    event_start = datetime.combine(start_date - timedelta(days=1), day_start)
    event_end = datetime.combine(end_date + timedelta(days=2), day_start)
    employee_ids = [employee.id for employee in employees]

    event_rows = (
        db.query(models.PunchEvent)
        .filter(
            models.PunchEvent.employee_id.in_(employee_ids),
            models.PunchEvent.is_voided.is_(False),
            models.PunchEvent.occurred_at >= event_start,
            models.PunchEvent.occurred_at <= event_end,
        )
        .order_by(models.PunchEvent.occurred_at.asc(), models.PunchEvent.id.asc())
        .all()
    )
    events_by_employee: dict[int, list] = defaultdict(list)
    for event in event_rows:
        events_by_employee[event.employee_id].append(event)

    calendar_rows = (
        db.query(models.AttendanceCalendarDay)
        .filter(
            models.AttendanceCalendarDay.calendar_date >= start_date,
            models.AttendanceCalendarDay.calendar_date <= end_date,
        )
        .all()
    )
    calendar_by_date = {entry.calendar_date: entry for entry in calendar_rows}
    today = now_ist_naive().date()
    result: list[dict] = []

    current = start_date
    while current <= end_date:
        entry = calendar_by_date.get(current)
        day_info = (
            {
                "calendar_day_type": entry.day_type,
                "calendar_title": entry.title,
                "is_scheduled_workday": False,
            }
            if entry
            else {
                "calendar_day_type": "working_day",
                "calendar_title": None,
                "is_scheduled_workday": True,
            }
        )
        for employee in employees:
            employee_created_date = employee.created_at.date() if employee.created_at else start_date
            if current < employee_created_date:
                continue
            row = employee_day_summary(
                db,
                employee,
                current,
                settings_override=settings,
                events_override=events_by_employee.get(employee.id, []),
                day_info_override=day_info,
            )
            has_punch = bool(row.get("has_punch"))
            is_future = current > today
            if is_future and not has_punch and row["is_scheduled_workday"]:
                row["status"] = "upcoming"
            row["department_id"] = employee.department_id
            row["department"] = employee.department.name if employee.department else "Unassigned"
            row["is_absent"] = (
                current <= today and row["is_scheduled_workday"] and not has_punch
            )
            row["is_calendar_off"] = not row["is_scheduled_workday"]
            row["is_upcoming"] = is_future and not has_punch
            row["is_completed_attendance_date"] = current <= today
            if status and status != "all" and row["status"] != status:
                continue
            result.append(row)
        current += timedelta(days=1)
    return result


def query_punch_events(
    db: Session,
    *,
    work_date: date | None = None,
    start_date: date | None = None,
    end_date: date | None = None,
    employee_id: int | None = None,
    department_id: int | None = None,
    search: str | None = None,
    event_type: str | None = None,
    source: str | None = None,
    time_from: time | None = None,
    time_to: time | None = None,
    record_status: str = "all",
    sort: str = "desc",
    limit: int = 1000,
) -> list[dict]:
    """Query punch history without deleting or mutating any event."""
    from .attendance_service import attendance_work_date

    if start_date is None and end_date is None:
        selected = work_date or attendance_work_date(db, now_ist_naive())
        start_date = selected
        end_date = selected
    elif start_date is None:
        start_date = end_date
    elif end_date is None:
        end_date = start_date
    if end_date < start_date:
        raise ValueError("End date must be on or after start date")
    if (end_date - start_date).days > 365:
        raise ValueError("Date range cannot exceed 366 calendar days")
    if record_status not in {"all", "valid", "voided"}:
        raise ValueError("Record status must be all, valid or voided")
    if event_type and event_type not in {"IN", "OUT"}:
        raise ValueError("Event type must be IN or OUT")
    if sort not in {"asc", "desc"}:
        raise ValueError("Sort must be asc or desc")
    if time_from and time_to and time_to < time_from:
        raise ValueError("Time To must be on or after Time From")

    settings = db.query(models.AttendanceSettings).first()
    boundary = settings.attendance_day_start if settings else time(0, 0)
    start_at = datetime.combine(start_date, boundary)
    end_at = datetime.combine(end_date + timedelta(days=1), boundary)
    query = (
        db.query(models.PunchEvent, models.Employee)
        .join(models.Employee, models.PunchEvent.employee_id == models.Employee.id)
        .filter(
            models.PunchEvent.occurred_at >= start_at,
            models.PunchEvent.occurred_at < end_at,
        )
    )
    if employee_id is not None:
        query = query.filter(models.PunchEvent.employee_id == employee_id)
    if department_id is not None:
        query = query.filter(models.Employee.department_id == department_id)
    if search and search.strip():
        pattern = f"%{search.strip()}%"
        query = query.filter(
            or_(
                models.Employee.employee_code.ilike(pattern),
                models.Employee.full_name.ilike(pattern),
            )
        )
    if event_type:
        query = query.filter(models.PunchEvent.event_type == event_type)
    if source and source != "all":
        query = query.filter(models.PunchEvent.source == source)
    if record_status == "valid":
        query = query.filter(models.PunchEvent.is_voided.is_(False))
    elif record_status == "voided":
        query = query.filter(models.PunchEvent.is_voided.is_(True))

    ordering = (
        models.PunchEvent.occurred_at.asc()
        if sort == "asc"
        else models.PunchEvent.occurred_at.desc()
    )
    records = query.order_by(ordering, models.PunchEvent.id.desc()).limit(
        min(max(int(limit), 1), 5000)
    ).all()
    if time_from or time_to:
        records = [
            pair for pair in records
            if (time_from is None or pair[0].occurred_at.time() >= time_from)
            and (time_to is None or pair[0].occurred_at.time() <= time_to)
        ]
    return [
        {
            "id": event.id,
            "employee_id": employee.id,
            "employee_code": employee.employee_code,
            "full_name": employee.full_name,
            "department_id": employee.department_id,
            "department": employee.department.name if employee.department else "Unassigned",
            "event_type": event.event_type,
            "occurred_at": event.occurred_at.isoformat(sep=" ", timespec="seconds"),
            "confidence": event.confidence,
            "source": event.source,
            "is_voided": event.is_voided,
            "record_status": "voided" if event.is_voided else "valid",
        }
        for event, employee in records
    ]


def build_attendance_analytics(
    db: Session,
    start_date: date,
    end_date: date,
    department_id: int | None = None,
) -> dict:
    """Aggregate the same per-day summary rows used by the attendance table."""
    rows = build_attendance_rows(
        db, start_date, min(end_date, now_ist_naive().date()),
        department_id=department_id,
    ) if start_date <= now_ist_naive().date() else []
    active_ids = {
        row["employee_id"] for row in rows
    }
    scheduled_rows = [
        row for row in rows
        if row["is_scheduled_workday"] and row["is_completed_attendance_date"]
    ]
    present_rows = [row for row in scheduled_rows if row["has_punch"]]
    absent_rows = [row for row in scheduled_rows if row["is_absent"]]
    short_rows = [row for row in scheduled_rows if row["status"] == "short_hours"]
    total_scheduled = len(scheduled_rows)
    attendance_percentage = (
        round((len(present_rows) / total_scheduled) * 100, 1)
        if total_scheduled else 0.0
    )

    daily_map: dict[str, dict] = {}
    department_map: dict[str, dict] = {}
    employee_map: dict[int, dict] = {}
    for row in rows:
        day = row["work_date"]
        daily = daily_map.setdefault(day, {
            "work_date": day, "scheduled": 0, "present": 0, "absent": 0,
            "short_hours": 0, "overtime_hours": 0.0,
        })
        dept_key = str(row["department_id"]) if row["department_id"] is not None else "unassigned"
        department = department_map.setdefault(dept_key, {
            "department_id": row["department_id"], "department": row["department"],
            "scheduled": 0, "present": 0, "absent": 0, "short_hours": 0,
            "overtime_hours": 0.0,
        })
        employee = employee_map.setdefault(row["employee_id"], {
            "employee_id": row["employee_id"], "employee_code": row["employee_code"],
            "full_name": row["full_name"], "department": row["department"],
            "scheduled_days": 0, "present_days": 0, "absent_days": 0,
            "short_hours_days": 0, "worked_minutes": 0, "overtime_hours": 0.0,
        })
        if row["is_scheduled_workday"] and row["is_completed_attendance_date"]:
            daily["scheduled"] += 1
            department["scheduled"] += 1
            employee["scheduled_days"] += 1
            if row["has_punch"]:
                daily["present"] += 1
                department["present"] += 1
                employee["present_days"] += 1
            if row["is_absent"]:
                daily["absent"] += 1
                department["absent"] += 1
                employee["absent_days"] += 1
            if row["status"] == "short_hours":
                daily["short_hours"] += 1
                department["short_hours"] += 1
                employee["short_hours_days"] += 1
        daily["overtime_hours"] += float(row["ot_hours"])
        department["overtime_hours"] += float(row["ot_hours"])
        employee["overtime_hours"] += float(row["ot_hours"])
        employee["worked_minutes"] += int(row["total_minutes"])

    daily = sorted(daily_map.values(), key=lambda item: item["work_date"])
    departments = sorted(department_map.values(), key=lambda item: item["department"].casefold())
    employees = sorted(employee_map.values(), key=lambda item: item["employee_code"])
    for item in daily + departments:
        item["overtime_hours"] = round(item["overtime_hours"], 2)
        item["attendance_percentage"] = (
            round(item["present"] / item["scheduled"] * 100, 1)
            if item["scheduled"] else 0.0
        )
    for item in employees:
        item["overtime_hours"] = round(item["overtime_hours"], 2)
        item["attendance_percentage"] = (
            round(item["present_days"] / item["scheduled_days"] * 100, 1)
            if item["scheduled_days"] else 0.0
        )

    return {
        "start_date": start_date.isoformat(),
        "end_date": min(end_date, now_ist_naive().date()).isoformat()
        if start_date <= now_ist_naive().date() else start_date.isoformat(),
        "summary": {
            "active_employees": len(active_ids),
            "scheduled_employee_days": total_scheduled,
            "present_employee_days": len(present_rows),
            "absent_employee_days": len(absent_rows),
            "short_hours_employee_days": len(short_rows),
            "attendance_percentage": attendance_percentage,
            "total_overtime_hours": round(sum(float(row["ot_hours"]) for row in rows), 2),
        },
        "daily": daily,
        "departments": departments,
        "employees": employees,
    }


def export_rows(rows: list[dict], format: str, headers: list[str], values: list[list], filename: str, sheet_name: str) -> tuple[BytesIO | StringIO, str, str]:
    """Create an in-memory UTF-8 CSV or formatted XLSX workbook."""
    if format not in {"csv", "xlsx"}:
        raise ValueError("Export format must be csv or xlsx")
    if format == "csv":
        output = StringIO()
        writer = csv.writer(output)
        writer.writerow(headers)
        writer.writerows(values)
        payload = BytesIO(("\ufeff" + output.getvalue()).encode("utf-8"))
        return payload, "text/csv; charset=utf-8", f"{filename}.csv"

    workbook = Workbook()
    worksheet = workbook.active
    worksheet.title = sheet_name[:31]
    worksheet.append(headers)
    for row in values:
        worksheet.append(row)
    worksheet.freeze_panes = "A2"
    worksheet.auto_filter.ref = worksheet.dimensions
    for column_cells in worksheet.columns:
        letter = column_cells[0].column_letter
        max_length = max((len(str(cell.value or "")) for cell in column_cells), default=10)
        worksheet.column_dimensions[letter].width = min(max(max_length + 2, 12), 32)
    output = BytesIO()
    workbook.save(output)
    output.seek(0)
    return output, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", f"{filename}.xlsx"
