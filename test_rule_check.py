"""Real Docker tests: require the existing sandbox image; no host fallback."""

import unittest
from textwrap import dedent

from rule_challenge import compare_challenge, run_challenge


class RuleSandboxTests(unittest.TestCase):
    def setUp(self):
        self.case = {
            "bars": [
                {"date": "2025-01-02", "Open": 100.0, "Close": 101.0},
                {"date": "2025-01-03", "Open": 102.0, "Close": 103.0},
                {"date": "2025-01-06", "Open": 999.0, "Close": 1.0},
            ],
            "decision_index": 1,
            "position": "cash",
            "expected_action": "hold",
        }

    def test_valid_action_can_read_only_the_prepared_case_files(self):
        code = (
            "import json\nfrom pathlib import Path\n"
            "def decide(history, position, entry_price):\n"
            "    assert {p.name for p in Path('/input').iterdir()} == {'input.json', 'rule.py', 'check.py'}\n"
            "    payload = json.loads(Path('/input/input.json').read_text())\n"
            "    assert set(payload) == {'history', 'position', 'entry_price'}\n"
            "    assert payload == dict(history=history, position=position, entry_price=entry_price)\n"
            "    assert len(history) == 2 and history[-1]['date'] == '2025-01-03'\n"
            "    assert history[-1]['Close'] == 103.0\n"
            "    assert position == 'cash' and entry_price is None\n"
            "    return 'buy'\n"
        )
        self.assertEqual(run_challenge(code, self.case), "buy")

    def test_each_valid_action_is_returned(self):
        for action, position, entry_price in [
            ("buy", "cash", None), ("sell", "long", 100.0), ("hold", "cash", None),
        ]:
            with self.subTest(action=action):
                case = {**self.case, "position": position, "entry_price": entry_price}
                code = f"def decide(history, position, entry_price):\n    return {action!r}\n"
                self.assertEqual(run_challenge(code, case), action)

    def assert_reported_actions(self, code, cases):
        for name, closes, position, expected in cases:
            with self.subTest(case=name):
                case = {
                    "bars": [{"date": f"2025-01-{i:02d}", "Open": close, "Close": close}
                             for i, close in enumerate(closes, start=1)],
                    "decision_index": len(closes) - 1,
                    "position": position,
                    "expected_action": expected,
                }
                if position == "long":
                    case["entry_price"] = closes[0]
                self.assertEqual(run_challenge(code, case), expected)

    def test_three_move_close_streak_reports_hand_labeled_actions(self):
        code = dedent("""\
            def decide(history, position, entry_price):
                if len(history) < 4:
                    return "hold"
                closes = [bar["Close"] for bar in history[-4:]]
                if position == "cash" and all(closes[i] > closes[i - 1] for i in range(1, 4)):
                    return "buy"
                if position == "long" and all(closes[i] < closes[i - 1] for i in range(1, 4)):
                    return "sell"
                return "hold"
            """)
        self.assert_reported_actions(code, [
            ("three rises", [10, 11, 12, 13], "cash", "buy"),
            ("three falls", [13, 12, 11, 10], "long", "sell"),
            ("equal close breaks the streak", [10, 11, 11, 12], "cash", "hold"),
            ("not enough moves", [10, 11, 12], "cash", "hold"),
        ])

    def test_two_three_sma_crossover_reports_hand_labeled_actions(self):
        code = dedent("""\
            def decide(history, position, entry_price):
                if len(history) < 4:
                    return "hold"
                closes = [bar["Close"] for bar in history[-4:]]
                previous_fast = sum(closes[1:3]) / 2
                previous_slow = sum(closes[:3]) / 3
                fast = sum(closes[2:]) / 2
                slow = sum(closes[1:]) / 3
                if position == "cash" and previous_fast <= previous_slow and fast > slow:
                    return "buy"
                if position == "long" and previous_fast >= previous_slow and fast < slow:
                    return "sell"
                return "hold"
            """)
        self.assert_reported_actions(code, [
            ("fresh upward cross", [3, 2, 1, 4], "cash", "buy"),
            ("fresh downward cross", [1, 2, 3, 0.5], "long", "sell"),
            ("already above is not a new cross", [1, 2, 3, 4], "cash", "hold"),
            ("no complete previous slow window", [1, 2, 3], "cash", "hold"),
        ])

    def test_three_close_breakout_reports_hand_labeled_actions(self):
        code = dedent("""\
            def decide(history, position, entry_price):
                if len(history) < 4:
                    return "hold"
                prior = [bar["Close"] for bar in history[-4:-1]]
                close = history[-1]["Close"]
                if position == "cash" and close > max(prior):
                    return "buy"
                if position == "long" and close < min(prior):
                    return "sell"
                return "hold"
            """)
        self.assert_reported_actions(code, [
            ("above prior high", [10, 12, 11, 13], "cash", "buy"),
            ("below prior low", [10, 12, 11, 9], "long", "sell"),
            ("equal high is not a breakout", [10, 12, 11, 12], "cash", "hold"),
            ("fewer than three prior closes", [10, 12, 11], "cash", "hold"),
        ])

    def test_wrong_rules_report_mismatches_for_hand_labeled_hold_cases(self):
        wrong_rules = [
            ("streak buys after only two rises", [10, 11, 12], dedent("""\
                def decide(history, position, entry_price):
                    closes = [bar["Close"] for bar in history]
                    if position == "cash" and len(closes) >= 3 and closes[-3] < closes[-2] < closes[-1]:
                        return "buy"
                    return "hold"
                """)),
            ("crossover buys while already above", [1, 2, 3, 4], dedent("""\
                def decide(history, position, entry_price):
                    closes = [bar["Close"] for bar in history]
                    if len(closes) < 3:
                        return "hold"
                    fast = sum(closes[-2:]) / 2
                    slow = sum(closes[-3:]) / 3
                    if position == "cash" and fast > slow:
                        return "buy"
                    return "hold"
                """)),
            ("breakout buys at an equal high", [10, 12, 11, 12], dedent("""\
                def decide(history, position, entry_price):
                    if len(history) < 4:
                        return "hold"
                    prior = [bar["Close"] for bar in history[-4:-1]]
                    if position == "cash" and history[-1]["Close"] >= max(prior):
                        return "buy"
                    return "hold"
                """)),
        ]
        for name, closes, code in wrong_rules:
            with self.subTest(case=name):
                case = {
                    "bars": [{"date": f"2025-01-{i:02d}", "Open": close, "Close": close}
                             for i, close in enumerate(closes, start=1)],
                    "decision_index": len(closes) - 1,
                    "position": "cash",
                    "expected_action": "hold",
                }
                result = compare_challenge(code, case)
                self.assertEqual(result["expected_action"], "hold")
                self.assertEqual(result["reported_action"], "buy")
                self.assertIs(result["match"], False)

    def test_invalid_actions_fail(self):
        for value in ["'wait'", "None", "True", "['buy']", "{'action': 'buy'}"]:
            with self.subTest(value=value):
                code = f"def decide(history, position, entry_price):\n    return {value}\n"
                with self.assertRaises(RuntimeError):
                    run_challenge(code, self.case)

    def test_actions_inconsistent_with_position_fail(self):
        for action, position, entry_price in [("sell", "cash", None), ("buy", "long", 100.0)]:
            with self.subTest(action=action, position=position):
                case = {**self.case, "position": position, "entry_price": entry_price}
                code = f"def decide(history, position, entry_price):\n    return {action!r}\n"
                with self.assertRaises(RuntimeError):
                    run_challenge(code, case)

    def test_well_formed_report_is_accepted_without_proving_a_return(self):
        code = (
            "import os, sys\nfrom pathlib import Path\n"
            "def decide(history, position, entry_price):\n"
            "    Path(sys.argv[2]).write_text('buy')\n"
            "    os._exit(0)\n"
        )
        # Known limitation: arbitrary Python can report an action without returning.
        self.assertEqual(run_challenge(code, self.case), "buy")

    def test_early_process_exit_without_a_result_fails(self):
        for status in [0, 10, 11, 12]:
            with self.subTest(status=status):
                code = f"import os\ndef decide(history, position, entry_price):\n    os._exit({status})\n"
                with self.assertRaises(RuntimeError):
                    run_challenge(code, self.case)

    def test_crashing_or_invalid_rules_fail(self):
        for code in [
            "raise RuntimeError('Module failed')",
            "def decide(history, position, entry_price):\n    raise RuntimeError('Rule failed')",
            "def decide(history, position, entry_price):\n    raise SystemExit(10)",
            "def decide(history, position, entry_price):\n    raise KeyboardInterrupt",
            "def decide(history, position, entry_price)\n    return 'buy'",
        ]:
            with self.subTest(code=code):
                with self.assertRaises(RuntimeError):
                    run_challenge(code, self.case)

    def test_any_extra_output_fails_including_native_writes_and_whitespace(self):
        quiet_rule = "def decide(history, position, entry_price):\n    return 'buy'\n"
        codes = ["print('module output')\n" + quiet_rule]
        for output in [
            "print('extra')", "print('   ')", "print('x' * (128 * 1024))",
            "import sys; sys.stderr.write('extra')",
            "import os; os.write(1, b'extra')", "import os; os.write(2, b'extra')",
            "import os; fd = os.open(f'/proc/{os.getppid()}/fd/1', os.O_WRONLY); os.write(fd, b'extra\\n'); os.close(fd)",
            "import os; os.write(1, b'{\"case_id\":\"rule_challenge\",\"action\":\"buy\"}\\n')",
        ]:
            codes.append(f"def decide(history, position, entry_price):\n    {output}\n    return 'buy'\n")
        for code in codes:
            with self.subTest(code=code):
                with self.assertRaises(RuntimeError):
                    run_challenge(code, self.case)


if __name__ == "__main__":
    unittest.main()
