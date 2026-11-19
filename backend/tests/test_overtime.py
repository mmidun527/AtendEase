import unittest
from app.attendance_service import calculate_excel_overtime


class JuneExcelOvertimeTests(unittest.TestCase):
    def test_june_workbook_rounding(self):
        cases = {
            45: 0.0,
            80: 1.0,
            90: 1.5,
            119: 1.5,
            140: 2.0,
            150: 2.5,
        }
        for extra_minutes, expected in cases.items():
            with self.subTest(extra_minutes=extra_minutes):
                self.assertEqual(calculate_excel_overtime(extra_minutes), expected)

    def test_negative_extra_time_is_zero(self):
        self.assertEqual(calculate_excel_overtime(-20), 0.0)


if __name__ == "__main__":
    unittest.main()

class NightShiftWindowTests(unittest.TestCase):
    def test_seven_hour_requirement_only_when_full_window_is_covered(self):
        from datetime import date, datetime
        from app.attendance_service import get_required_minutes
        day = date(2026, 11, 11)
        covered = [{"in_at": datetime(2026, 11, 11, 1, 15),
                    "out_at": datetime(2026, 11, 11, 8, 45)}]
        self.assertEqual(get_required_minutes(covered, day), 420)

    def test_starting_late_or_leaving_early_requires_eight_hours(self):
        from datetime import date, datetime
        from app.attendance_service import get_required_minutes
        day = date(2026, 11, 11)
        starts_late = [{"in_at": datetime(2026, 11, 11, 1, 31),
                        "out_at": datetime(2026, 11, 11, 9, 0)}]
        leaves_early = [{"in_at": datetime(2026, 11, 11, 1, 0),
                         "out_at": datetime(2026, 11, 11, 8, 29)}]
        self.assertEqual(get_required_minutes(starts_late, day), 480)
        self.assertEqual(get_required_minutes(leaves_early, day), 480)

    def test_open_session_does_not_qualify(self):
        from datetime import date, datetime
        from app.attendance_service import get_required_minutes
        day = date(2026, 11, 11)
        opened = [{"in_at": datetime(2026, 11, 11, 1, 0), "out_at": None}]
        self.assertEqual(get_required_minutes(opened, day), 480)

class NightShiftAttributionTests(unittest.TestCase):
    def test_2300_to_0900_next_day_qualifies_for_seven_hours(self):
        from datetime import date, datetime
        from app.attendance_service import get_required_minutes
        day = date(2026, 11, 5)
        session = [{"in_at": datetime(2026, 11, 5, 23, 0),
                    "out_at": datetime(2026, 11, 6, 9, 0)}]
        self.assertEqual(get_required_minutes(session, day), 420)

    def test_night_shift_must_cover_entire_next_day_window(self):
        from datetime import date, datetime
        from app.attendance_service import get_required_minutes
        day = date(2026, 11, 5)
        starts_late = [{"in_at": datetime(2026, 11, 6, 1, 31),
                        "out_at": datetime(2026, 11, 6, 9, 0)}]
        leaves_early = [{"in_at": datetime(2026, 11, 5, 23, 0),
                         "out_at": datetime(2026, 11, 6, 8, 29)}]
        self.assertEqual(get_required_minutes(starts_late, day), 480)
        self.assertEqual(get_required_minutes(leaves_early, day), 480)
