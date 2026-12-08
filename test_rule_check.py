"""Real Docker tests: require the existing sandbox image; no host fallback."""

import unittest

from rule_challenge import run_challenge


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
