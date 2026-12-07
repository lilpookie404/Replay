"""Download daily prices and run the pinned reviewed SMA strategy in Docker."""

import hashlib
import json
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from market_data import download_daily_prices
from numeric_eval.backtest import MAX_DAILY_BARS
from numeric_eval_runner import BASELINE_REVIEW, image_id, load_baseline, run_container


HISTORY_LIMIT_ERROR = f"Backtests support at most {MAX_DAILY_BARS} daily bars. Shorten the date range."


def run_backtest(
    ticker: str, start_date: str, end_date: str, fast: int = 5, slow: int = 20,
) -> dict:
    """Return the reviewed SMA backtest summary; never load an API key."""
    if type(fast) is not int or type(slow) is not int or not 2 <= fast < slow <= 100:
        raise ValueError("fast and slow must be integers satisfying 2 <= fast < slow <= 100.")
    prices = download_daily_prices(ticker, start_date, end_date)
    if len(prices) < slow + 1:
        raise ValueError(f"The {fast}/{slow} crossover backtest needs at least {slow + 1} daily bars.")
    if len(prices) > MAX_DAILY_BARS:
        raise ValueError(HISTORY_LIMIT_ERROR)
    try:
        baseline, digest = load_baseline(BASELINE_REVIEW)
        strategy = next((item for item in baseline
                         if item["id"] == "moving_average_execution_timing"), None)
    except (OSError, ValueError, KeyError, TypeError, SyntaxError) as error:
        raise RuntimeError("The reviewed baseline is unavailable or invalid.") from error
    if strategy is None:
        raise RuntimeError("The reviewed moving-average strategy is missing.")
    image = image_id()
    worker = Path(__file__).with_name("numeric_eval") / "backtest.py"
    worker_bytes = worker.read_bytes()
    payload = {
        **strategy,
        "dates": [day.isoformat() for day in prices.index],
        "prices": {column: prices[column].astype(float).tolist() for column in ("Open", "Close")},
        "parameters": {"fast": fast, "slow": slow, "initial_cash": 100000.0},
    }
    with TemporaryDirectory(prefix="replay-backtest-") as directory:
        inputs = Path(directory).resolve()
        inputs.chmod(0o755)
        (inputs / "input.json").write_text(json.dumps(payload, allow_nan=False), encoding="utf-8")
        (inputs / "check.py").write_bytes(worker_bytes)
        for path in inputs.iterdir():
            path.chmod(0o444)
        try:
            report = run_container(strategy["id"], image, inputs)
        except ValueError as error:
            raise RuntimeError("The sandbox report is invalid.") from error
    if not isinstance(report.get("summary"), dict) or not report["summary"]:
        raise RuntimeError("The sandbox returned no backtest summary.")
    report.update(
        ticker=ticker.strip().upper(), start_date=start_date, end_date=end_date,
        parameters=payload["parameters"], baseline_sha256=digest,
        sandbox_image_id=image, worker_sha256=hashlib.sha256(worker_bytes).hexdigest(),
        generated_code_executed=True,
    )
    return report


def main() -> int:
    ticker = input("US stock ticker: ")
    start = input("Start date (YYYY-MM-DD, inclusive): ")
    end = input("End date (YYYY-MM-DD, exclusive): ")
    try:
        result = run_backtest(ticker, start, end)
        print(json.dumps(result, indent=2, allow_nan=False))
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        print(f"Backtest failed: {error}")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
