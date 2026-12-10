import unittest
from copy import deepcopy

from rule_history import account_history


class RuleHistoryTests(unittest.TestCase):
    def setUp(self):
        self.bars = [
            {"date": "2025-01-01", "Open": 100, "Close": 100},
            {"date": "2025-01-02", "Open": 100, "Close": 110},
            {"date": "2025-01-03", "Open": 120, "Close": 125},
            {"date": "2025-01-04", "Open": 130, "Close": 120},
            {"date": "2025-01-05", "Open": 115, "Close": 120},
        ]

    def test_hand_calculated_example_fills_at_next_open_only(self):
        decisions = ["hold", "buy", "hold", "sell", "buy"]
        original = deepcopy((self.bars, decisions))

        result = account_history(self.bars, decisions, 1200)

        self.assertEqual(result["daily"], [
            {"date": "2025-01-01", "cash": 1200, "shares": 0, "equity": 1200},
            {"date": "2025-01-02", "cash": 1200, "shares": 0, "equity": 1200},
            {"date": "2025-01-03", "cash": 0, "shares": 10, "equity": 1250},
            {"date": "2025-01-04", "cash": 0, "shares": 10, "equity": 1200},
            {"date": "2025-01-05", "cash": 1150, "shares": 0, "equity": 1150},
        ])
        self.assertEqual(result["trades"], [
            {"decision_date": "2025-01-02", "fill_date": "2025-01-03",
             "action": "buy", "shares": 10, "price": 120},
            {"decision_date": "2025-01-04", "fill_date": "2025-01-05",
             "action": "sell", "shares": 10, "price": 115},
        ])
        self.assertEqual((self.bars, decisions), original)

    def test_whole_shares_preserve_leftover_cash_through_sale(self):
        result = account_history(self.bars[:3], ["buy", "sell", "hold"], 250)

        self.assertEqual(result["daily"][1], {
            "date": "2025-01-02", "cash": 50, "shares": 2, "equity": 270,
        })
        self.assertEqual(result["daily"][2], {
            "date": "2025-01-03", "cash": 290, "shares": 0, "equity": 290,
        })

    def test_impossible_actions_are_rejected_even_on_final_bar(self):
        for decisions in [
            ["sell", "hold", "hold"],
            ["buy", "buy", "hold"],
            ["hold", "hold", "sell"],
            ["buy", "hold", "buy"],
        ]:
            with self.subTest(decisions=decisions):
                with self.assertRaisesRegex(ValueError, "position"):
                    account_history(self.bars[:3], decisions, 1200)

    def test_unaffordable_buy_records_no_fill(self):
        result = account_history(self.bars[:2], ["buy", "hold"], 50)

        self.assertEqual(result["trades"], [])
        self.assertEqual(result["daily"][-1], {
            "date": "2025-01-02", "cash": 50, "shares": 0, "equity": 50,
        })

    def test_decimal_prices_do_not_lose_an_affordable_whole_share(self):
        bars = [
            {"date": "2025-01-01", "Open": 0.1, "Close": 0.1},
            {"date": "2025-01-02", "Open": 0.1, "Close": 0.15},
        ]

        result = account_history(bars, ["buy", "hold"], 1.2)

        self.assertEqual(result["daily"][-1], {
            "date": "2025-01-02", "cash": 0, "shares": 12, "equity": 1.8,
        })
        self.assertEqual(result["trades"][0]["shares"], 12)

    def test_requires_one_valid_decision_per_bar(self):
        for decisions in [[], ["hold"], ["hold"] * 6,
                          ["hold", "hold", "wait", "hold", "hold"],
                          ["hold", "hold", "hold", "hold", None]]:
            with self.subTest(decisions=decisions):
                with self.assertRaisesRegex(ValueError, "decision"):
                    account_history(self.bars, decisions, 1200)
        with self.assertRaises(ValueError):
            account_history([], [], 1200)

    def test_starting_cash_must_be_a_positive_finite_number(self):
        for cash in [0, -1, True, "1200", None, float("inf"), float("nan")]:
            with self.subTest(cash=cash):
                with self.assertRaisesRegex(ValueError, "starting_cash"):
                    account_history(self.bars, ["hold"] * 5, cash)

    def test_share_calculation_beyond_decimal_limits_is_rejected(self):
        bars = [
            {"date": "2025-01-01", "Open": 1, "Close": 1},
            {"date": "2025-01-02", "Open": 1, "Close": 1},
        ]

        with self.assertRaisesRegex(ValueError, "numeric limits"):
            account_history(bars, ["buy", "hold"], 10 ** 30)

    def test_finite_prices_cannot_produce_infinite_equity(self):
        bars = [
            {"date": "2025-01-01", "Open": 1, "Close": 1},
            {"date": "2025-01-02", "Open": 1, "Close": 10 ** 300},
        ]

        with self.assertRaisesRegex(ValueError, "numeric limits"):
            account_history(bars, ["buy", "hold"], 10 ** 20)


if __name__ == "__main__":
    unittest.main()
