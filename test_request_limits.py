"""Public request limits, using fake OpenAI, price-data, and Docker calls."""

import os
import runpy
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pandas as pd

import request_limits
import web_app


CODE = "def decide(history, position, entry_price):\n    return 'hold'\n"
RANGE = {"ticker": "SPY", "start_date": "2025-01-01", "end_date": "2025-04-01"}
GENERATE = ("/api/generate", {"idea": "Buy a breakout."})
CHECK = ("/api/check-rule", {"code": CODE, "case": {
    "bars": [{"date": "2025-01-02", "Open": 100, "Close": 101}],
    "decision_index": 0, "position": "cash", "expected_action": "hold",
}})
HISTORY = ("/api/run-rule-history", {**RANGE, "code": CODE, "starting_cash": 1200})
SMA = ("/api/backtest-sma", {**RANGE, "fast": 5, "slow": 20})
EXAMPLE = ("/api/backtest-example", {**RANGE, "example_strategy": "reviewed_sma_5_20"})


class RequestLimitTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"OPENAI_API_KEY": "fake-key-for-tests"}, clear=True))
        self.enterContext(patch("web_app.load_dotenv"))
        self.enterContext(patch("web_app.OpenAI"))
        self.generate = self.enterContext(patch("web_app.request_strategy", return_value=SimpleNamespace(
            status="completed",
            output_text=f"## Brief\nBuy.\n## Explanation\nHold otherwise.\n## Code\n```python\n{CODE}```",
        )))
        self.check = self.enterContext(patch("rule_challenge.compare_challenge", return_value={"match": True}))
        self.download = self.enterContext(patch(
            "web_app.backtest.download_daily_prices",
            return_value=pd.DataFrame({"Open": [100], "Close": [101]}, index=pd.to_datetime(["2025-01-02"])),
        ))
        self.history = self.enterContext(patch("web_app.run_rule_history", return_value={"daily": [], "trades": []}))
        self.backtest = self.enterContext(patch("backtest.run_backtest", return_value={"summary": {"trades": 1}}))
        for limit in (request_limits.generation, request_limits.rule_checks, request_limits.historical_runs):
            limit.starts.clear()
            self.addCleanup(limit.starts.clear)
        self.routes = [
            (GENERATE, request_limits.generation, self.generate),
            (CHECK, request_limits.rule_checks, self.check),
            (HISTORY, request_limits.historical_runs, self.history),
            (SMA, request_limits.historical_runs, self.backtest),
            (EXAMPLE, request_limits.historical_runs, self.backtest),
        ]

    def post(self, route, address="203.0.113.1", app=web_app.app, **headers):
        path, payload = route
        return app.test_client().post(
            path, json=payload, headers=headers, environ_overrides={"REMOTE_ADDR": address})

    def assert_limited(self, response, message):
        self.assertEqual(response.status_code, 429)
        self.assertIn(message, response.get_json()["error"])
        self.assertGreater(int(response.headers["Retry-After"]), 0)

    def test_each_costly_route_stops_one_client_without_blocking_another(self):
        for route, limit, work in self.routes:
            with self.subTest(route=route[0]), patch.object(limit, "per_client", 1):
                limit.starts.clear()
                work.reset_mock()
                self.assertEqual(self.post(route).status_code, 200)
                self.assert_limited(self.post(route), "Hourly request limit")
                self.assertEqual(work.call_count, 1)
                self.assertEqual(self.post(route, "203.0.113.2").status_code, 200)

    def test_changing_address_cannot_exceed_the_overall_limit(self):
        for route, limit, work in self.routes:
            with self.subTest(route=route[0]), patch.object(limit, "overall", 2):
                limit.starts.clear()
                work.reset_mock()
                for host in (1, 2):
                    self.assertEqual(self.post(route, f"203.0.113.{host}").status_code, 200)
                self.assert_limited(self.post(route, "203.0.113.3"), "Hourly request limit")
                self.assertEqual(work.call_count, 2)

    def test_allowance_returns_after_an_hour(self):
        with patch.object(request_limits.generation, "per_client", 1), \
             patch("request_limits.time.monotonic", return_value=1000.0) as clock:
            self.assertEqual(self.post(GENERATE).status_code, 200)
            clock.return_value += 3599
            response = self.post(GENERATE)
            self.assert_limited(response, "Hourly request limit")
            self.assertEqual(response.headers["Retry-After"], "1")
            clock.return_value += 1
            self.assertEqual(self.post(GENERATE).status_code, 200)

    def test_invalid_requests_do_not_use_the_allowance(self):
        for path in (GENERATE[0], CHECK[0], HISTORY[0], SMA[0], EXAMPLE[0]):
            self.assertEqual(self.post((path, {})).status_code, 400)
        for _, limit, _ in self.routes:
            self.assertFalse(limit.starts)

    def test_all_docker_routes_share_two_simultaneous_runs(self):
        release = threading.Event()
        self.addCleanup(release.set)
        started = threading.Semaphore(0)

        def hold(*args, **kwargs):
            started.release()
            self.assertTrue(release.wait(10))
            return {"daily": [], "trades": []}

        self.check.side_effect = self.history.side_effect = hold
        with ThreadPoolExecutor(2) as pool:
            running = [pool.submit(self.post, route) for route in (CHECK, HISTORY)]
            try:
                for _ in running:
                    self.assertTrue(started.acquire(timeout=10))
                self.download.reset_mock()
                for number, route in enumerate((CHECK, HISTORY, SMA, EXAMPLE), 10):
                    with self.subTest(route=route[0]):
                        self.assert_limited(self.post(route, f"203.0.113.{number}"), "busy")
                self.assertEqual((self.check.call_count, self.history.call_count), (1, 1))
                self.backtest.assert_not_called()
                self.download.assert_not_called()
                # Busy rejections cost no allowance, and generation has its own slots.
                self.assertEqual(len(request_limits.rule_checks.starts), 1)
                self.assertEqual(len(request_limits.historical_runs.starts), 1)
                self.assertEqual(self.post(GENERATE).status_code, 200)
            finally:
                release.set()
            self.assertEqual([future.result(10).status_code for future in running], [200, 200])
        self.assertEqual(self.post(SMA).status_code, 200)

    def test_failed_or_rate_limited_requests_release_their_slot(self):
        for route, limit, work in self.routes[1:]:
            with self.subTest(route=route[0]), patch.object(limit, "per_client", 4):
                limit.starts.clear()
                work.side_effect = RuntimeError("Docker failed")
                statuses = [self.post(route).status_code for _ in range(8)]
                self.assertEqual(statuses, [503] * 4 + [429] * 4)
                work.side_effect = None
                self.assertEqual(self.post(route, "203.0.113.2").status_code, 200)

    def test_forwarded_address_is_used_only_behind_the_configured_proxy(self):
        with patch.dict(os.environ, {"REPLAY_BEHIND_PROXY": "1"}):
            proxied = runpy.run_path(str(Path(web_app.__file__)), run_name="proxied_web_app")["app"]
        for app, expected in [(web_app.app, "127.0.0.1"), (proxied, "198.51.100.7")]:
            with self.subTest(expected=expected):
                request_limits.rule_checks.starts.clear()
                # The proxy's own entry is last; anything before it came from the visitor.
                response = self.post(CHECK, "127.0.0.1", app, **{"X-Forwarded-For": "192.0.2.9, 198.51.100.7"})
                self.assertEqual(response.status_code, 200)
                self.assertEqual(request_limits.rule_checks.starts[-1][1], expected)

    def test_oversized_idea_is_rejected_before_openai(self):
        self.assertEqual(self.post(("/api/generate", {"idea": "x" * 10_000})).status_code, 200)
        self.generate.reset_mock()
        response = self.post(("/api/generate", {"idea": "x" * 10_001}))
        self.assertEqual(response.status_code, 400)
        self.assertIn("10,000 characters", response.get_json()["error"])
        self.generate.assert_not_called()

    def test_oversized_bodies_are_rejected_before_costly_work(self):
        for route, work in ((GENERATE, self.generate), (SMA, self.backtest),
                            (EXAMPLE, self.backtest)):
            with self.subTest(route=route[0]):
                work.reset_mock()
                response = self.post((route[0], {**route[1], "padding": "x" * (256 * 1024)}))
                self.assertEqual(response.status_code, 413)
                self.assertIn("256 KiB", response.get_json()["error"])
                work.assert_not_called()


if __name__ == "__main__":
    unittest.main()
