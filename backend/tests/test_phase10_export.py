import unittest
from datetime import date, datetime
from io import BytesIO
from openpyxl import load_workbook
from app.report_export import create_monthly_workbook

class Phase10ExportTests(unittest.TestCase):
    def test_daily_details_only_contains_punch_dates(self):
        report = {
            "month_name": "November", "year": 2026,
            "summary": [{"employee_id": 1, "employee_code": "E1", "full_name": "One", "department": "Production",
                         "scheduled_workdays": 30, "days_present": 1, "absent_days": 29,
                         "calendar_off_days": 0, "worked_on_off_days": 0, "days_with_extra_time": 1,
                         "incomplete_days": 0, "total_worked_hours": 9, "total_extra_minutes": 60,
                         "total_ot_hours": 1}],
            "daily": [
                {"has_punch": False, "work_date": "2026-11-01", "sessions": []},
                {"has_punch": True, "work_date": "2026-11-02", "employee_code": "E1", "full_name": "One", "employee_id": 1,
                 "sessions": [], "calendar_day_type": "working_day", "calendar_title": None,
                 "first_in": "2026-11-02 09:00", "last_out": "2026-11-02 18:00", "total_hours": 9,
                 "required_hours": 8, "extra_minutes": 60, "ot_hours": 1, "status": "completed"}
            ]
        }
        wb_bytes = create_monthly_workbook(report, [])
        wb = load_workbook(wb_bytes, data_only=True)
        ws = wb["Daily Details"]
        self.assertEqual(ws.max_row, 5)
        self.assertEqual(ws.cell(5, 1).value, "2026-11-02")
        # Excel duration serials display as elapsed HH:MM, not decimal hours.
        self.assertEqual(ws.cell(5, 13).number_format, "[h]:mm")
        self.assertEqual(ws.cell(5, 14).number_format, "[h]:mm")
        self.assertEqual(int(ws.cell(5, 13).value.total_seconds() // 60), 540)

if __name__ == "__main__":
    unittest.main()
