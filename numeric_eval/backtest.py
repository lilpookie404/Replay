"""Trusted container entry point for the pinned strategy and downloaded prices."""

import contextlib
import json
import math
import os
from pathlib import Path

import pandas as pd


MAX_DAILY_BARS = 365
# Leave headroom for Docker's log framing inside its existing 64 KiB limit.
MAX_REPORT_BYTES = 48 * 1024


def encode_report(report):
    """Reject oversized output before any report bytes reach the bounded log."""
    encoded = json.dumps(report, allow_nan=False, separators=(",", ":"))
    if len(encoded.encode("utf-8")) + 1 > MAX_REPORT_BYTES:
        raise ValueError("Sandbox report exceeds its supported size limit.")
    return encoded


def build_chart_data(equity_curve, dates):
    """Return ISO daily points; drawdown <= 0 and max_drawdown >= 0 are fractions."""
    if (
        not isinstance(equity_curve, pd.Series) or equity_curve.empty
        or not isinstance(dates, pd.DatetimeIndex) or dates.hasnans
        or not dates.is_monotonic_increasing or not dates.normalize().is_unique
        or not equity_curve.index.equals(dates)
    ):
        raise ValueError("Daily equity must match valid, unique, sorted trading dates.")
    if len(dates) > MAX_DAILY_BARS:
        raise ValueError(f"Daily equity supports at most {MAX_DAILY_BARS} daily bars.")
    if (
        not pd.api.types.is_numeric_dtype(equity_curve)
        or pd.api.types.is_bool_dtype(equity_curve)
        or pd.api.types.is_complex_dtype(equity_curve)
        or equity_curve.isna().any()
    ):
        raise ValueError("Daily equity values must be finite real numbers.")
    values = [float(value) for value in equity_curve]
    if not all(math.isfinite(value) for value in values):
        raise ValueError("Daily equity values must be finite real numbers.")
    if values[0] <= 0:
        raise ValueError("Daily equity must start with a positive value.")

    equity_points = []
    drawdown_points = []
    peak = values[0]
    max_drawdown = 0.0
    for day, value in zip(dates, values):
        peak = max(peak, value)
        drawdown = value / peak - 1.0
        if not math.isfinite(drawdown):
            raise ValueError("Daily equity produced a non-finite drawdown.")
        day = day.date().isoformat()
        equity_points.append({"date": day, "value": value})
        drawdown_points.append({"date": day, "value": drawdown})
        max_drawdown = max(max_drawdown, -drawdown)
    return {
        "equity_curve": equity_points,
        "drawdown_curve": drawdown_points,
        "max_drawdown": max_drawdown,
    }


if __name__ == "__main__":
    # Docker enforces isolation; this guard prevents accidental direct host execution.
    if not Path("/.dockerenv").is_file() or os.getuid() == 0:
        raise RuntimeError("Backtests require the unprivileged Docker runner")

    payload = json.loads(Path("/input/input.json").read_text(encoding="utf-8"))
    data = pd.DataFrame(
        payload["prices"], index=pd.DatetimeIndex(pd.to_datetime(payload["dates"]), name="Date"),
    )
    with open(os.devnull, "w") as discard:
        with contextlib.redirect_stdout(discard), contextlib.redirect_stderr(discard):
            namespace = {"__name__": "reviewed_strategy"}
            exec(compile(payload["code"], "reviewed_strategy.py", "exec"), namespace)
            result = namespace["backtest_ma_crossover"](data, **payload["parameters"])
    report = {
        "case_id": payload["id"], "bars": len(data),
        "first_date": data.index[0].isoformat(), "last_date": data.index[-1].isoformat(),
        "trade_count": len(result["trades"]), "summary": result["summary"],
        **build_chart_data(result.get("equity_curve"), data.index),
    }
    print(encode_report(report), flush=True)
