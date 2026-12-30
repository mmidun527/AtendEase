import unittest

from app.subscription_pricing import get_pricing_quote


class PricingQuoteTests(unittest.TestCase):
    def test_public_plan_boundaries(self):
        expected = {
            1: ("Free", 1, 0),
            2: ("Basic", 15, 299),
            15: ("Basic", 15, 299),
            16: ("Standard", 25, 499),
            25: ("Standard", 25, 499),
            26: ("Professional", 50, 999),
            50: ("Professional", 50, 999),
        }
        for count, values in expected.items():
            with self.subTest(employee_count=count):
                quote = get_pricing_quote(count)
                self.assertEqual(
                    (quote["plan_name"], quote["employee_limit"], quote["monthly_price"]),
                    values,
                )
                self.assertFalse(quote["is_custom"])

    def test_custom_capacity_rounds_up_to_multiple_of_25(self):
        expected = {
            51: (75, 1350),
            57: (75, 1350),
            75: (75, 1350),
            76: (100, 1800),
            101: (125, 2250),
            150: (150, 2700),
        }
        for count, values in expected.items():
            with self.subTest(employee_count=count):
                quote = get_pricing_quote(count)
                self.assertEqual(
                    (quote["employee_limit"], quote["monthly_price"]),
                    values,
                )
                self.assertTrue(quote["is_custom"])
                self.assertNotIn("rate_per_employee", quote)

    def test_invalid_employee_counts_are_rejected(self):
        for count in (0, -1, True, 1.5, "57"):
            with self.subTest(employee_count=count):
                with self.assertRaises(ValueError):
                    get_pricing_quote(count)


if __name__ == "__main__":
    unittest.main()
