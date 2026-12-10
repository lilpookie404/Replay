"""Docker integration tests for sequential decisions and host accounting."""

import subprocess
import unittest
from textwrap import dedent
from unittest.mock import Mock
from unittest.mock import patch

from rule_stream_runner import run_rule_history


BARS = [
    {"date": "2025-01-01", "Open": 100, "Close": 100},
    {"date": "2025-01-02", "Open": 100, "Close": 110},
    {"date": "2025-01-03", "Open": 120, "Close": 125},
    {"date": "2025-01-04", "Open": 130, "Close": 120},
    {"date": "2025-01-05", "Open": 115, "Close": 120},
]


class RuleStreamRunnerTests(unittest.TestCase):
    def test_docker_stream_accounts_the_five_day_example(self):
        code = dedent("""\
            def decide(history, position, entry_price):
                bar = history[-1]
                if position == 'cash' and bar['Close'] > bar['Open']:
                    return 'buy'
                if position == 'long' and bar['Close'] < bar['Open']:
                    return 'sell'
                return 'hold'
            """)

        result = run_rule_history(code, BARS, 1200)

        self.assertEqual([trade["shares"] for trade in result["trades"]], [10, 10])
        self.assertEqual([trade["price"] for trade in result["trades"]], [120, 115])
        self.assertEqual(result["daily"][-1], {
            "date": "2025-01-05", "cash": 1150, "shares": 0, "equity": 1150,
        })
        self.assertEqual(len(result["trades"]), 2)

    def test_failed_or_forged_response_fails_and_removes_container(self):
        completed = subprocess.CompletedProcess([], 0)
        with patch("rule_stream_runner.read_action", side_effect=RuntimeError("forged")), \
             patch("rule_stream_runner.image_id", return_value="image"), \
             patch("rule_stream_runner.subprocess.Popen") as popen, \
             patch("rule_stream_runner.subprocess.run", return_value=completed) as run:
            process = popen.return_value
            process.stdin = Mock()
            process.poll.return_value = 0
            with self.assertRaises(RuntimeError):
                run_rule_history("def decide(history, position, entry_price): return 'hold'", BARS[:1], 1200)
            run.assert_called_once()
            self.assertIn("rm", run.call_args.args[0])

    def test_container_removal_failure_is_reported(self):
        with patch("rule_stream_runner.read_action", return_value="hold"), \
             patch("rule_stream_runner.image_id", return_value="image"), \
             patch("rule_stream_runner.subprocess.Popen") as popen, \
             patch("rule_stream_runner.subprocess.run",
                   return_value=subprocess.CompletedProcess([], 1, "", "daemon error")):
            process = popen.return_value
            process.stdin = Mock()
            process.poll.return_value = None
            process.communicate.return_value = (b"", b"")
            with self.assertRaisesRegex(RuntimeError, "remove"):
                run_rule_history("def decide(history, position, entry_price): return 'hold'", BARS[:1], 1200)
            process.kill.assert_called_once()
            self.assertEqual(process.communicate.call_count, 2)

    def test_early_client_exit_with_broken_stdin_still_removes_container(self):
        with patch("rule_stream_runner.read_action", side_effect=RuntimeError("client exited")), \
             patch("rule_stream_runner.image_id", return_value="image"), \
             patch("rule_stream_runner.subprocess.Popen") as popen, \
             patch("rule_stream_runner.subprocess.run", return_value=subprocess.CompletedProcess([], 0)) as run:
            process = popen.return_value
            process.stdin = Mock()
            process.stdin.closed = False
            process.stdin.close.side_effect = BrokenPipeError("client already exited")
            process.poll.return_value = 0
            with self.assertRaisesRegex(RuntimeError, "client exited"):
                run_rule_history("def decide(history, position, entry_price): return 'hold'", BARS[:1], 1200)
            run.assert_called_once()

    def test_real_docker_early_stop_cleans_up_and_returns_no_partial_report(self):
        code = dedent("""\
            def decide(history, position, entry_price):
                if len(history) == 2:
                    raise RuntimeError('stop early')
                return 'hold'
            """)
        with self.assertRaises(RuntimeError):
            run_rule_history(code, BARS[:2], 1200)


if __name__ == "__main__":
    unittest.main()
