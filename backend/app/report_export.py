from io import BytesIO
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Border, Side, Alignment
from openpyxl.utils import get_column_letter


DURATION_FORMAT = "[h]:mm"


def _duration_cell_value(minutes: int) -> float:
    """Excel duration serial (fraction of a day), preserving totals over 24h."""
    return max(0, int(minutes or 0)) / 1440


def create_monthly_workbook(report: dict, punch_events: list[dict]) -> BytesIO:
    wb = Workbook()
    summary = wb.active
    summary.title = "Monthly Summary"
    summary.append(["ATTENDEASE - MONTHLY ATTENDANCE REPORT"])
    summary.append([f"{report['month_name']} {report['year']}"])
    summary.append([])
    summary.append([
        "Employee ID", "Employee Name", "Department", "Scheduled Workdays",
        "Days Present", "Present Days (Excl. Short Hours)", "Absent Days", "Calendar Off Days", "Worked On Off Days",
        "Days With Extra Time", "Incomplete Days", "Total Worked Hours",
        "Total Extra Minutes", "Total OT Hours"
    ])
    for x in report["summary"]:
        summary.append([
            x["employee_code"], x["full_name"], x["department"],
            x["scheduled_workdays"], x["days_present"], x.get("days_present_excluding_short", x["days_present"]), x["absent_days"],
            x["calendar_off_days"], x["worked_on_off_days"],
            x["days_with_extra_time"], x["incomplete_days"],
            _duration_cell_value(x.get("total_worked_minutes", round(x["total_worked_hours"] * 60))),
            x["total_extra_minutes"], _duration_cell_value(round(x["total_ot_hours"] * 60))
        ])

    daily = wb.create_sheet("Daily Details")
    daily.append(["DAILY ATTENDANCE DETAILS"])
    daily.append([f"{report['month_name']} {report['year']}"])
    daily.append([])
    daily.append([
        "Date", "Employee ID", "Employee Name", "Department", "Calendar Type",
        "Calendar Note", "First IN", "Last OUT", "Session 1", "Session 2",
        "Session 3", "Session 4", "Worked Hours", "Required Hours",
        "Extra Minutes", "OT Hours", "Status"
    ])
    department_by_id = {x["employee_id"]: x["department"] for x in report["summary"]}
    # Daily Details is an activity log, not a calendar grid: export only dates
    # where the employee has at least one recorded punch.
    for row in report["daily"]:
        if not row.get("has_punch"):
            continue
        sessions = row["sessions"]
        session_cells = []
        for index in range(4):
            if index >= len(sessions):
                session_cells.append("")
            else:
                item = sessions[index]
                session_cells.append(
                    f"{item['in_at'][11:16]} - " +
                    (item["out_at"][11:16] if item["out_at"] else "OPEN")
                )
        daily.append([
            row["work_date"], row["employee_code"], row["full_name"],
            department_by_id.get(row["employee_id"], ""),
            row["calendar_day_type"], row["calendar_title"] or "",
            row["first_in"][11:16] if row["first_in"] else "",
            row["last_out"][11:16] if row["last_out"] else "",
            *session_cells, _duration_cell_value(row.get("total_minutes", round(row.get("total_hours", 0) * 60))),
            _duration_cell_value(row.get("required_minutes", round(row.get("required_hours", 0) * 60))),
            row["extra_minutes"], _duration_cell_value(round(row["ot_hours"] * 60)), row["status"]
        ])

    short_fill = PatternFill("solid", fgColor="FCE4D6")
    for row_index in range(5, daily.max_row + 1):
        if daily.cell(row_index, 17).value == "short_hours":
            for cell in daily[row_index]:
                cell.fill = short_fill

    log = wb.create_sheet("Punch Log")
    log.append(["PUNCH EVENT LOG"])
    log.append([f"{report['month_name']} {report['year']}"])
    log.append([])
    punch_headers = ["Date", "Time", "Employee ID", "Employee Name", "Event", "Match Score (%)", "Source", "Record Status"]
    # Separate each employee into a distinct section; keep each employee's punches chronological.
    employee_groups = {}
    for event in punch_events:
        employee_key = (str(event.get("employee_code") or ""), str(event.get("full_name") or ""))
        employee_groups.setdefault(employee_key, []).append(event)

    employee_section_rows = []
    punch_header_rows = []
    punch_data_rows = []
    for employee_key in sorted(employee_groups, key=lambda key: (key[0].casefold(), key[1].casefold())):
        employee_code, employee_name = employee_key
        employee_section_rows.append(log.max_row + 1)
        log.append([f"Employee: {employee_code} — {employee_name}"])
        punch_header_rows.append(log.max_row + 1)
        log.append(punch_headers)
        employee_events = sorted(
            employee_groups[employee_key],
            key=lambda event: (event.get("occurred_at") or "", str(event.get("event_type") or ""))
        )
        for event in employee_events:
            stamp = event["occurred_at"]
            punch_data_rows.append(log.max_row + 1)
            log.append([
                stamp[:10], stamp[11:19], event["employee_code"], event["full_name"],
                event["event_type"],
                round(event["confidence"] * 100, 1) if event["confidence"] is not None else "",
                event["source"],
                "VOIDED" if event.get("is_voided") else "Valid"
            ])
        log.append([])  # visible separation between employee sections


    header_fill = PatternFill("solid", fgColor="19324D")
    title_fill = PatternFill("solid", fgColor="EAF1F8")
    thin = Side(style="thin", color="D9E2EC")
    for ws in wb.worksheets:
        ws.freeze_panes = "A5"
        ws.sheet_view.showGridLines = False
        ws.merge_cells(start_row=1, start_column=1, end_row=1, end_column=max(1, ws.max_column))
        ws["A1"].font = Font(bold=True, size=15, color="19324D")
        ws["A1"].fill = title_fill
        ws["A2"].font = Font(italic=True, color="62758A")
        if ws.title != "Punch Log":
            for cell in ws[4]:
                cell.font = Font(bold=True, color="FFFFFF")
                cell.fill = header_fill
                cell.alignment = Alignment(horizontal="center")
        else:
            for row_index in employee_section_rows:
                ws.merge_cells(start_row=row_index, start_column=1, end_row=row_index, end_column=ws.max_column)
                cell = ws.cell(row_index, 1)
                cell.font = Font(bold=True, color="19324D")
                cell.fill = title_fill
            for row_index in punch_header_rows:
                for cell in ws[row_index]:
                    cell.font = Font(bold=True, color="FFFFFF")
                    cell.fill = header_fill
                    cell.alignment = Alignment(horizontal="center")
        duration_headers = {"Total Worked Hours", "Total OT Hours", "Worked Hours", "Required Hours", "OT Hours"}
        header_row = 4
        for col in range(1, ws.max_column + 1):
            if ws.cell(header_row, col).value in duration_headers:
                for row_index in range(header_row + 1, ws.max_row + 1):
                    ws.cell(row_index, col).number_format = DURATION_FORMAT
        for row in ws.iter_rows(min_row=4, max_row=ws.max_row):
            for cell in row:
                cell.border = Border(bottom=thin)
        for col in range(1, ws.max_column + 1):
            values = [str(ws.cell(r, col).value or "") for r in range(1, ws.max_row + 1)]
            ws.column_dimensions[get_column_letter(col)].width = min(
                34, max(12, max(map(len, values), default=10) + 2)
            )
        if ws.max_row >= 4 and ws.title != "Punch Log":
            ws.auto_filter.ref = f"A4:{get_column_letter(ws.max_column)}{ws.max_row}"
    output = BytesIO()
    wb.save(output)
    output.seek(0)
    return output
