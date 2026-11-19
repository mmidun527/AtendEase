from calendar import monthrange
from datetime import date, datetime
from zoneinfo import ZoneInfo
from sqlalchemy.orm import Session
from . import models
from .attendance_service import employee_day_summary


def build_monthly_report(db: Session, year: int, month: int):
    last_day = monthrange(year, month)[1]
    today = datetime.now(ZoneInfo("Asia/Kolkata")).date()
    employees = db.query(models.Employee).order_by(models.Employee.employee_code).all()
    summaries, daily_rows = [], []
    for employee in employees:
        day_rows = []
        for day in range(1, last_day + 1):
            row = employee_day_summary(db, employee, date(year, month, day))
            row["department"] = employee.department.name if employee.department else ""
            row["has_punch"] = bool(row["sessions"]) or row["open_session"]
            row["is_absent"] = row["work_date"] <= today.isoformat() and row["is_scheduled_workday"] and not row["has_punch"]
            row["is_calendar_off"] = not row["is_scheduled_workday"]
            day_rows.append(row)
            daily_rows.append(row)
        summaries.append({
            "employee_id": employee.id,
            "employee_code": employee.employee_code,
            "full_name": employee.full_name,
            "department": employee.department.name if employee.department else "",
            "is_active": employee.is_active,
            "days_present": sum(1 for x in day_rows if x["has_punch"]),
            "days_present_excluding_short": sum(1 for x in day_rows if x["has_punch"] and x["status"] != "short_hours"),
            "short_hours_days": sum(1 for x in day_rows if x["status"] == "short_hours"),
            "scheduled_workdays": sum(1 for x in day_rows if x["is_scheduled_workday"] and x["work_date"] <= today.isoformat()),
            "absent_days": sum(1 for x in day_rows if x["is_absent"]),
            "calendar_off_days": sum(1 for x in day_rows if x["is_calendar_off"]),
            "worked_on_off_days": sum(1 for x in day_rows if x["is_calendar_off"] and x["has_punch"]),
            "days_with_extra_time": sum(1 for x in day_rows if x["has_extra_time"]),
            "incomplete_days": sum(1 for x in day_rows if x["open_session"]),
            "total_worked_minutes": sum(x["total_minutes"] for x in day_rows),
            "total_worked_hours": round(sum(x["total_minutes"] for x in day_rows) / 60, 2),
            "total_extra_minutes": sum(max(0, x["extra_minutes"]) for x in day_rows),
            "total_ot_hours": round(sum(x["ot_hours"] for x in day_rows), 2),
        })
    return {
        "year": year, "month": month,
        "month_name": date(year, month, 1).strftime("%B"),
        "employee_count": len(employees),
        "summary": summaries, "daily": daily_rows,
    }
