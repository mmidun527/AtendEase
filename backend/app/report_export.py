from io import BytesIO
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Border, Side, Alignment
from openpyxl.utils import get_column_letter


DURATION_FORMAT = "[h]:mm"
NAVY = "19324D"
PALE = "EAF1F8"
GREEN = "E8F5EC"
AMBER = "FFF3D9"
RED = "FCE4D6"


def _duration_cell_value(minutes: int) -> float:
    """Excel duration serial (fraction of a day), preserving totals over 24h."""
    return int(minutes or 0) / 1440


def _signed_duration(minutes: int) -> str:
    """A signed HH:MM text value; text avoids Excel's negative-date limitation."""
    value = int(minutes or 0)
    sign = "−" if value < 0 else "+" if value > 0 else ""
    absolute = abs(value)
    return f"{sign}{absolute // 60:02d}:{absolute % 60:02d}"


def _time(value: str | None) -> str:
    return value[11:16] if value else ""


def _style_sheet(ws, header_row: int, *, title: str, subtitle: str):
    ws.sheet_view.showGridLines = False
    ws.freeze_panes = f"A{header_row + 1}"
    ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=max(1, ws.max_column))
    ws.cell(1, 1, title)
    ws.cell(1, 1).font = Font(bold=True, size=15, color=NAVY)
    ws.cell(1, 1).fill = PatternFill("solid", fgColor=PALE)
    ws.cell(2, 1, subtitle)
    ws.cell(2, 1).font = Font(italic=True, color="62758A")
    header_fill = PatternFill("solid", fgColor=NAVY)
    thin = Side(style="thin", color="D9E2EC")
    for cell in ws[header_row]:
        cell.font = Font(bold=True, color="FFFFFF")
        cell.fill = header_fill
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    for row in ws.iter_rows(min_row=header_row, max_row=ws.max_row):
        for cell in row:
            cell.border = Border(bottom=thin)
            if cell.row > header_row:
                cell.alignment = Alignment(vertical="top")
    if ws.max_row > header_row:
        ws.auto_filter.ref = f"A{header_row}:{get_column_letter(ws.max_column)}{ws.max_row}"
    for col in range(1, ws.max_column + 1):
        values = [str(ws.cell(r, col).value or "") for r in range(1, ws.max_row + 1)]
        ws.column_dimensions[get_column_letter(col)].width = min(
            38, max(12, max(map(len, values), default=10) + 2)
        )
    ws.row_dimensions[header_row].height = 30


def _add_table_sheet(wb, name: str, title: str, subtitle: str, headers: list[str], rows: list[list]):
    ws = wb.create_sheet(name)
    ws.append([title])
    ws.append([subtitle])
    ws.append([])
    ws.append(headers)
    for row in rows:
        ws.append(row)
    _style_sheet(ws, 4, title=title, subtitle=subtitle)
    return ws


def create_monthly_workbook(report: dict, punch_events: list[dict]) -> BytesIO:
    """Create one consistent company/department/employee workbook.

    The source data is the exact report payload rendered by the dashboard.
    Existing punch-event detail remains available in its own worksheet.
    """
    company_name = report.get("company_name") or "Company"
    month_label = f"{report['month_name']} {report['year']}"
    subtitle = f"{company_name} · {month_label} · Attendance is calculated using company calendar and shift settings"
    company = report.get("company_summary", {})
    previous = report.get("previous_month", {})
    previous_company = previous.get("company_summary", {})

    wb = Workbook()
    overview = wb.active
    overview.title = "Monthly Overview"
    overview.append(["MONTHLY ATTENDANCE OVERVIEW"])
    overview.append([subtitle])
    overview.append([])
    overview.append(["Metric", "Selected Month", "Previous Month", "Change"])
    comparison = [
        ("Active employees", company.get("active_employee_count", len(report.get("summary", []))), previous_company.get("active_employee_count")),
        ("Employees attended", company.get("employees_attended", 0), previous_company.get("employees_attended")),
        ("Present days", company.get("present_days", 0), previous_company.get("present_days")),
        ("Absent days", company.get("absent_days", 0), previous_company.get("absent_days")),
        ("Scheduled employee days", company.get("scheduled_workdays", 0), previous_company.get("scheduled_workdays")),
        ("Attendance percentage", company.get("attendance_percentage", 0), previous_company.get("attendance_percentage")),
        ("Overtime", _duration_cell_value(company.get("total_overtime_minutes", 0)), _duration_cell_value(previous_company.get("total_overtime_minutes", 0)) if previous_company else None),
        ("Short-hours occurrences", company.get("short_hours_occurrences", 0), previous_company.get("short_hours_occurrences")),
        ("Working hours", _duration_cell_value(company.get("total_worked_minutes", 0)), None),
    ]
    for label, current, old in comparison:
        if label == "Attendance percentage":
            overview.append([label, f"{current:.1f}%", f"{old:.1f}%" if old is not None else "—", f"{current-old:+.1f} pp" if old is not None else "—"])
        elif label in {"Overtime", "Working hours"}:
            overview.append([label, current, old if old is not None else "—", "—"])
            overview.cell(overview.max_row, 2).number_format = DURATION_FORMAT
            if old is not None:
                overview.cell(overview.max_row, 3).number_format = DURATION_FORMAT
        else:
            overview.append([label, current, old if old is not None else "—", current-old if old is not None else "—"])
    _style_sheet(overview, 4, title="MONTHLY ATTENDANCE OVERVIEW", subtitle=subtitle)

    department_rows = []
    previous_departments = {
        (row.get("department_id"), row.get("department")): row
        for row in previous.get("departments", [])
    }
    for row in report.get("departments", []):
        old = previous_departments.get((row.get("department_id"), row.get("department")), {})
        department_rows.append([
            row["department"], row["total_employees"], row["employees_attended"],
            row["present_days"], row["absent_days"], row["scheduled_workdays"],
            row["attendance_percentage"], row["total_overtime_minutes"],
            row["short_hours_occurrences"], row["average_worked_minutes"],
            old.get("attendance_percentage", ""),
        ])
    departments = _add_table_sheet(
        wb, "Department Summary", "DEPARTMENT SUMMARY", subtitle,
        ["Department", "Employees", "Employees Attended", "Present Days", "Absent Days",
         "Scheduled Employee Days", "Attendance %", "Overtime",
         "Short-Hours Days", "Average Worked / Employee", "Previous Month Attendance %"],
        department_rows,
    )
    for row_index in range(5, departments.max_row + 1):
        departments.cell(row_index, 8).number_format = DURATION_FORMAT
        departments.cell(row_index, 10).number_format = DURATION_FORMAT

    employee_rows = []
    for row in report.get("summary", []):
        employee_rows.append([
            row["employee_code"], row["full_name"], row.get("department") or "Unassigned",
            "Active" if row.get("is_active", True) else "Inactive",
            row["scheduled_workdays"], row.get("present_scheduled_days", row["days_present"]),
            row["absent_days"],
            row.get("attendance_percentage", round(
                row.get("present_scheduled_days", row["days_present"]) / row["scheduled_workdays"] * 100, 1
            ) if row["scheduled_workdays"] else 0),
            row["days_present"],
            row.get("days_present_excluding_short", row["days_present"]),
            row.get("short_hours_days", max(
                0, row["days_present"] - row.get("days_present_excluding_short", row["days_present"])
            )),
            row.get("days_with_records", row["days_present"]),
            _duration_cell_value(row.get("total_worked_minutes", round(row.get("total_worked_hours", 0) * 60))),
            _duration_cell_value(row.get("total_ot_minutes", round(row.get("total_ot_hours", 0) * 60))),
            _signed_duration(-row.get("total_short_minutes", 0)),
        ])
    employees = _add_table_sheet(
        wb, "Employee Summary", "EMPLOYEE MONTHLY SUMMARY", subtitle,
        ["Employee ID", "Employee Name", "Department", "Employment Status",
         "Scheduled Days", "Present Days", "Absent Days", "Attendance %",
         "Days With Punches", "Present Excl. Short", "Short-Hours Days",
         "Days With Records", "Worked Hours", "Overtime", "Total Short Time"],
        employee_rows,
    )
    for row_index in range(5, employees.max_row + 1):
        for col in (13, 14):
            employees.cell(row_index, col).number_format = DURATION_FORMAT

    daily_rows = []
    daily_status_fill = []
    ordered_daily = sorted(
        report.get("daily", []),
        key=lambda row: (row["work_date"], row.get("employee_code", "")),
    )
    for row in ordered_daily:
        if not row.get("is_scheduled_workday") and not row.get("has_punch"):
            continue
        sessions = row.get("sessions", [])
        session_text = "; ".join(
            f"{_time(session.get('in_at'))}–{_time(session.get('out_at')) or 'OPEN'}"
            for session in sessions
        )
        daily_rows.append([
            row["work_date"], date_weekday(row["work_date"]),
            row["employee_code"], row["full_name"], row.get("department") or "Unassigned",
            row.get("status", "").replace("_", " ").title(),
            _time(row.get("first_in")), _time(row.get("last_out")),
            session_text,
            _duration_cell_value(row.get("total_minutes", round(row.get("total_hours", 0) * 60))),
            _duration_cell_value(row.get("required_minutes", round(row.get("required_hours", 0) * 60))),
            _signed_duration(row.get("extra_minutes", 0)),
            _duration_cell_value(round(float(row.get("ot_hours", 0)) * 60)),
            row.get("calendar_title") or row.get("calendar_day_type", ""),
        ])
        daily_status_fill.append(row.get("status"))
    daily = _add_table_sheet(
        wb, "Daily Attendance", "DAILY ATTENDANCE", subtitle,
        ["Work Date", "Day", "Employee ID", "Employee Name", "Department", "Status",
         "IN Time", "OUT Time", "Sessions", "Working Hours", "Required Hours",
         "Extra / Short Time", "Overtime", "Calendar Note"],
        daily_rows,
    )
    for row_index, status in enumerate(daily_status_fill, start=5):
        daily.cell(row_index, 10).number_format = DURATION_FORMAT
        daily.cell(row_index, 11).number_format = DURATION_FORMAT
        daily.cell(row_index, 13).number_format = DURATION_FORMAT
        if status == "short_hours":
            for cell in daily[row_index]:
                cell.fill = PatternFill("solid", fgColor=RED)
        elif status == "upcoming":
            for cell in daily[row_index]:
                cell.fill = PatternFill("solid", fgColor="F3F6FA")

    # Backward-compatible worksheets retained for users and integrations that
    # consume the original "Monthly Summary" and "Daily Details" tab names.
    legacy_summary = wb.create_sheet("Monthly Summary")
    legacy_summary.append(["ATTENDEASE - MONTHLY ATTENDANCE REPORT"])
    legacy_summary.append([month_label])
    legacy_summary.append([])
    legacy_summary.append([
        "Employee ID", "Employee Name", "Department", "Scheduled Workdays",
        "Days Present", "Present Days (Excl. Short Hours)", "Absent Days",
        "Calendar Off Days", "Worked On Off Days", "Days With Extra Time",
        "Incomplete Days", "Total Worked Hours", "Total Extra Minutes", "Total OT Hours",
    ])
    for row in report.get("summary", []):
        legacy_summary.append([
            row["employee_code"], row["full_name"], row.get("department") or "",
            row["scheduled_workdays"], row["days_present"],
            row.get("days_present_excluding_short", row["days_present"]),
            row["absent_days"], row["calendar_off_days"], row["worked_on_off_days"],
            row["days_with_extra_time"], row["incomplete_days"],
            _duration_cell_value(row.get("total_worked_minutes", 0)),
            row.get("total_extra_minutes", 0),
            _duration_cell_value(row.get("total_ot_minutes", round(row.get("total_ot_hours", 0) * 60))),
        ])
    _style_sheet(
        legacy_summary, 4,
        title="ATTENDEASE - MONTHLY ATTENDANCE REPORT",
        subtitle=month_label,
    )
    for row_index in range(5, legacy_summary.max_row + 1):
        legacy_summary.cell(row_index, 12).number_format = DURATION_FORMAT
        legacy_summary.cell(row_index, 14).number_format = DURATION_FORMAT

    legacy_daily = wb.create_sheet("Daily Details")
    legacy_daily.append(["DAILY ATTENDANCE DETAILS"])
    legacy_daily.append([month_label])
    legacy_daily.append([])
    legacy_daily.append([
        "Date", "Employee ID", "Employee Name", "Department", "Calendar Type",
        "Calendar Note", "First IN", "Last OUT", "Session 1", "Session 2",
        "Session 3", "Session 4", "Worked Hours", "Required Hours",
        "Extra Minutes", "OT Hours", "Status",
    ])
    legacy_daily_statuses = []
    for row in report.get("daily", []):
        if not row.get("has_punch"):
            continue
        session_cells = []
        for index in range(4):
            if index >= len(row.get("sessions", [])):
                session_cells.append("")
            else:
                session = row["sessions"][index]
                session_cells.append(
                    f"{_time(session.get('in_at'))} - "
                    f"{_time(session.get('out_at')) or 'OPEN'}"
                )
        legacy_daily.append([
            row["work_date"], row.get("employee_code", ""),
            row.get("full_name", ""), row.get("department") or "",
            row.get("calendar_day_type", ""), row.get("calendar_title") or "",
            _time(row.get("first_in")), _time(row.get("last_out")),
            *session_cells,
            _duration_cell_value(row.get("total_minutes", round(row.get("total_hours", 0) * 60))),
            _duration_cell_value(row.get("required_minutes", round(row.get("required_hours", 0) * 60))),
            row.get("extra_minutes", 0),
            _duration_cell_value(round(float(row.get("ot_hours", 0)) * 60)),
            row.get("status", ""),
        ])
        legacy_daily_statuses.append(row.get("status"))
    _style_sheet(legacy_daily, 4, title="DAILY ATTENDANCE DETAILS", subtitle=month_label)
    for row_index, status in enumerate(legacy_daily_statuses, start=5):
        legacy_daily.cell(row_index, 13).number_format = DURATION_FORMAT
        legacy_daily.cell(row_index, 14).number_format = DURATION_FORMAT
        legacy_daily.cell(row_index, 16).number_format = DURATION_FORMAT
        if status == "short_hours":
            for cell in legacy_daily[row_index]:
                cell.fill = PatternFill("solid", fgColor=RED)

    log = wb.create_sheet("Punch Log")
    log.append(["PUNCH EVENT LOG"])
    log.append([subtitle])
    log.append([])
    employee_groups: dict[tuple[str, str], list[dict]] = {}
    for event in punch_events:
        employee_key = (str(event.get("employee_code") or ""), str(event.get("full_name") or ""))
        employee_groups.setdefault(employee_key, []).append(event)

    section_rows = []
    header_rows = []
    for employee_key in sorted(employee_groups, key=lambda key: (key[0].casefold(), key[1].casefold())):
        employee_code, employee_name = employee_key
        section_rows.append(log.max_row + 1)
        log.append([f"Employee: {employee_code} — {employee_name}"])
        header_rows.append(log.max_row + 1)
        log.append(["Date", "Time", "Employee ID", "Employee Name", "Event",
                    "Match Score (%)", "Source", "Record Status"])
        for event in sorted(
            employee_groups[employee_key],
            key=lambda item: (item.get("occurred_at") or "", str(item.get("event_type") or "")),
        ):
            stamp = event["occurred_at"]
            log.append([
                stamp[:10], stamp[11:19], event["employee_code"], event["full_name"],
                event["event_type"],
                round(event["confidence"] * 100, 1) if event.get("confidence") is not None else "",
                event.get("source", ""),
                "VOIDED" if event.get("is_voided") else "Valid",
            ])
        log.append([])
    _style_sheet(log, 4, title="PUNCH EVENT LOG", subtitle=subtitle)
    title_fill = PatternFill("solid", fgColor=PALE)
    header_fill = PatternFill("solid", fgColor=NAVY)
    for row_index in section_rows:
        log.merge_cells(start_row=row_index, start_column=1, end_row=row_index, end_column=8)
        log.cell(row_index, 1).font = Font(bold=True, color=NAVY)
        log.cell(row_index, 1).fill = title_fill
    for row_index in header_rows:
        for cell in log[row_index]:
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = header_fill
            cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    if not punch_events:
        log.append(["No punch events in this reporting period."])

    output = BytesIO()
    wb.save(output)
    output.seek(0)
    return output


def date_weekday(value: str) -> str:
    from datetime import date
    return date.fromisoformat(value).strftime("%A")
