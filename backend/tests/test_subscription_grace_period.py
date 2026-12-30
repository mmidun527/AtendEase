import unittest
from datetime import datetime, timedelta

from app.auth_service import subscription_access_state


class SubscriptionGracePeriodTests(unittest.TestCase):
    def setUp(self):
        self.now = datetime(2026, 12, 30, 12, 0, 0)
        self.company = type("CompanyStub", (), {})()
        self.company.subscription_expires_at = self.now - timedelta(hours=1)

    def test_active_before_expiry(self):
        self.company.subscription_expires_at = self.now + timedelta(seconds=1)
        state = subscription_access_state(self.company, self.now)
        self.assertEqual(state["status"], "active")
        self.assertEqual(state["grace_days_remaining"], 0)

    def test_grace_period_starts_immediately_after_expiry(self):
        state = subscription_access_state(self.company, self.now)
        self.assertEqual(state["status"], "grace_period")
        self.assertGreaterEqual(state["grace_days_remaining"], 1)
        self.assertIsNotNone(state["grace_ends_at"])

    def test_expired_at_seven_day_boundary(self):
        self.company.subscription_expires_at = self.now - timedelta(days=7)
        state = subscription_access_state(self.company, self.now)
        self.assertEqual(state["status"], "expired")
        self.assertEqual(state["grace_days_remaining"], 0)

    def test_no_expiry_means_active(self):
        self.company.subscription_expires_at = None
        state = subscription_access_state(self.company, self.now)
        self.assertEqual(state["status"], "active")


if __name__ == "__main__":
    unittest.main()
