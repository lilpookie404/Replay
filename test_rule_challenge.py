import hashlib
import json
import subprocess
import unittest
from copy import deepcopy
from datetime import date, timedelta
from pathlib import Path
from unittest.mock import patch

import rule_challenge
from rule_challenge import prepare_challenge_input


class ChallengeInputTests(unittest.TestCase):
    def setUp(self):
        self.case = {
            "bars": [
                {"date": "2025-01-02", "Open": 100.0, "Close": 101.0},
                {"date": "2025-01-03", "Open": 102.0, "Close": 103.0},
                {"date": "2025-01-06", "Open": 104.0, "Close": 105.0},
            ],
            "decision_index": 1,
            "position": "cash",
            "expected_action": "buy",
        }

    def test_valid_case_prepares_only_history_and_position_inputs(self):
        original = deepcopy(self.case)

        prepared = prepare_challenge_input(self.case)

        self.assertEqual(prepared, {
            "history": [
                {"date": "2025-01-02", "Open": 100.0, "Close": 101.0},
                {"date": "2025-01-03", "Open": 102.0, "Close": 103.0},
            ],
            "position": "cash",
            "entry_price": None,
        })
        self.assertEqual(self.case, original)
        self.assertNotIn("expected_action", json.dumps(prepared))
        self.assertNotIn("buy", json.dumps(prepared))
        self.assertNotIn("2025-01-06", json.dumps(prepared))

    def test_long_position_preserves_its_entry_price(self):
        self.case.update(position="long", entry_price=99.5, expected_action="sell")

        prepared = prepare_challenge_input(self.case)

        self.assertEqual(prepared["position"], "long")
        self.assertEqual(prepared["entry_price"], 99.5)
        self.assertEqual(set(prepared), {"history", "position", "entry_price"})

    def test_cash_accepts_an_explicit_null_entry_price(self):
        self.case["entry_price"] = None
        self.assertIsNone(prepare_challenge_input(self.case)["entry_price"])

    def test_valid_position_actions_keep_the_expected_action_private(self):
        for position, entry_price, action in [
            ("cash", None, "buy"), ("cash", None, "hold"),
            ("long", 99.5, "sell"), ("long", 99.5, "hold"),
        ]:
            with self.subTest(position=position, action=action):
                self.case.update(position=position, entry_price=entry_price, expected_action=action)
                prepared = prepare_challenge_input(self.case)
                self.assertNotIn(action, json.dumps(prepared))

    def test_impossible_position_actions_are_rejected(self):
        for position, entry_price, action in [("cash", None, "sell"), ("long", 99.5, "buy")]:
            with self.subTest(position=position, action=action):
                self.case.update(position=position, entry_price=entry_price, expected_action=action)
                with self.assertRaisesRegex(ValueError, "expected_action.*position"):
                    prepare_challenge_input(self.case)

    def test_history_includes_the_decision_bar_and_no_later_bars(self):
        for index, length in [(0, 1), (1, 2), (2, 3)]:
            with self.subTest(index=index):
                self.case["decision_index"] = index
                history = prepare_challenge_input(self.case)["history"]
                self.assertEqual(len(history), length)
                self.assertEqual(history[-1], self.case["bars"][index])

    def test_prepared_history_has_no_mutable_alias_to_the_original_case(self):
        prepared = prepare_challenge_input(self.case)
        self.case["bars"][0]["Open"] = 999.0
        self.case["bars"].append({"date": "2025-01-07", "Open": 1.0, "Close": 2.0})

        self.assertEqual(prepared["history"][0]["Open"], 100.0)
        self.assertEqual(len(prepared["history"]), 2)
        prepared["history"][1]["Close"] = 0.0
        self.assertEqual(self.case["bars"][1]["Close"], 103.0)

    def test_case_requires_the_expected_fields_and_rejects_extras(self):
        for value in [None, [], "case", 42]:
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    prepare_challenge_input(value)
        for field in self.case:
            with self.subTest(missing=field):
                case = {key: value for key, value in self.case.items() if key != field}
                with self.assertRaises(ValueError):
                    prepare_challenge_input(case)
        with self.assertRaises(ValueError):
            prepare_challenge_input({**self.case, "answer": "buy"})

    def test_bars_must_be_a_nonempty_list_of_exact_bar_objects(self):
        for bars in [None, [], {}, "bars", tuple(self.case["bars"])]:
            with self.subTest(bars=bars):
                with self.assertRaises(ValueError):
                    prepare_challenge_input({**self.case, "bars": bars})
        for bar in [
            None, [], {},
            {"date": "2025-01-02", "Open": 100.0},
            {"date": "2025-01-02", "Close": 101.0},
            {"Open": 100.0, "Close": 101.0},
            {**self.case["bars"][0], "expected_action": "buy"},
        ]:
            with self.subTest(bar=bar):
                case = deepcopy(self.case)
                case["bars"][0] = bar
                with self.assertRaises(ValueError):
                    prepare_challenge_input(case)

    def test_invalid_or_noncanonical_dates_are_rejected(self):
        for value in [
            "2025-02-30", "20250102", "2025-W01-4", "2025-1-2",
            "2025-01-02T00:00:00", "0000-01-02", "", None, 20250102,
        ]:
            with self.subTest(value=value):
                case = deepcopy(self.case)
                case["bars"][0]["date"] = value
                with self.assertRaisesRegex(ValueError, "date"):
                    prepare_challenge_input(case)

    def test_duplicate_or_unsorted_bars_are_rejected(self):
        for value in ["2025-01-02", "2025-01-01"]:
            with self.subTest(value=value):
                case = deepcopy(self.case)
                case["bars"][1]["date"] = value
                with self.assertRaisesRegex(ValueError, "ordered"):
                    prepare_challenge_input(case)

    def test_prices_must_be_positive_finite_numbers_without_coercion(self):
        for field in ["Open", "Close"]:
            for value in [
                0, -1, float("nan"), float("inf"), -float("inf"),
                True, False, "100", None, [], {}, 1 + 2j, 10 ** 1000,
            ]:
                with self.subTest(field=field, value=value):
                    case = deepcopy(self.case)
                    case["bars"][0][field] = value
                    with self.assertRaisesRegex(ValueError, "price"):
                        prepare_challenge_input(case)

    def test_decision_index_must_be_a_real_integer_within_the_bars(self):
        for value in [-1, 3, True, False, 1.0, "1", None, [], {}]:
            with self.subTest(value=value):
                with self.assertRaisesRegex(ValueError, "decision_index"):
                    prepare_challenge_input({**self.case, "decision_index": value})

    def test_position_and_entry_price_must_be_consistent(self):
        for position in [None, True, "flat", "Long", [], {}]:
            with self.subTest(position=position):
                with self.assertRaisesRegex(ValueError, "position"):
                    prepare_challenge_input({**self.case, "position": position})
        with self.assertRaisesRegex(ValueError, "entry_price"):
            prepare_challenge_input({**self.case, "position": "long"})
        for position, value in [
            ("cash", 100.0), ("cash", 0), ("cash", False),
            ("long", None), ("long", 0), ("long", -1), ("long", True),
            ("long", "100"), ("long", float("nan")), ("long", float("inf")),
            ("long", 10 ** 1000),
        ]:
            with self.subTest(position=position, entry_price=value):
                case = {**self.case, "position": position, "entry_price": value}
                with self.assertRaisesRegex(ValueError, "entry_price"):
                    prepare_challenge_input(case)

    def test_invalid_expected_actions_are_rejected(self):
        for value in ["BUY", "wait", "", None, 1, True, [], {}]:
            with self.subTest(value=value):
                with self.assertRaisesRegex(ValueError, "expected_action"):
                    prepare_challenge_input({**self.case, "expected_action": value})

    def test_bar_count_limit_accepts_365_and_rejects_366_even_when_trimmed(self):
        bars = [
            {"date": (date(2025, 1, 1) + timedelta(days=i)).isoformat(), "Open": 100, "Close": 101}
            for i in range(366)
        ]
        case = {**self.case, "bars": bars[:365], "decision_index": 0}
        self.assertEqual(len(prepare_challenge_input(case)["history"]), 1)
        case["bars"] = bars
        with self.assertRaisesRegex(ValueError, "365"):
            prepare_challenge_input(case)

    def test_oversized_serialized_case_is_rejected_even_below_the_bar_limit(self):
        case = {**self.case, "bars": [
            {"date": (date(2025, 1, 1) + timedelta(days=i)).isoformat(),
             "Open": 10 ** 200, "Close": 10 ** 200}
            for i in range(200)
        ]}
        with self.assertRaisesRegex(ValueError, "64 KiB"):
            prepare_challenge_input(case)

    def test_invalid_future_bars_are_rejected_instead_of_silently_trimmed_away(self):
        self.case["decision_index"] = 0
        self.case["bars"][-1]["Close"] = float("nan")
        with self.assertRaisesRegex(ValueError, "price"):
            prepare_challenge_input(self.case)

    def test_runner_stages_only_prepared_input_code_and_worker(self):
        staged = []
        code = "raise RuntimeError('Never execute this on the host')"
        self.case["expected_action"] = "hold"

        def execute(image, inputs):
            staged.append(inputs)
            self.assertEqual(image, "sha256:test")
            self.assertEqual({path.name for path in inputs.iterdir()}, {"input.json", "rule.py", "check.py"})
            self.assertEqual(json.loads((inputs / "input.json").read_text()), {
                "history": self.case["bars"][:2], "position": "cash", "entry_price": None,
            })
            self.assertEqual((inputs / "rule.py").read_text(), code)
            self.assertEqual((inputs / "check.py").read_bytes(), Path("numeric_eval/rule_check.py").read_bytes())
            self.assertTrue(all(path.stat().st_mode & 0o777 == 0o444 for path in inputs.iterdir()))
            return "buy"

        with patch("rule_challenge.image_id", return_value="sha256:test"):
            with patch("rule_challenge._run_rule_container", side_effect=execute):
                self.assertEqual(rule_challenge.run_challenge(code, self.case), "buy")
        self.assertFalse(staged[0].exists())

    def test_runner_rejects_invalid_inputs_before_docker(self):
        with patch("rule_challenge.image_id") as image:
            with patch("rule_challenge._run_rule_container") as sandbox:
                with self.assertRaises(ValueError):
                    rule_challenge.run_challenge("def decide(:", {**self.case, "expected_action": "sell"})
                for code in [None, "", " \t", 123, "x" * (64 * 1024 + 1), "€" * (64 * 1024 // 3 + 1)]:
                    with self.subTest(code_type=type(code).__name__):
                        with self.assertRaisesRegex(ValueError, "code"):
                            rule_challenge.run_challenge(code, self.case)
                image.assert_not_called()
                sandbox.assert_not_called()

    def test_runner_rejects_impossible_actions_against_original_position(self):
        for action, position, entry_price in [("sell", "cash", None), ("buy", "long", 100.0)]:
            with self.subTest(action=action, position=position):
                case = {**self.case, "position": position, "entry_price": entry_price,
                        "expected_action": "hold"}
                with patch("rule_challenge.image_id", return_value="sha256:test"):
                    with patch("rule_challenge._run_rule_container", return_value=action):
                        with self.assertRaisesRegex(RuntimeError, "starting position"):
                            rule_challenge.run_challenge("raise RuntimeError('Never run on host')", case)

    def test_missing_docker_fails_without_host_execution(self):
        with patch("rule_challenge.image_id", side_effect=FileNotFoundError("Docker unavailable")):
            with patch("rule_challenge._run_rule_container") as sandbox:
                with self.assertRaises(FileNotFoundError):
                    rule_challenge.run_challenge("raise RuntimeError('Never run on host')", self.case)
                sandbox.assert_not_called()

    def test_runner_rejects_missing_or_invalid_action_exit_codes_and_cleans_up(self):
        completed = subprocess.CompletedProcess([], 0, stdout="")
        for status in ["", "0", "1", "137", "10\njunk"]:
            with self.subTest(status=status):
                outputs = [completed, subprocess.CompletedProcess([], 0, stdout=status),
                           subprocess.CompletedProcess([], 0, stdout=b""), completed]
                with patch("rule_challenge.subprocess.run", side_effect=outputs) as command:
                    with self.assertRaisesRegex(RuntimeError, "failed"):
                        rule_challenge._run_rule_container("sha256:test", Path("/tmp/inputs"))
                    self.assertEqual(command.call_args.args[0][:3], ["docker", "rm", "--force"])
                    self.assertTrue(all(call.args[0][0] == "docker" for call in command.call_args_list))

    def test_output_cannot_replace_an_action_even_with_a_valid_exit_code(self):
        completed = subprocess.CompletedProcess([], 0, stdout="")
        for output in [b"extra", b" \n", b"\xff", b'{"action":"buy"}\n']:
            with self.subTest(output=output):
                outputs = [completed, subprocess.CompletedProcess([], 0, stdout="10\n"),
                           subprocess.CompletedProcess([], 0, stdout=output), completed]
                with patch("rule_challenge.subprocess.run", side_effect=outputs):
                    with self.assertRaisesRegex(RuntimeError, "extra output"):
                        rule_challenge._run_rule_container("sha256:test", Path("/tmp/inputs"))

    def test_timeout_cleans_up_without_host_execution(self):
        completed = subprocess.CompletedProcess([], 0, stdout="")
        timeout = subprocess.TimeoutExpired(["docker", "wait"], 30)
        with patch("rule_challenge.subprocess.run", side_effect=[completed, timeout, completed]) as command:
            with self.assertRaises(subprocess.TimeoutExpired):
                rule_challenge._run_rule_container("sha256:test", Path("/tmp/inputs"))
            self.assertEqual(command.call_args.args[0][:3], ["docker", "rm", "--force"])
            self.assertTrue(all(call.args[0][0] == "docker" for call in command.call_args_list))

    def test_cleanup_failure_is_not_accepted_as_success(self):
        completed = subprocess.CompletedProcess([], 0, stdout="")
        failure = subprocess.CalledProcessError(1, ["docker", "rm"])
        outputs = [completed, subprocess.CompletedProcess([], 0, stdout="10\n"),
                   subprocess.CompletedProcess([], 0, stdout=b""), failure]
        with patch("rule_challenge.subprocess.run", side_effect=outputs):
            with self.assertRaises(subprocess.CalledProcessError):
                rule_challenge._run_rule_container("sha256:test", Path("/tmp/inputs"))

    def test_comparison_reports_match_and_mismatch_without_staging_the_label(self):
        code = "# café\r\ndef decide(history, position, entry_price):\r\n    return 'buy'\r\n"
        for reported_action in ["buy", "hold"]:
            with self.subTest(reported_action=reported_action):
                tested_bytes = []
                staged_paths = []

                def execute(image, inputs):
                    staged_paths.append(inputs)
                    payload = (inputs / "input.json").read_text()
                    self.assertEqual(json.loads(payload), {
                        "history": self.case["bars"][:2], "position": "cash", "entry_price": None,
                    })
                    self.assertNotIn("expected_action", payload)
                    self.assertNotIn(self.case["expected_action"], payload)
                    tested_bytes.append((inputs / "rule.py").read_bytes())
                    return reported_action

                with patch("rule_challenge.image_id", return_value="sha256:test"):
                    with patch("rule_challenge._run_rule_container", side_effect=execute):
                        result = rule_challenge.compare_challenge(code, self.case)

                self.assertFalse(staged_paths[0].exists())
                self.assertEqual(tested_bytes, [code.encode("utf-8")])
                self.assertEqual(result, {
                    "expected_action": "buy",
                    "reported_action": reported_action,
                    "match": reported_action == "buy",
                    "decision_date": "2025-01-03",
                    "code_sha256": hashlib.sha256(tested_bytes[0]).hexdigest(),
                })
                self.assertIs(type(result["match"]), bool)

    def test_comparison_propagates_docker_failure_without_a_result(self):
        failures = [RuntimeError("Rule execution failed."),
                    subprocess.TimeoutExpired(["docker", "wait"], 30)]
        for failure in failures:
            with self.subTest(failure=type(failure).__name__):
                result = None
                with patch("rule_challenge.image_id", return_value="sha256:test"):
                    with patch("rule_challenge._run_rule_container", side_effect=failure):
                        with self.assertRaises(type(failure)):
                            result = rule_challenge.compare_challenge("raise RuntimeError('Docker only')", self.case)
                self.assertIsNone(result)


if __name__ == "__main__":
    unittest.main()
