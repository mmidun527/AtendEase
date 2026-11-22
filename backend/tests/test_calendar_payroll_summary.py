import unittest
from datetime import date, datetime
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.database import Base
from app import models
from app.attendance_service import employee_day_summary
from app.report_service import build_monthly_report


class CalendarIntegratedSummaryTests(unittest.TestCase):
    def setUp(self):
        engine = create_engine(
            "sqlite://",
            connect_args={"check_same_thread": False},
            poolclass=StaticPool,
        )
        Base.metadata.create_all(engine)
        self.Session = sessionmaker(bind=engine, autoflush=False, autocommit=False)
        self.db = self.Session()
        self.employee = models.Employee(employee_code="EMP7", full_name="Test Employee", created_at=datetime(2020, 1, 1))
        self.db.add(self.employee)
        self.db.flush()

    def tearDown(self):
        self.db.close()

    def test_unmarked_no_punch_date_is_scheduled_absence(self):
        row = employee_day_summary(self.db, self.employee, date(2026, 6, 3))
        self.assertEqual(row["calendar_day_type"], "working_day")
        self.assertTrue(row["is_scheduled_workday"])
        self.assertEqual(row["status"], "absent")
        self.assertFalse(row["has_punch"])

    def test_calendar_off_day_is_not_absence(self):
        self.db.add(models.AttendanceCalendarDay(
            calendar_date=date(2026, 6, 7),
            title="Weekly off",
            day_type="weekly_off",
            created_by="admin",
        ))
        self.db.commit()
        row = employee_day_summary(self.db, self.employee, date(2026, 6, 7))
        self.assertFalse(row["is_scheduled_workday"])
        self.assertEqual(row["status"], "weekly_off")

    def test_month_summary_absence_counts_follow_calendar(self):
        self.db.add(models.AttendanceCalendarDay(
            calendar_date=date(2026, 6, 7),
            title="Weekly off",
            day_type="weekly_off",
            created_by="admin",
        ))
        self.db.add_all([
            models.PunchEvent(employee_id=self.employee.id, event_type="IN",
                              occurred_at=datetime(2026, 6, 2, 9, 0), source="test"),
            models.PunchEvent(employee_id=self.employee.id, event_type="OUT",
                              occurred_at=datetime(2026, 6, 2, 18, 30), source="test"),
        ])
        self.db.commit()
        report = build_monthly_report(self.db, 2026, 6)
        summary = report["summary"][0]
        self.assertEqual(summary["scheduled_workdays"], 29)
        self.assertEqual(summary["days_present"], 1)
        self.assertEqual(summary["absent_days"], 28)
        self.assertEqual(summary["calendar_off_days"], 1)
        self.assertEqual(summary["total_ot_hours"], 1.5)


if __name__ == "__main__":
    unittest.main()
