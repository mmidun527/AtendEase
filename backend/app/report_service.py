from calendar import monthrange
from datetime import date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy.orm import Session, joinedload

from . import models
from .attendance_service import employee_day_summary


IST = ZoneInfo("Asia/Kolkata")


def _month_bounds(year: int, month: int) -> tuple[date, date]:
    if year < 2000 or year > 2100:
        raise ValueError("Year must be between 2000 and 2100")
    if month < 1 or month > 12:
        raise ValueError("Month must be between 1 and 12")
    return date(year, month, 1), date(year, month, monthrange(year, month)[1])


def build_monthly_report(
    db: Session,
    year: int,
    month: int,
    *,
    as_of_date: date | None = None,
) -> dict:
    """Build one month's employee/day rows using the canonical attendance service.

    Employees, punch events, calendar entries and settings are prefetched once.
    employee_day_summary remains the source of truth for each employee/day
    calculation; the overrides only avoid repeating identical database reads.
    """
    month_start, month_end = _month_bounds(year, month)
    today = as_of_date or datetime.now(IST).date()

    employees = (
        db.query(models.Employee)
        .filter(
            models.Employee.is_active.is_(True),
            models.Employee.created_at <= datetime.combine(month_end, time.max),
        )
        .options(joinedload(models.Employee.department))
        .order_by(models.Employee.employee_code)
        .all()
    )
    settings = db.query(models.AttendanceSettings).first()
    day_start = settings.attendance_day_start if settings else time(0, 0)

    employee_ids = [employee.id for employee in employees]
    assignment_rows = (
        db.query(models.EmployeeDepartmentAssignment)
        .filter(
            models.EmployeeDepartmentAssignment.employee_id.in_(employee_ids or [-1]),
            models.EmployeeDepartmentAssignment.effective_from <= month_end,
            (models.EmployeeDepartmentAssignment.effective_to.is_(None))
            | (models.EmployeeDepartmentAssignment.effective_to > month_start),
        )
        .order_by(
            models.EmployeeDepartmentAssignment.employee_id,
            models.EmployeeDepartmentAssignment.effective_from,
            models.EmployeeDepartmentAssignment.id,
        )
        .all()
    )
    assignments_by_employee: dict[int, list] = {}
    for assignment in assignment_rows:
        assignments_by_employee.setdefault(assignment.employee_id, []).append(assignment)
    referenced_department_ids = {
        assignment.department_id
        for assignment in assignment_rows
        if assignment.department_id is not None
    } | {
        employee.department_id
        for employee in employees
        if employee.department_id is not None
    }
    departments_by_id = {
        department.id: department.name
        for department in db.query(models.Department).filter(
            models.Department.id.in_(referenced_department_ids or {-1})
        ).all()
    }

    def department_for_work_date(employee, work_date):
        rows = assignments_by_employee.get(employee.id, [])
        matching = [
            assignment for assignment in rows
            if assignment.effective_from <= work_date
            and (assignment.effective_to is None or work_date < assignment.effective_to)
        ]
        if matching:
            selected = matching[-1]
            return selected.department_id, departments_by_id.get(selected.department_id, "")
        # Preserve Phase 21 behaviour for dates before the baseline start,
        # and for legacy fixtures that have not been migrated yet.
        return employee.department_id, departments_by_id.get(employee.department_id, "")

    events_by_employee: dict[int, list] = {employee_id: [] for employee_id in employee_ids}
    if employee_ids:
        event_start = datetime.combine(month_start - timedelta(days=1), day_start)
        event_end = datetime.combine(month_end + timedelta(days=2), day_start)
        events = (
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
        for event in events:
            events_by_employee.setdefault(event.employee_id, []).append(event)

    calendar_entries = (
        db.query(models.AttendanceCalendarDay)
        .filter(
            models.AttendanceCalendarDay.calendar_date >= month_start,
            models.AttendanceCalendarDay.calendar_date <= month_end,
        )
        .all()
    )
    calendar_by_date = {entry.calendar_date: entry for entry in calendar_entries}

    def day_info(work_date: date) -> dict:
        entry = calendar_by_date.get(work_date)
        if entry is None:
            return {
                "calendar_day_type": "working_day",
                "calendar_title": None,
                "is_scheduled_workday": True,
            }
        return {
            "calendar_day_type": entry.day_type,
            "calendar_title": entry.title,
            "is_scheduled_workday": False,
        }

    summaries: list[dict] = []
    daily_rows: list[dict] = []
    today_iso = today.isoformat()

    for employee in employees:
        employee_days = []
        employee_department = employee.department.name if employee.department else ""
        employee_created_date = employee.created_at.date() if employee.created_at else month_start
        for day_number in range(1, month_end.day + 1):
            work_date = date(year, month, day_number)
            if work_date < employee_created_date:
                continue
            row = employee_day_summary(
                db,
                employee,
                work_date,
                settings_override=settings,
                events_override=events_by_employee.get(employee.id, []),
                day_info_override=day_info(work_date),
            )
            department_id, department_name = department_for_work_date(employee, work_date)
            row["department_id"] = department_id
            row["department"] = department_name or ""
            row["is_active"] = employee.is_active
            row["has_punch"] = bool(row.get("has_punch"))
            row["is_absent"] = (
                work_date.isoformat() <= today_iso
                and row["is_scheduled_workday"]
                and not row["has_punch"]
            )
            row["is_upcoming"] = (
                work_date.isoformat() > today_iso
                and row["is_scheduled_workday"]
                and not row["has_punch"]
            )
            if row["is_upcoming"]:
                row["status"] = "upcoming"
            row["is_calendar_off"] = not row["is_scheduled_workday"]
            employee_days.append(row)
            daily_rows.append(row)

        present_scheduled_days = sum(
            1
            for row in employee_days
            if row["has_punch"]
            and row["is_scheduled_workday"]
            and row["work_date"] <= today_iso
        )
        scheduled_workdays = sum(
            1
            for row in employee_days
            if row["is_scheduled_workday"] and row["work_date"] <= today_iso
        )
        absent_days = sum(1 for row in employee_days if row["is_absent"])
        total_worked_minutes = sum(row["total_minutes"] for row in employee_days)
        total_ot_minutes = sum(round(row["ot_hours"] * 60) for row in employee_days)
        employee_departments = {
            (row.get("department_id"), row.get("department") or "")
            for row in employee_days
        }
        if len(employee_departments) > 1:
            summary_department_id = None
            summary_department_name = "Multiple departments"
        elif employee_departments:
            summary_department_id, summary_department_name = next(iter(employee_departments))
        else:
            summary_department_id, summary_department_name = employee.department_id, employee_department
        summaries.append(
            {
                "employee_id": employee.id,
                "employee_code": employee.employee_code,
                "full_name": employee.full_name,
                "department_id": summary_department_id,
                "department": summary_department_name,
                "is_active": employee.is_active,
                "days_present": sum(1 for row in employee_days if row["has_punch"]),
                "present_scheduled_days": present_scheduled_days,
                "days_present_excluding_short": sum(
                    1
                    for row in employee_days
                    if row["has_punch"] and row["status"] != "short_hours"
                ),
                "short_hours_days": sum(
                    1 for row in employee_days if row["status"] == "short_hours"
                ),
                "scheduled_workdays": scheduled_workdays,
                "absent_days": absent_days,
                "calendar_off_days": sum(
                    1 for row in employee_days if row["is_calendar_off"]
                ),
                "worked_on_off_days": sum(
                    1
                    for row in employee_days
                    if row["is_calendar_off"] and row["has_punch"]
                ),
                "days_with_extra_time": sum(
                    1 for row in employee_days if row["has_extra_time"]
                ),
                "incomplete_days": sum(
                    1 for row in employee_days if row["open_session"]
                ),
                "days_with_records": sum(
                    1 for row in employee_days if row["has_punch"]
                ),
                "total_worked_minutes": total_worked_minutes,
                "total_worked_hours": round(total_worked_minutes / 60, 2),
                "total_extra_minutes": sum(
                    max(0, row["extra_minutes"]) for row in employee_days
                ),
                "total_short_minutes": sum(
                    max(0, -row["extra_minutes"]) for row in employee_days
                ),
                "total_ot_minutes": total_ot_minutes,
                "total_ot_hours": round(total_ot_minutes / 60, 2),
                "attendance_percentage": round(
                    present_scheduled_days / scheduled_workdays * 100, 1
                )
                if scheduled_workdays
                else 0.0,
            }
        )

    return {
        "year": year,
        "month": month,
        "month_name": month_start.strftime("%B"),
        "employee_count": len(employees),
        "summary": summaries,
        "daily": daily_rows,
    }


def aggregate_monthly_analytics(
    summary: list[dict],
    daily: list[dict],
    year: int,
    month: int,
    as_of_date: date,
) -> dict:
    """Create company, department, trend and distribution aggregates from canonical rows."""
    active_employees = [row for row in summary if row.get("is_active", True)]
    active_ids = {row["employee_id"] for row in active_employees}

    scheduled = sum(row["scheduled_workdays"] for row in active_employees)
    present = sum(row.get("present_scheduled_days", row["days_present"]) for row in active_employees)
    absent = sum(row["absent_days"] for row in active_employees)
    overtime_minutes = sum(
        row.get("total_ot_minutes", round(row["total_ot_hours"] * 60))
        for row in active_employees
    )
    worked_minutes = sum(row["total_worked_minutes"] for row in active_employees)
    short_occurrences = sum(row["short_hours_days"] for row in active_employees)
    company_summary = {
        "active_employee_count": len(active_employees),
        "employees_attended": sum(
            1 for row in active_employees if row.get("present_scheduled_days", row["days_present"]) > 0
        ),
        "present_days": present,
        "absent_days": absent,
        "scheduled_workdays": scheduled,
        "attendance_percentage": round(present / scheduled * 100, 1) if scheduled else 0.0,
        "total_overtime_minutes": overtime_minutes,
        "total_overtime_hours": round(overtime_minutes / 60, 2),
        "total_worked_minutes": worked_minutes,
        "short_hours_occurrences": short_occurrences,
        "total_short_minutes": sum(row.get("total_short_minutes", 0) for row in active_employees),
    }

    department_rows = []
    reporting_daily = [
        row for row in daily
        if row.get("work_date", "") <= as_of_date.isoformat()
    ]
    if reporting_daily and any("department_id" in row for row in reporting_daily):
        departments: dict[tuple[int | None, str], list[dict]] = {}
        for day_row in reporting_daily:
            if day_row.get("employee_id") not in active_ids:
                continue
            key = (
                day_row.get("department_id"),
                day_row.get("department") or "Unassigned",
            )
            departments.setdefault(key, []).append(day_row)

        for (department_id, department_name), rows in sorted(
            departments.items(),
            key=lambda item: (item[0][1].casefold(), item[0][0] or 0),
        ):
            employees_in_department = {row["employee_id"] for row in rows}
            scheduled_rows = [
                row for row in rows
                if row["is_scheduled_workday"]
                and row["work_date"] <= as_of_date.isoformat()
            ]
            present_rows = [row for row in scheduled_rows if row["has_punch"]]
            absent_rows = [row for row in scheduled_rows if row.get("is_absent")]
            employee_worked: dict[int, int] = {}
            employees_with_records = set()
            for row in rows:
                if row["work_date"] <= as_of_date.isoformat():
                    employee_worked[row["employee_id"]] = (
                        employee_worked.get(row["employee_id"], 0)
                        + int(row.get("total_minutes", 0) or 0)
                    )
                    if row.get("has_punch"):
                        employees_with_records.add(row["employee_id"])
            department_ot_minutes = sum(
                round(row.get("ot_hours", 0) * 60)
                for row in rows if row["work_date"] <= as_of_date.isoformat()
            )
            department_rows.append({
                "department_id": department_id,
                "department": department_name,
                "total_employees": len(employees_in_department),
                "employees_attended": len({
                    row["employee_id"] for row in present_rows
                }),
                "present_days": len(present_rows),
                "absent_days": len(absent_rows),
                "scheduled_workdays": len(scheduled_rows),
                "attendance_percentage": round(
                    len(present_rows) / len(scheduled_rows) * 100, 1
                ) if scheduled_rows else 0.0,
                "total_overtime_minutes": department_ot_minutes,
                "total_overtime_hours": round(department_ot_minutes / 60, 2),
                "short_hours_occurrences": sum(
                    1 for row in rows
                    if row["work_date"] <= as_of_date.isoformat()
                    and row.get("status") == "short_hours"
                ),
                "average_worked_minutes": round(
                    sum(employee_worked.get(employee_id, 0) for employee_id in employees_with_records)
                    / len(employees_with_records)
                ) if employees_with_records else 0,
            })
    else:
        # Compatibility for direct callers supplying Phase 21 summary-only fixtures.
        departments: dict[tuple[int | None, str], list[dict]] = {}
        for employee in active_employees:
            key = (employee.get("department_id"), employee.get("department") or "Unassigned")
            departments.setdefault(key, []).append(employee)
        for (department_id, department_name), employees in sorted(
            departments.items(), key=lambda item: (item[0][1].casefold(), item[0][0] or 0)
        ):
            department_scheduled = sum(row["scheduled_workdays"] for row in employees)
            department_present = sum(
                row.get("present_scheduled_days", row["days_present"]) for row in employees
            )
            department_absent = sum(row["absent_days"] for row in employees)
            department_ot_minutes = sum(
                row.get("total_ot_minutes", round(row["total_ot_hours"] * 60))
                for row in employees
            )
            employees_with_records = [
                row for row in employees if row.get("days_with_records", row["days_present"]) > 0
            ]
            department_rows.append({
                "department_id": department_id,
                "department": department_name,
                "total_employees": len(employees),
                "employees_attended": sum(
                    1 for row in employees
                    if row.get("present_scheduled_days", row["days_present"]) > 0
                ),
                "present_days": department_present,
                "absent_days": department_absent,
                "scheduled_workdays": department_scheduled,
                "attendance_percentage": round(
                    department_present / department_scheduled * 100, 1
                ) if department_scheduled else 0.0,
                "total_overtime_minutes": department_ot_minutes,
                "total_overtime_hours": round(department_ot_minutes / 60, 2),
                "short_hours_occurrences": sum(row["short_hours_days"] for row in employees),
                "average_worked_minutes": round(
                    sum(row["total_worked_minutes"] for row in employees_with_records)
                    / len(employees_with_records)
                ) if employees_with_records else 0,
            })

    daily_by_date: dict[str, list[dict]] = {}
    for row in daily:
        if row["employee_id"] in active_ids and row["work_date"] <= as_of_date.isoformat():
            daily_by_date.setdefault(row["work_date"], []).append(row)

    daily_trend = []
    for day_number in range(1, monthrange(year, month)[1] + 1):
        work_date = date(year, month, day_number)
        if work_date > as_of_date:
            break
        rows = daily_by_date.get(work_date.isoformat(), [])
        day_scheduled = sum(1 for row in rows if row["is_scheduled_workday"])
        day_present = sum(
            1
            for row in rows
            if row["is_scheduled_workday"] and row["has_punch"]
        )
        day_absent = sum(1 for row in rows if row.get("is_absent"))
        day_ot_minutes = sum(round(row["ot_hours"] * 60) for row in rows)
        daily_trend.append(
            {
                "work_date": work_date.isoformat(),
                "scheduled": day_scheduled,
                "present": day_present,
                "absent": day_absent,
                "overtime_minutes": day_ot_minutes,
                "overtime_hours": round(day_ot_minutes / 60, 2),
                "attendance_percentage": round(day_present / day_scheduled * 100, 1)
                if day_scheduled
                else 0.0,
            }
        )

    distribution = [
        {"label": "90–100%", "count": 0},
        {"label": "75–89%", "count": 0},
        {"label": "50–74%", "count": 0},
        {"label": "Below 50%", "count": 0},
        {"label": "No scheduled days", "count": 0},
    ]
    for employee in active_employees:
        if employee["scheduled_workdays"] == 0:
            index = 4
        elif employee["attendance_percentage"] >= 90:
            index = 0
        elif employee["attendance_percentage"] >= 75:
            index = 1
        elif employee["attendance_percentage"] >= 50:
            index = 2
        else:
            index = 3
        distribution[index]["count"] += 1

    return {
        "company_summary": company_summary,
        "departments": department_rows,
        "daily_trend": daily_trend,
        "attendance_distribution": distribution,
    }


def _filter_monthly_report(
    db: Session,
    report: dict,
    department_id: int | None,
    employee_id: int | None,
) -> dict:
    selected_summary = report["summary"]
    selected_daily = report["daily"]

    if department_id is not None:
        if department_id < 0:
            raise ValueError("Department ID must be zero (Unassigned) or a positive ID")
        if department_id > 0:
            department = db.query(models.Department).filter(
                models.Department.id == department_id
            ).first()
            if department is None:
                raise LookupError("Department not found")
        target_id = None if department_id == 0 else department_id
        if selected_daily and any("department_id" in row for row in selected_daily):
            selected_daily = [
                row for row in selected_daily
                if row.get("department_id") == target_id
            ]
            selected_ids = {row["employee_id"] for row in selected_daily}
            selected_summary = [
                row for row in selected_summary if row["employee_id"] in selected_ids
            ]
        elif department_id == 0:
            selected_summary = [
                row for row in selected_summary if row.get("department_id") is None
            ]
        else:
            selected_summary = [
                row for row in selected_summary if row.get("department_id") == department_id
            ]
            selected_ids = {row["employee_id"] for row in selected_summary}
            selected_daily = [
                row for row in selected_daily if row["employee_id"] in selected_ids
            ]

    if employee_id is not None:
        if employee_id <= 0:
            raise ValueError("Employee ID must be a positive integer")
        employee = db.query(models.Employee).filter(
            models.Employee.id == employee_id
        ).first()
        if employee is None:
            raise LookupError("Employee not found")
        selected_summary = [
            row for row in selected_summary if row["employee_id"] == employee_id
        ]
        if not selected_summary:
            if department_id is not None:
                raise ValueError("The selected employee does not belong to the selected department")
        selected_daily = [
            row for row in selected_daily if row["employee_id"] == employee_id
        ]

    selected_ids = {row["employee_id"] for row in selected_summary}
    return {
        **report,
        "employee_count": len(selected_summary),
        "summary": selected_summary,
        "daily": [
            row for row in selected_daily if row["employee_id"] in selected_ids
        ],
    }


def build_advanced_monthly_report(
    db: Session,
    year: int,
    month: int,
    *,
    department_id: int | None = None,
    employee_id: int | None = None,
) -> dict:
    """Build enhanced reporting while retaining the established monthly API fields."""
    month_start, month_end = _month_bounds(year, month)
    today = datetime.now(IST).date()
    as_of_date = min(month_end, today) if month_start <= today else today

    current = _filter_monthly_report(
        db,
        build_monthly_report(db, year, month, as_of_date=as_of_date),
        department_id,
        employee_id,
    )
    analytics = aggregate_monthly_analytics(
        current["summary"], current["daily"], year, month, as_of_date
    )

    previous_year, previous_month = (
        (year - 1, 12) if month == 1 else (year, month - 1)
    )
    previous_start, previous_end = _month_bounds(previous_year, previous_month)
    if month_start.year == today.year and month_start.month == today.month:
        previous_as_of = date(
            previous_year,
            previous_month,
            min(today.day, previous_end.day),
        )
    else:
        previous_as_of = previous_end

    previous = _filter_monthly_report(
        db,
        build_monthly_report(
            db, previous_year, previous_month, as_of_date=previous_as_of
        ),
        department_id,
        employee_id,
    )
    previous_analytics = aggregate_monthly_analytics(
        previous["summary"],
        previous["daily"],
        previous_year,
        previous_month,
        previous_as_of,
    )

    company_id = db.info.get("company_id")
    company = (
        db.query(models.Company).filter(models.Company.id == company_id).first()
        if company_id is not None
        else None
    )

    return {
        **current,
        **analytics,
        "company_name": company.name if company else "",
        "previous_month": {
            "year": previous_year,
            "month": previous_month,
            "month_name": previous_start.strftime("%B"),
            "as_of_date": previous_as_of.isoformat(),
            "company_summary": previous_analytics["company_summary"],
            "departments": previous_analytics["departments"],
        },
        "as_of_date": as_of_date.isoformat(),
        "filters": {
            "department_id": department_id,
            "employee_id": employee_id,
        },
    }
