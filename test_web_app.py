import hashlib
import os
import subprocess
import unittest
from copy import deepcopy
from datetime import date, timedelta
from html.parser import HTMLParser
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import pandas as pd

from openai import OpenAIError

import request_limits
import web_app


DECIDE_CODE = (
    "def decide(history, position, entry_price):\n"
    "    return 'hold'\n"
    "raise RuntimeError('Generated code was executed')"
)


class WebAppTests(unittest.TestCase):
    def setUp(self):
        request_limits.generation.starts.clear()
        self.enterContext(
            patch.dict(os.environ, {"OPENAI_API_KEY": "fake-key-for-tests"}, clear=True)
        )
        self.load_dotenv = self.enterContext(patch("web_app.load_dotenv"))
        self.openai = self.enterContext(patch("web_app.OpenAI"))
        self.request = self.openai.return_value.__enter__.return_value.responses.create
        self.client = web_app.app.test_client()

    def test_valid_idea_returns_validated_text_without_executing_code(self):
        text = (
            "## Brief\nBuy the 5/20 crossover and sell the reverse crossover.\n"
            "## Explanation\nCompare full 5-day and 20-day SMAs; fill on the next Open.\n"
            "## Code\n"
            f"```python\n{DECIDE_CODE}\n```"
        )
        self.request.return_value = SimpleNamespace(status="completed", output_text=text)

        response = self.client.post("/api/generate", json={"idea": "  Buy the 5/20 SMA crossover.  "})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {
            "text": text,
            "brief": "Buy the 5/20 crossover and sell the reverse crossover.",
            "explanation": "Compare full 5-day and 20-day SMAs; fill on the next Open.",
            "code": DECIDE_CODE,
        })
        self.assertEqual(self.request.call_args.kwargs["input"], "Buy the 5/20 SMA crossover.")
        self.openai.assert_called_once_with(
            api_key="fake-key-for-tests", max_retries=0, timeout=120.0
        )
        self.load_dotenv.assert_called_once_with(Path(web_app.__file__).with_name(".env"))

    def test_unsupported_idea_returns_sections_without_executing_code(self):
        text = (
            "## Brief\nBuy when RSI falls below 30.\n"
            "## Explanation\nSell above RSI 70. The fixed SMA backtest does not support this idea.\n"
            f"## Code\n```python\n{DECIDE_CODE}\n```"
        )
        self.request.return_value = SimpleNamespace(status="completed", output_text=text)

        response = self.client.post("/api/generate", json={"idea": "Buy below RSI 30, sell above 70."})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {
            "text": text,
            "brief": "Buy when RSI falls below 30.",
            "explanation": "Sell above RSI 70. The fixed SMA backtest does not support this idea.",
            "code": DECIDE_CODE,
        })

    def test_wrong_model_classification_does_not_authorize_a_backtest(self):
        text = (
            "## Brief\nBuy below RSI 30.\n"
            "## Explanation\nSell above RSI 70.\n"
            f"## Code\n```python\n{DECIDE_CODE}\n```\n"
            "## Backtest specification\n```json\n"
            '{"type":"sma_crossover","fast":5,"slow":20}\n```'
        )
        self.request.return_value = SimpleNamespace(status="completed", output_text=text)
        response = self.client.post("/api/generate", json={"idea": "Buy below RSI 30."})

        self.assertEqual(response.status_code, 200)
        self.assertEqual(set(response.get_json()), {"text", "brief", "explanation", "code"})
        self.assertEqual(response.get_json()["brief"], "Buy below RSI 30.")
        self.assertEqual(response.get_json()["code"], DECIDE_CODE)

    def test_page_renders_disabled_synthetic_challenge_and_preserves_sma_controls(self):
        class Controls(HTMLParser):
            def __init__(self):
                super().__init__()
                self.by_id = {}
                self.labels = {}
                self.label_for = None

            def handle_starttag(self, tag, attrs):
                attrs = dict(attrs)
                if "id" in attrs:
                    self.by_id[attrs["id"]] = attrs
                if tag == "label":
                    self.label_for = attrs.get("for")

            def handle_data(self, data):
                if self.label_for:
                    self.labels[self.label_for] = self.labels.get(self.label_for, "") + data

            def handle_endtag(self, tag):
                if tag == "label":
                    self.label_for = None

        response = self.client.get("/")
        page = Controls()
        html = response.get_data(as_text=True)
        page.feed(html)
        self.assertEqual(response.status_code, 200)
        self.assertIn("Synthetic rule challenge", html)
        self.assertIn("Synthetic daily bars", html)
        self.assertLess(html.index('id="code-output"'), html.index('id="rule-challenge"'))
        self.assertLess(html.index('id="rule-challenge"'), html.index('id="backtest-title"'))
        self.assertEqual(page.by_id["challenge-form"]["role"], "form")
        self.assertEqual(page.by_id["export-challenge-cases"]["type"], "button")
        self.assertEqual(page.by_id["import-challenge-cases"]["type"], "file")
        self.assertEqual(page.by_id["import-challenge-cases"]["accept"], ".json,application/json")
        self.assertIn("including trading idea text", html)
        self.assertEqual(page.by_id["challenge-bars-list"]["tabindex"], "0")
        self.assertIn("Add bar", html)
        self.assertIn("Remove last bar", html)
        self.assertIn("1 to 365 bars", html)
        self.assertIn("3 of 365 bars", html)
        for control in ["add-challenge-bar", "remove-challenge-bar"]:
            self.assertEqual(page.by_id[control]["type"], "button")
        self.assertNotIn("challenge-bar-4-date", page.by_id)
        for bar in range(1, 4):
            for field, label, kind in [("date", "Date", "date"), ("open", "Open", "number"),
                                       ("close", "Close", "number")]:
                control = f"challenge-bar-{bar}-{field}"
                self.assertEqual(page.labels[control], label)
                self.assertEqual(page.by_id[control]["type"], kind)
                self.assertNotIn("disabled", page.by_id[control])
                self.assertNotIn("readonly", page.by_id[control])
        for control, label in [
            ("challenge-decision-day", "Decision day"), ("challenge-position", "Starting position"),
            ("challenge-entry-price", "Entry price (long only)"), ("challenge-expected-action", "Expected action"),
        ]:
            self.assertEqual(page.labels[control], label)
        self.assertIn("Check generated rule", html)
        self.assertIn("disabled", page.by_id["check-generated-rule"])
        self.assertEqual(page.by_id["check-generated-rule"]["type"], "button")
        self.assertEqual(page.by_id["challenge-result"]["role"], "status")
        self.assertEqual(page.by_id["challenge-error"]["role"], "alert")
        self.assertIn("A match covers this synthetic case only", html)
        self.assertNotIn("example-strategy", page.by_id)
        self.assertNotIn("run-example-backtest", page.by_id)
        for control in ["ticker", "start-date", "end-date"]:
            self.assertIn(control, page.by_id)
        self.assertEqual(page.by_id["fast-sma"]["type"], "number")
        self.assertEqual(page.by_id["slow-sma"]["type"], "number")
        self.assertNotIn("disabled", page.by_id["run-chosen-sma"])
        self.assertIn("disabled", page.by_id["run-rule-history"])
        self.assertEqual(page.by_id["run-rule-history"]["type"], "button")
        self.assertEqual(page.by_id["history-status"]["role"], "status")
        self.assertEqual(page.by_id["history-error"]["role"], "alert")
        self.assertIn("hidden", page.by_id["history-equity-chart"])
        self.assertLess(html.index("generate.js"), html.index("history.js"))
        self.assertIn("Up to 365 daily bars", html)
        self.assertIn("Final-day signals have no next bar to fill", html)
        self.assertIn("does not backtest arbitrary generated ideas or execute generated code", response.get_data(as_text=True))
        self.assertIn("example-error-dialog", page.by_id)
        self.assertIn('method="dialog"', response.get_data(as_text=True))
        self.openai.assert_not_called()

    def test_empty_missing_or_non_text_idea_is_rejected_before_loading_secrets(self):
        for payload in [{"idea": "  "}, {}, {"idea": None}, {"idea": 12}, [], "idea"]:
            with self.subTest(payload=payload):
                response = self.client.post("/api/generate", json=payload)
                self.assertEqual(response.status_code, 400)
                self.assertIn("idea", response.get_json()["error"].lower())
        self.load_dotenv.assert_not_called()
        self.openai.assert_not_called()

    def test_malformed_or_non_json_body_returns_json_error(self):
        for body, content_type in [("{", "application/json"), ("idea=Buy", "text/plain")]:
            with self.subTest(body=body):
                response = self.client.post(
                    "/api/generate", data=body, content_type=content_type
                )
                self.assertEqual(response.status_code, 400)
                self.assertIn("error", response.get_json())
        self.openai.assert_not_called()

    def test_missing_key_returns_error_without_calling_openai(self):
        os.environ["OPENAI_API_KEY"] = "  "
        response = self.client.post("/api/generate", json={"idea": "Buy a breakout."})

        self.assertEqual(response.status_code, 503)
        self.assertIn("OPENAI_API_KEY", response.get_json()["error"])
        self.openai.assert_not_called()

    def test_unreadable_env_returns_clear_error(self):
        self.load_dotenv.side_effect = OSError("private filesystem details")
        response = self.client.post("/api/generate", json={"idea": "Buy a breakout."})

        self.assertEqual(response.status_code, 500)
        self.assertIn(".env", response.get_json()["error"])
        self.assertNotIn("private filesystem details", response.get_data(as_text=True))
        self.openai.assert_not_called()

    def test_api_failure_does_not_expose_exception_details_or_key(self):
        self.request.side_effect = OpenAIError("private details: fake-key-for-tests")
        response = self.client.post("/api/generate", json={"idea": "Buy a breakout."})

        self.assertEqual(response.status_code, 502)
        self.assertIn("OpenAI", response.get_json()["error"])
        self.assertNotIn("private details", response.get_data(as_text=True))
        self.assertNotIn("fake-key-for-tests", response.get_data(as_text=True))

    def test_incomplete_or_empty_response_is_rejected(self):
        for status, text in [("incomplete", "Partial text"), ("completed", "  "), ("completed", None)]:
            with self.subTest(status=status, text=text):
                self.request.return_value = SimpleNamespace(status=status, output_text=text)
                response = self.client.post("/api/generate", json={"idea": "Buy."})
                self.assertEqual(response.status_code, 502)
                self.assertIn("error", response.get_json())
                self.assertNotIn("text", response.get_json())

    def test_invalid_strategy_response_is_rejected(self):
        for text in [
            "Explanation: Buy a breakout.",
            "```python\nsignals = []\n```",
            "Explanation: Buy.\n```python\ndef strategy(:\n    pass\n```",
            "Explanation: Buy.\n```python\nsignals = []\n```\n"
            "```python\ntrades = []\n```",
        ]:
            with self.subTest(text=text):
                self.request.return_value = SimpleNamespace(status="completed", output_text=text)
                response = self.client.post("/api/generate", json={"idea": "Buy."})
                self.assertEqual(response.status_code, 502)
                self.assertIn("AI response", response.get_json()["error"])
                self.assertNotIn("text", response.get_json())


class RuleHistoryAPITests(unittest.TestCase):
    def setUp(self):
        request_limits.historical_runs.starts.clear()
        self.download = self.enterContext(patch("web_app.backtest.download_daily_prices"))
        self.runner = self.enterContext(patch("web_app.run_rule_history"))
        self.client = web_app.app.test_client()
        self.payload = {
            "code": DECIDE_CODE,
            "ticker": " spy ", "start_date": "2025-01-01", "end_date": "2025-01-06",
            "starting_cash": 1200,
        }
        index = pd.date_range("2025-01-01", periods=5, freq="D", name="Date")
        self.download.return_value = pd.DataFrame(
            {"Open": [100, 100, 120, 130, 115], "Close": [100, 110, 125, 120, 120]}, index=index
        )

    def test_valid_request_runs_downloaded_bars_and_returns_server_code_hash(self):
        self.runner.return_value = {"daily": [], "trades": []}

        response = self.client.post("/api/run-rule-history", json=self.payload)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json()["code_sha256"], hashlib.sha256(DECIDE_CODE.encode()).hexdigest())
        self.assertEqual(response.get_json()["ticker"], "SPY")
        self.runner.assert_called_once_with(DECIDE_CODE, [
            {"date": f"2025-01-0{day}", "Open": opened, "Close": close}
            for day, opened, close in [(1,100,100),(2,100,110),(3,120,125),(4,130,120),(5,115,120)]
        ], 1200)

    def test_invalid_inputs_and_missing_or_oversized_prices_do_not_reach_runner(self):
        for payload in [{}, {**self.payload, "extra": 1}, {**self.payload, "code": " "},
                        {**self.payload, "starting_cash": True},
                        {**self.payload, "start_date": ""},
                        {**self.payload, "code": "\ud800"}]:
            with self.subTest(payload=payload):
                response = self.client.post("/api/run-rule-history", json=payload)
                self.assertEqual(response.status_code, 400)
        self.download.return_value = pd.DataFrame(columns=["Open", "Close"])
        response = self.client.post("/api/run-rule-history", json=self.payload)
        self.assertEqual(response.status_code, 400)
        self.download.return_value = pd.DataFrame(
            {"Open": [100] * 366, "Close": [100] * 366},
            index=pd.date_range("2025-01-01", periods=366, freq="D", name="Date"),
        )
        response = self.client.post("/api/run-rule-history", json=self.payload)
        self.assertEqual(response.status_code, 400)
        self.runner.assert_not_called()

    def test_downloader_no_prices_error_is_a_safe_bad_request(self):
        self.download.side_effect = RuntimeError(
            "No daily prices returned for SPY in the requested date range."
        )
        response = self.client.post("/api/run-rule-history", json=self.payload)
        self.assertEqual(response.status_code, 400)
        self.assertIn("No daily prices", response.get_json()["error"])
        self.runner.assert_not_called()

    def test_oversized_request_is_rejected_before_downloader(self):
        response = self.client.post(
            "/api/run-rule-history", data=b" " * (1024 * 1024),
            content_type="application/json",
        )
        self.assertEqual(response.status_code, 400)
        self.download.assert_not_called()
        self.runner.assert_not_called()

    def test_runner_failure_is_safe_503(self):
        self.runner.side_effect = RuntimeError("private docker path")
        response = self.client.post("/api/run-rule-history", json=self.payload)
        self.assertEqual(response.status_code, 503)
        self.assertNotIn("private docker path", response.get_data(as_text=True))


class RuleChallengeAPITests(unittest.TestCase):
    def setUp(self):
        self.openai = self.enterContext(patch("web_app.OpenAI"))
        self.load_dotenv = self.enterContext(patch("web_app.load_dotenv"))
        self.request_strategy = self.enterContext(patch("web_app.request_strategy"))
        self.image = self.enterContext(patch("rule_challenge.image_id"))
        self.sandbox = self.enterContext(patch("rule_challenge._run_rule_container"))
        self.client = web_app.app.test_client()
        self.payload = {
            "code": "def decide(history, position, entry_price):\n    return 'buy'\n",
            "case": {
                "bars": [{"date": "2025-01-02", "Open": 100, "Close": 101}],
                "decision_index": 0, "position": "cash", "expected_action": "buy",
            },
        }

    def tearDown(self):
        self.openai.assert_not_called()
        self.load_dotenv.assert_not_called()
        self.request_strategy.assert_not_called()
        self.image.assert_not_called()
        self.sandbox.assert_not_called()

    def test_match_and_mismatch_return_the_host_comparison(self):
        for action in ["buy", "hold"]:
            with self.subTest(action=action):
                report = {
                    "expected_action": "buy", "reported_action": action, "match": action == "buy",
                    "decision_date": "2025-01-02",
                    "code_sha256": hashlib.sha256(self.payload["code"].encode("utf-8")).hexdigest(),
                }
                with patch("rule_challenge.compare_challenge", return_value=report) as compare:
                    response = self.client.post("/api/check-rule", json=self.payload)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.get_json(), report)
                compare.assert_called_once_with(self.payload["code"], self.payload["case"])

    def test_missing_malformed_or_non_object_json_is_rejected(self):
        for body, content_type in [
            (None, None), ("{", "application/json"), ("null", "application/json"),
            ("[]", "application/json"), ('"code"', "application/json"),
            ("42", "application/json"), ("true", "application/json"),
            ("[" * 1500 + "]" * 1500, "application/json"),
            (b"\xff", "application/json"),
            ("code=buy", "text/plain"),
        ]:
            with self.subTest(content_type=content_type, body_length=len(body or "")):
                response = self.client.post("/api/check-rule", data=body, content_type=content_type)
                self.assertEqual(response.status_code, 400)
                self.assertIsInstance(response.get_json()["error"], str)

    def test_cases_with_added_or_removed_bars_and_later_decisions_are_forwarded(self):
        for count in [1, 2, 3, 21, 365]:
            with self.subTest(count=count):
                payload = deepcopy(self.payload)
                payload["case"]["bars"] = [
                    {"date": (date(2025, 1, 1) + timedelta(days=i)).isoformat(), "Open": 100, "Close": 101}
                    for i in range(count)
                ]
                payload["case"]["decision_index"] = count - 1
                comparison = {
                    "expected_action": "buy", "reported_action": "buy", "match": True,
                    "decision_date": payload["case"]["bars"][-1]["date"],
                    "code_sha256": hashlib.sha256(payload["code"].encode("utf-8")).hexdigest(),
                }
                with patch("rule_challenge.compare_challenge", return_value=comparison) as compare:
                    response = self.client.post("/api/check-rule", json=payload)
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.get_json(), comparison)
                compare.assert_called_once_with(payload["code"], payload["case"])

    def test_366_bars_or_invalid_added_dates_are_rejected_before_docker(self):
        for count, invalid_date in [(366, None), (21, "2025-02-30"), (21, "2025-01-01")]:
            with self.subTest(count=count, invalid_date=invalid_date):
                payload = deepcopy(self.payload)
                payload["case"]["bars"] = [
                    {"date": (date(2025, 1, 1) + timedelta(days=i)).isoformat(), "Open": 100, "Close": 101}
                    for i in range(count)
                ]
                if invalid_date:
                    payload["case"]["bars"][-1]["date"] = invalid_date
                response = self.client.post("/api/check-rule", json=payload)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.get_json(), {"error": "Invalid rule challenge inputs."})

    def test_exactly_code_and_case_are_required(self):
        for payload in [{}, {"code": self.payload["code"]}, {"case": self.payload["case"]},
                        {**self.payload, "idea": "Do not generate a rule"}]:
            with self.subTest(fields=list(payload)):
                response = self.client.post("/api/check-rule", json=payload)
                self.assertEqual(response.status_code, 400)
                self.assertIn("error", response.get_json())

    def test_invalid_code_or_case_is_rejected_before_docker(self):
        payloads = [{**self.payload, "code": code}
                    for code in [None, "", " \t", 42, True, [], "x" * (64 * 1024 + 1), "\ud800"]]
        payloads.extend({**self.payload, "case": case} for case in [None, [], {}])
        for field, value in [("expected_action", "sell"), ("decision_index", 1), ("position", "flat")]:
            payloads.append({**self.payload, "case": {**self.payload["case"], field: value}})
        invalid_date = deepcopy(self.payload)
        invalid_date["case"]["bars"][0]["date"] = "/private/local-secret"
        payloads.append(invalid_date)
        for payload in payloads:
            with self.subTest(code_type=type(payload["code"]).__name__, case_type=type(payload["case"]).__name__):
                response = self.client.post("/api/check-rule", json=payload)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.get_json(), {"error": "Invalid rule challenge inputs."})

    def test_oversized_requests_are_rejected_before_json_parsing(self):
        for overrides in [{}, {"CONTENT_LENGTH": "", "wsgi.input_terminated": True}]:
            with self.subTest(streamed=bool(overrides)):
                with patch.object(web_app.app.json, "loads", side_effect=AssertionError("Must not parse")) as loads:
                    response = self.client.post(
                        "/api/check-rule", data=b" " * (256 * 1024 + 1),
                        content_type="application/json", environ_overrides=overrides,
                    )
                    loads.assert_not_called()
                self.assertEqual(response.status_code, 400)
                self.assertIsInstance(response.get_json()["error"], str)

    def test_request_at_size_limit_is_accepted(self):
        body = web_app.app.json.dumps(self.payload).encode("utf-8")
        body += b" " * (256 * 1024 - len(body))
        for overrides in [{}, {"CONTENT_LENGTH": "", "wsgi.input_terminated": True}]:
            with self.subTest(streamed=bool(overrides)):
                with patch("rule_challenge.compare_challenge", return_value={"match": True}) as compare:
                    response = self.client.post(
                        "/api/check-rule", data=body, content_type="application/json",
                        environ_overrides=overrides,
                    )
                self.assertEqual(response.status_code, 200)
                self.assertEqual(response.get_json(), {"match": True})
                compare.assert_called_once_with(self.payload["code"], self.payload["case"])

    def test_sandbox_failures_return_generic_json_503(self):
        for error in [
            RuntimeError("Rule exception at /private/local-secret"),
            FileNotFoundError("Docker missing at /private/local-secret"),
            subprocess.CalledProcessError(1, ["docker", "/private/local-secret"]),
            subprocess.TimeoutExpired(["docker", "/private/local-secret"], 30),
        ]:
            with self.subTest(error=type(error).__name__):
                with patch("rule_challenge.compare_challenge", side_effect=error):
                    response = self.client.post("/api/check-rule", json=self.payload)
                self.assertEqual(response.status_code, 503)
                self.assertEqual(response.get_json(), {"error": "Rule challenge is unavailable. Try again later."})


class ExampleBacktestTests(unittest.TestCase):
    def setUp(self):
        request_limits.historical_runs.starts.clear()
        self.run_backtest = self.enterContext(patch("backtest.run_backtest"))
        self.openai = self.enterContext(patch("web_app.OpenAI"))
        self.load_dotenv = self.enterContext(patch("web_app.load_dotenv"))
        self.request_strategy = self.enterContext(patch("web_app.request_strategy"))
        self.client = web_app.app.test_client()
        self.payload = {
            "example_strategy": "reviewed_sma_5_20",
            "ticker": " aapl ",
            "start_date": "2025-01-01",
            "end_date": "2025-04-01",
        }

    def tearDown(self):
        self.openai.assert_not_called()
        self.load_dotenv.assert_not_called()
        self.request_strategy.assert_not_called()

    def test_valid_request_runs_only_the_reviewed_example_and_returns_its_report(self):
        report = {
            "ticker": "AAPL", "bars": 60, "trade_count": 2,
            "parameters": {"fast": 5, "slow": 20, "initial_cash": 100000.0},
            "summary": {"total_pnl": -630.0},
            "generated_code_executed": True,
        }
        self.run_backtest.return_value = report

        response = self.client.post("/api/backtest-example", json=self.payload)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {
            "ticker": "AAPL", "bars": 60, "trade_count": 2,
            "parameters": {"fast": 5, "slow": 20, "initial_cash": 100000.0},
            "summary": {"total_pnl": -630.0},
        })
        self.assertTrue(report["generated_code_executed"])
        self.run_backtest.assert_called_once_with(" aapl ", "2025-01-01", "2025-04-01")

    def test_missing_malformed_or_non_object_json_is_rejected_without_running(self):
        for body, content_type in [
            (None, None), ("{", "application/json"), ("null", "application/json"),
            ("[]", "application/json"), ('"idea"', "application/json"),
            ("42", "application/json"), ("true", "application/json"),
            ("ticker=AAPL", "text/plain"),
        ]:
            with self.subTest(body=body):
                response = self.client.post(
                    "/api/backtest-example", data=body, content_type=content_type
                )
                self.assertEqual(response.status_code, 400)
                self.assertIsInstance(response.get_json()["error"], str)
        self.run_backtest.assert_not_called()

    def test_all_four_fields_are_required(self):
        for field in self.payload:
            with self.subTest(field=field):
                payload = {key: value for key, value in self.payload.items() if key != field}
                response = self.client.post("/api/backtest-example", json=payload)
                self.assertEqual(response.status_code, 400)
                self.assertIn("error", response.get_json())
        self.run_backtest.assert_not_called()

    def test_wrong_example_choice_is_rejected_without_running(self):
        for choice in ["sma_crossover", "reviewed_sma_10_20", "reviewed_sma_5_20 ", "", None, 5]:
            with self.subTest(choice=choice):
                response = self.client.post(
                    "/api/backtest-example", json={**self.payload, "example_strategy": choice}
                )
                self.assertEqual(response.status_code, 400)
                self.assertIn("example", response.get_json()["error"].lower())
        self.run_backtest.assert_not_called()

    def test_extra_fields_including_generated_code_and_idea_are_rejected(self):
        for field, value in [
            ("code", "raise RuntimeError('Generated code was executed')"),
            ("idea", "Buy below RSI 30."),
            ("fast", 10), ("slow", 30), ("backtest_spec", {"type": "sma_crossover"}),
        ]:
            with self.subTest(field=field):
                response = self.client.post(
                    "/api/backtest-example", json={**self.payload, field: value}
                )
                self.assertEqual(response.status_code, 400)
                self.assertIn("error", response.get_json())
        self.run_backtest.assert_not_called()

    def test_ticker_and_dates_must_be_nonblank_text(self):
        for field in ["ticker", "start_date", "end_date"]:
            for value in [None, "", " \t", 123, True, [], {}]:
                with self.subTest(field=field, value=value):
                    response = self.client.post(
                        "/api/backtest-example", json={**self.payload, field: value}
                    )
                    self.assertEqual(response.status_code, 400)
                    self.assertIn("error", response.get_json())
        self.run_backtest.assert_not_called()

    def test_validation_errors_return_specific_safe_messages(self):
        for message in [
            "Enter a single stock ticker.",
            "Start and end dates must use YYYY-MM-DD.",
            "Start date must be before end date.",
            "The 5/20 crossover backtest needs at least 21 daily bars.",
        ]:
            with self.subTest(message=message):
                self.run_backtest.side_effect = ValueError(message)
                response = self.client.post("/api/backtest-example", json=self.payload)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.get_json(), {"error": message})

    def test_overlong_example_range_returns_json_400_with_supported_limit(self):
        message = "Backtests support at most 365 daily bars. Shorten the date range."
        self.run_backtest.side_effect = ValueError(message)
        response = self.client.post(
            "/api/backtest-example", json={**self.payload, "end_date": "2030-01-01"}
        )

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.get_json(), {"error": message})

    def test_unknown_validation_error_does_not_leak_details(self):
        self.run_backtest.side_effect = ValueError("Invalid date at /private/local-secret")
        response = self.client.post("/api/backtest-example", json=self.payload)

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.get_json(), {"error": "Invalid backtest inputs."})
        self.assertNotIn("local-secret", response.get_data(as_text=True))

    def test_download_or_sandbox_failures_return_safe_json_errors(self):
        for error in [
            RuntimeError("Download failed at /private/local-secret"),
            RuntimeError("Sandbox report missing at /private/local-secret"),
            RuntimeError("Reviewed baseline hash mismatch at /private/local-secret"),
            FileNotFoundError("Docker unavailable at /private/local-secret"),
            subprocess.CalledProcessError(1, ["docker", "/private/local-secret"]),
            subprocess.TimeoutExpired(["docker", "/private/local-secret"], 30),
        ]:
            with self.subTest(error=type(error).__name__):
                self.run_backtest.side_effect = error
                response = self.client.post("/api/backtest-example", json=self.payload)
                self.assertEqual(response.status_code, 503)
                self.assertIsInstance(response.get_json()["error"], str)
                self.assertNotIn("local-secret", response.get_data(as_text=True))


class SMABacktestTests(unittest.TestCase):
    def setUp(self):
        request_limits.historical_runs.starts.clear()
        self.run_backtest = self.enterContext(patch("backtest.run_backtest"))
        self.client = web_app.app.test_client()
        self.payload = {
            "ticker": " aapl ", "start_date": "2025-01-01", "end_date": "2025-04-01",
            "fast": 7, "slow": 30,
        }

    def test_valid_7_30_request_returns_report_without_execution_flag(self):
        report = {
            "ticker": "AAPL", "bars": 60, "trade_count": 2,
            "parameters": {"fast": 7, "slow": 30, "initial_cash": 100000.0},
            "summary": {"total_pnl": -630.0}, "generated_code_executed": True,
        }
        self.run_backtest.return_value = report

        response = self.client.post("/api/backtest-sma", json=self.payload)

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.get_json(), {
            "ticker": "AAPL", "bars": 60, "trade_count": 2,
            "parameters": {"fast": 7, "slow": 30, "initial_cash": 100000.0},
            "summary": {"total_pnl": -630.0},
        })
        self.assertTrue(report["generated_code_executed"])
        self.run_backtest.assert_called_once_with(
            " aapl ", "2025-01-01", "2025-04-01", fast=7, slow=30
        )

    def test_all_five_fields_are_required(self):
        for field in self.payload:
            with self.subTest(field=field):
                payload = {key: value for key, value in self.payload.items() if key != field}
                response = self.client.post("/api/backtest-sma", json=payload)
                self.assertEqual(response.status_code, 400)
                self.assertIn(field, response.get_json()["error"])
        self.run_backtest.assert_not_called()

    def test_extra_fields_are_rejected(self):
        for field, value in [
            ("code", "raise RuntimeError('Must not run')"), ("idea", "Buy a breakout."),
            ("example_strategy", "reviewed_sma_5_20"), ("initial_cash", 500.0),
        ]:
            with self.subTest(field=field):
                response = self.client.post("/api/backtest-sma", json={**self.payload, field: value})
                self.assertEqual(response.status_code, 400)
                self.assertIn("error", response.get_json())
        self.run_backtest.assert_not_called()

    def test_missing_malformed_or_non_object_json_is_rejected(self):
        for body, content_type in [
            (None, None), ("{", "application/json"), ("null", "application/json"),
            ("[]", "application/json"), ('"idea"', "application/json"),
            ("42", "application/json"), ("true", "application/json"),
            ("ticker=AAPL", "text/plain"),
        ]:
            with self.subTest(body=body):
                response = self.client.post("/api/backtest-sma", data=body, content_type=content_type)
                self.assertEqual(response.status_code, 400)
                self.assertIsInstance(response.get_json()["error"], str)
        self.run_backtest.assert_not_called()

    def test_invalid_periods_are_rejected_before_running(self):
        for fast, slow in [
            (True, 30), (False, 30), (7, True), (7, False),
            (7.0, 30), (7, 30.0), ("7", 30), (7, "30"),
            (None, 30), (7, None), ([], 30), (7, {}),
            (1, 30), (7, 7), (30, 7), (7, 101),
        ]:
            with self.subTest(fast=fast, slow=slow):
                response = self.client.post(
                    "/api/backtest-sma", json={**self.payload, "fast": fast, "slow": slow}
                )
                self.assertEqual(response.status_code, 400)
                self.assertIn("integers", response.get_json()["error"])
                self.assertIn("2 <= fast < slow <= 100", response.get_json()["error"])
        self.run_backtest.assert_not_called()

    def test_ticker_and_dates_must_be_nonblank_text(self):
        for field in ["ticker", "start_date", "end_date"]:
            for value in [None, "", " \t", 123, True, [], {}]:
                with self.subTest(field=field, value=value):
                    response = self.client.post("/api/backtest-sma", json={**self.payload, field: value})
                    self.assertEqual(response.status_code, 400)
                    self.assertIn("nonblank text", response.get_json()["error"])
        self.run_backtest.assert_not_called()

    def test_known_input_errors_including_short_history_return_clear_400(self):
        for message in [
            "Enter a single stock ticker.",
            "Start and end dates must be valid ISO dates (YYYY-MM-DD).",
            "Start and end dates must use YYYY-MM-DD.",
            "Start date must be before end date.",
            "The 7/30 crossover backtest needs at least 31 daily bars.",
            "Backtests support at most 365 daily bars. Shorten the date range.",
        ]:
            with self.subTest(message=message):
                self.run_backtest.side_effect = ValueError(message)
                response = self.client.post("/api/backtest-sma", json=self.payload)
                self.assertEqual(response.status_code, 400)
                self.assertEqual(response.get_json(), {"error": message})

    def test_unknown_input_error_does_not_expose_exception_text(self):
        self.run_backtest.side_effect = ValueError("Invalid date at /private/local-secret")
        response = self.client.post("/api/backtest-sma", json=self.payload)

        self.assertEqual(response.status_code, 400)
        self.assertEqual(response.get_json(), {"error": "Invalid backtest inputs."})

    def test_download_baseline_and_sandbox_failures_return_safe_503(self):
        for error in [
            RuntimeError("Download failed at /private/local-secret"),
            RuntimeError("Reviewed baseline invalid at /private/local-secret"),
            RuntimeError("Sandbox report invalid at /private/local-secret"),
            FileNotFoundError("Docker unavailable at /private/local-secret"),
            subprocess.CalledProcessError(1, ["docker", "/private/local-secret"]),
            subprocess.TimeoutExpired(["docker", "/private/local-secret"], 30),
        ]:
            with self.subTest(error=type(error).__name__):
                self.run_backtest.side_effect = error
                response = self.client.post("/api/backtest-sma", json=self.payload)
                self.assertEqual(response.status_code, 503)
                self.assertIsInstance(response.get_json()["error"], str)
                self.assertNotIn("local-secret", response.get_data(as_text=True))


if __name__ == "__main__":
    unittest.main()
