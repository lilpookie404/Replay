import json
import unittest
from io import StringIO
from pathlib import Path
from unittest.mock import patch

import pandas as pd

import backtest
from numeric_eval.backtest import build_chart_data, encode_report


class BacktestTests(unittest.TestCase):
    def setUp(self):
        self.quotes = pd.DataFrame(
            {"Open": [100.0] * 25, "Close": [100.0] * 20 + [120.0] * 5},
            index=pd.bdate_range("2025-01-02", periods=25, name="Date"),
        )
        self.download = self.enterContext(patch("market_data.yf.download", return_value=self.quotes))
        self.baseline = self.enterContext(patch(
            "backtest.load_baseline", return_value=([
                {"id": "moving_average_execution_timing", "code": "raise RuntimeError('Must not run on host')"},
            ], "baseline-digest"),
        ))
        self.image = self.enterContext(patch("backtest.image_id", return_value="sha256:test"))
        self.sandbox = self.enterContext(patch("backtest.run_container"))
        self.env_loader = self.enterContext(patch("dotenv.load_dotenv"))
        self.openai = self.enterContext(patch("openai.OpenAI"))

    def test_downloads_and_stages_only_prices_reviewed_code_and_worker(self):
        staged_directory = []
        chart_data = {
            "equity_curve": [
                {"date": day.date().isoformat(), "value": 100000.0 if i < 21 else 120000.0}
                for i, day in enumerate(self.quotes.index)
            ],
            "drawdown_curve": [
                {"date": day.date().isoformat(), "value": 0.0}
                for day in self.quotes.index
            ],
            "max_drawdown": 0.0,
        }

        def execute(case_id, image, inputs):
            staged_directory.append(inputs)
            self.assertEqual(case_id, "moving_average_execution_timing")
            self.assertEqual(image, "sha256:test")
            self.assertEqual({path.name for path in inputs.iterdir()}, {"input.json", "check.py"})
            payload = json.loads((inputs / "input.json").read_text())
            self.assertEqual(payload["prices"]["Open"], [100.0] * 25)
            self.assertEqual(payload["dates"], [day.isoformat() for day in self.quotes.index])
            self.assertEqual(payload["parameters"], {"fast": 5, "slow": 20, "initial_cash": 100000.0})
            self.assertIn("Must not run on host", payload["code"])
            self.assertNotIn("API_KEY", (inputs / "input.json").read_text())
            self.assertEqual((inputs / "check.py").read_bytes(),
                             Path("numeric_eval/backtest.py").read_bytes())
            return {"case_id": case_id, "bars": 25,
                    "summary": {"total_pnl": 20000.0, "portfolio_return": 0.2}, "trade_count": 1,
                    **chart_data}

        self.sandbox.side_effect = execute

        result = backtest.run_backtest(" aapl ", "2025-01-01", "2025-03-01")

        self.assertEqual(result["ticker"], "AAPL")
        self.assertEqual(result["parameters"], {"fast": 5, "slow": 20, "initial_cash": 100000.0})
        self.assertEqual(result["baseline_sha256"], "baseline-digest")
        self.assertEqual(result["summary"]["total_pnl"], 20000.0)
        self.assertEqual(result["equity_curve"], chart_data["equity_curve"])
        self.assertEqual(result["drawdown_curve"], chart_data["drawdown_curve"])
        self.assertEqual(result["max_drawdown"], 0.0)
        self.assertTrue(result["generated_code_executed"])
        self.assertFalse(staged_directory[0].exists())
        self.download.assert_called_once()
        self.env_loader.assert_not_called()
        self.openai.assert_not_called()

    def test_custom_periods_reach_sandbox_with_31_bars_for_slow_30(self):
        dates = pd.bdate_range("2025-01-02", periods=31)
        self.download.return_value = pd.DataFrame({"Open": 100.0, "Close": 100.0}, index=dates)

        def execute(case_id, image, inputs):
            payload = json.loads((inputs / "input.json").read_text())
            self.assertEqual(payload["parameters"], {"fast": 7, "slow": 30, "initial_cash": 100000.0})
            self.assertEqual(payload["code"], "raise RuntimeError('Must not run on host')")
            self.assertEqual(len(payload["dates"]), 31)
            return {"summary": {"total_pnl": 0.0}}

        self.sandbox.side_effect = execute

        result = backtest.run_backtest("AAPL", "2025-01-01", "2025-03-01", fast=7, slow=30)

        self.assertEqual(result["parameters"], {"fast": 7, "slow": 30, "initial_cash": 100000.0})
        self.sandbox.assert_called_once()

    def test_invalid_periods_stop_before_download(self):
        for fast, slow in [
            (True, 20), (False, 20), (5, True), (5, False),
            (5.0, 20), (5, 20.0), ("5", 20), (5, "20"),
            (None, 20), (5, None), (0, 20), (-2, 20),
            (1, 20), (5, 5), (20, 5), (5, 101),
        ]:
            with self.subTest(fast=fast, slow=slow):
                with self.assertRaisesRegex(ValueError, "integers.*2 <= fast < slow <= 100"):
                    backtest.run_backtest("AAPL", "2025-01-01", "2025-03-01", fast=fast, slow=slow)
        self.download.assert_not_called()
        self.baseline.assert_not_called()
        self.image.assert_not_called()
        self.sandbox.assert_not_called()

    def test_slow_30_rejects_30_bars_before_sandbox(self):
        dates = pd.bdate_range("2025-01-02", periods=30)
        self.download.return_value = pd.DataFrame({"Open": 100.0, "Close": 100.0}, index=dates)

        with self.assertRaisesRegex(ValueError, "7/30.*at least 31 daily bars"):
            backtest.run_backtest("AAPL", "2025-01-01", "2025-03-01", fast=7, slow=30)

        self.baseline.assert_not_called()
        self.sandbox.assert_not_called()

    def test_invalid_dates_never_download_or_start_a_backtest(self):
        with self.assertRaises(ValueError):
            backtest.run_backtest("AAPL", "20250101", "2025-03-01")
        self.download.assert_not_called()
        self.sandbox.assert_not_called()

    def test_download_failure_stops_before_sandbox(self):
        self.download.side_effect = ConnectionError("Provider unavailable")
        with self.assertRaisesRegex(RuntimeError, "download"):
            backtest.run_backtest("AAPL", "2025-01-01", "2025-03-01")
        self.sandbox.assert_not_called()

    def test_insufficient_history_stops_before_sandbox(self):
        self.download.return_value = self.quotes.iloc[:20]
        with self.assertRaisesRegex(ValueError, "21"):
            backtest.run_backtest("AAPL", "2025-01-01", "2025-03-01")
        self.sandbox.assert_not_called()

    def test_maximum_supported_history_is_accepted(self):
        dates = pd.bdate_range("2025-01-02", periods=365)
        self.download.return_value = pd.DataFrame({"Open": 100.0, "Close": 100.0}, index=dates)
        self.sandbox.return_value = {"bars": 365, "summary": {"total_pnl": 0.0}}

        result = backtest.run_backtest("AAPL", "2025-01-01", "2027-01-01")

        self.assertEqual(result["bars"], 365)
        self.sandbox.assert_called_once()

    def test_excessive_history_is_rejected_before_baseline_or_docker(self):
        for bars, fast, slow in [(366, 5, 20), (700, 5, 20), (366, 7, 30)]:
            with self.subTest(bars=bars, fast=fast, slow=slow):
                dates = pd.bdate_range("2025-01-02", periods=bars)
                self.download.return_value = pd.DataFrame({"Open": 100.0, "Close": 100.0}, index=dates)
                with self.assertRaisesRegex(ValueError, "Backtests support at most 365 daily bars"):
                    backtest.run_backtest("AAPL", "2025-01-01", "2030-01-01", fast=fast, slow=slow)
        self.baseline.assert_not_called()
        self.image.assert_not_called()
        self.sandbox.assert_not_called()

    def test_unavailable_docker_does_not_execute_on_host(self):
        self.image.side_effect = FileNotFoundError("Docker is unavailable")
        with self.assertRaises(FileNotFoundError):
            backtest.run_backtest("AAPL", "2025-01-01", "2025-03-01")
        self.sandbox.assert_not_called()

    def test_missing_reviewed_strategy_stops_before_sandbox(self):
        self.baseline.return_value = ([], "digest")
        with self.assertRaisesRegex(RuntimeError, "reviewed"):
            backtest.run_backtest("AAPL", "2025-01-01", "2025-03-01")
        self.sandbox.assert_not_called()

    def test_invalid_reviewed_baseline_is_a_server_fault(self):
        for error in [
            ValueError("Baseline results hash does not match its reviewed hash"),
            KeyError("results_file"),
            SyntaxError("Invalid Python in reviewed baseline"),
            FileNotFoundError("Missing reviewed file"),
        ]:
            with self.subTest(error=type(error).__name__):
                self.baseline.side_effect = error
                with self.assertRaisesRegex(RuntimeError, "reviewed baseline") as failure:
                    backtest.run_backtest("AAPL", "2025-01-01", "2025-03-01")
                self.assertIs(failure.exception.__cause__, error)
        self.image.assert_not_called()
        self.sandbox.assert_not_called()

    def test_invalid_sandbox_report_is_a_server_fault(self):
        self.sandbox.side_effect = ValueError("Sandbox report has the wrong case ID")
        with self.assertRaisesRegex(RuntimeError, "sandbox report"):
            backtest.run_backtest("AAPL", "2025-01-01", "2025-03-01")

    def test_main_reports_a_provider_error(self):
        with patch("builtins.input", side_effect=["AAPL", "2025-01-01", "2025-03-01"]):
            with patch("backtest.run_backtest", side_effect=RuntimeError("Download failed")):
                with patch("sys.stdout", new_callable=StringIO) as console:
                    self.assertEqual(backtest.main(), 1)
        self.assertIn("Download failed", console.getvalue())


class ChartDataTests(unittest.TestCase):
    def test_full_supported_daily_report_fits_the_log_budget_without_losing_points(self):
        dates = pd.bdate_range("2025-01-02", periods=365)
        values = [100000.0] + [100000.0 + ((i * 7919) % 12001 - 6000) * 0.1234567890123
                               for i in range(1, 365)]
        report = {
            "case_id": "moving_average_execution_timing", "bars": 365,
            "first_date": dates[0].isoformat(), "last_date": dates[-1].isoformat(),
            "trade_count": 120,
            "summary": {
                "initial_cash": 100000.0, "realized_pnl": -123.456789012345,
                "unrealized_pnl": 234.567890123456, "total_pnl": 111.111101111111,
                "portfolio_return": 0.00111111101111111, "win_rate": 0.5416666666666666,
                "n_realized_trades": 120, "win_count": 65, "loss_count": 55,
                "mean_win": 123.456789012345, "mean_loss": -123.456789012345,
            },
            **build_chart_data(pd.Series(values, index=dates), dates),
        }

        encoded = encode_report(report)

        self.assertLessEqual(len(encoded.encode("utf-8")) + 1, 48 * 1024)
        restored = json.loads(encoded)
        self.assertEqual(restored, report)
        self.assertEqual(len(restored["equity_curve"]), 365)
        self.assertEqual(len(restored["drawdown_curve"]), 365)
        self.assertEqual([point["value"] for point in restored["equity_curve"]], values)
        self.assertEqual(restored["equity_curve"][-1]["date"], dates[-1].date().isoformat())

    def test_worker_refuses_excessive_daily_curves_instead_of_truncating_them(self):
        for bars in [366, 700]:
            with self.subTest(bars=bars):
                dates = pd.bdate_range("2025-01-02", periods=bars)
                with self.assertRaisesRegex(ValueError, "365"):
                    build_chart_data(pd.Series(100000.0, index=dates), dates)

    def test_report_encoding_checks_the_exact_byte_limit_including_newline(self):
        # The compact {"note":""} envelope is 11 bytes, plus the printed newline.
        report = {"note": "x" * (48 * 1024 - 12)}
        encoded = encode_report(report)
        self.assertEqual(len(encoded.encode("utf-8")) + 1, 48 * 1024)
        self.assertEqual(json.loads(encoded), report)
        with self.assertRaisesRegex(ValueError, "size limit"):
            encode_report({"note": report["note"] + "x"})
        with self.assertRaises(ValueError):
            encode_report({"value": float("nan")})

    def test_equity_rise_fall_recovery_and_new_peak_have_hand_calculated_drawdowns(self):
        dates = pd.bdate_range("2025-01-02", periods=6)
        equity = pd.Series([100.0, 120.0, 90.0, 120.0, 160.0, 80.0], index=dates)

        report = build_chart_data(equity, dates)

        self.assertEqual(report, {
            "equity_curve": [
                {"date": "2025-01-02", "value": 100.0},
                {"date": "2025-01-03", "value": 120.0},
                {"date": "2025-01-06", "value": 90.0},
                {"date": "2025-01-07", "value": 120.0},
                {"date": "2025-01-08", "value": 160.0},
                {"date": "2025-01-09", "value": 80.0},
            ],
            "drawdown_curve": [
                {"date": "2025-01-02", "value": 0.0},
                {"date": "2025-01-03", "value": 0.0},
                {"date": "2025-01-06", "value": -0.25},
                {"date": "2025-01-07", "value": 0.0},
                {"date": "2025-01-08", "value": 0.0},
                {"date": "2025-01-09", "value": -0.5},
            ],
            "max_drawdown": 0.5,
        })
        self.assertEqual(json.loads(json.dumps(report, allow_nan=False)), report)

    def test_flat_or_rising_equity_has_no_drawdown(self):
        dates = pd.bdate_range("2025-01-02", periods=3)
        for values in [[100.0, 100.0, 100.0], [100.0, 110.0, 120.0]]:
            with self.subTest(values=values):
                report = build_chart_data(pd.Series(values, index=dates), dates)
                self.assertEqual([point["value"] for point in report["drawdown_curve"]], [0.0, 0.0, 0.0])
                self.assertEqual(report["max_drawdown"], 0.0)

    def test_zero_equity_after_a_positive_peak_means_a_complete_drawdown(self):
        dates = pd.bdate_range("2025-01-02", periods=2)
        report = build_chart_data(pd.Series([100.0, 0.0], index=dates), dates)
        self.assertEqual(report["drawdown_curve"][-1]["value"], -1.0)
        self.assertEqual(report["max_drawdown"], 1.0)

    def test_missing_non_finite_or_non_numeric_equity_is_rejected(self):
        dates = pd.bdate_range("2025-01-02", periods=2)
        for values in [
            [100.0, None], [100.0, float("nan")],
            [100.0, float("inf")], [100.0, -float("inf")],
            [100.0, pd.NA], ["100", "120"], [True, False], [100 + 0j, 120 + 0j],
        ]:
            with self.subTest(values=values):
                with self.assertRaisesRegex(ValueError, "equity"):
                    build_chart_data(pd.Series(values, index=dates), dates)
        with self.assertRaisesRegex(ValueError, "equity"):
            build_chart_data(None, dates)

    def test_empty_missing_or_misaligned_daily_points_are_rejected(self):
        dates = pd.bdate_range("2025-01-02", periods=2)
        for equity in [
            pd.Series(dtype=float),
            pd.Series([100.0], index=dates[:1]),
            pd.Series([100.0, 120.0], index=dates[::-1]),
            pd.Series([100.0, 120.0], index=dates + pd.Timedelta(days=7)),
        ]:
            with self.subTest(equity=equity):
                with self.assertRaisesRegex(ValueError, "equity"):
                    build_chart_data(equity, dates)

    def test_invalid_daily_dates_are_rejected(self):
        for dates in [
            pd.DatetimeIndex([pd.NaT, "2025-01-03"]),
            pd.DatetimeIndex(["2025-01-02", "2025-01-02"]),
            pd.DatetimeIndex(["2025-01-03", "2025-01-02"]),
            pd.DatetimeIndex(["2025-01-02 09:00", "2025-01-02 16:00"]),
        ]:
            with self.subTest(dates=dates):
                with self.assertRaisesRegex(ValueError, "equity"):
                    build_chart_data(pd.Series([100.0, 120.0], index=dates), dates)

    def test_non_positive_initial_equity_is_rejected_instead_of_dividing_by_zero(self):
        dates = pd.bdate_range("2025-01-02", periods=2)
        for first in [0.0, -100.0]:
            with self.subTest(first=first):
                with self.assertRaisesRegex(ValueError, "equity"):
                    build_chart_data(pd.Series([first, 120.0], index=dates), dates)


if __name__ == "__main__":
    unittest.main()
