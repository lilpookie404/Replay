"""Validate one synthetic rule case and prepare answer-free decision input."""

import json
import math
from datetime import date


MAX_CASE_BARS = 365
MAX_CASE_BYTES = 64 * 1024


def _validate_price(value, field):
    try:
        valid = type(value) in (int, float) and value > 0 and math.isfinite(value)
    except OverflowError:
        valid = False
    if not valid:
        raise ValueError(f"{field} must be a positive finite numeric price.")


def prepare_challenge_input(case: dict) -> dict:
    """Validate bars, decision_index, position, entry_price, and expected_action.

    Bars contain exactly date (YYYY-MM-DD), Open, and Close, ordered oldest
    first, with positive finite numeric prices. Limits: 365 bars, 64 KiB JSON.
    decision_index is zero-based and inclusive. Cash permits a missing or null
    entry_price; long requires a positive finite price. Expected actions are
    buy/hold in cash or sell/hold when long. All bars are validated
    before trimming. The caller retains the expected action; only fresh history
    dictionaries, position, and entry_price are returned for decide().
    """
    fields = {"bars", "decision_index", "position", "expected_action"}
    if (not isinstance(case, dict) or not fields <= case.keys()
            or case.keys() - fields - {"entry_price"}):
        raise ValueError("Provide bars, decision_index, position, expected_action, and optional entry_price only.")
    bars = case["bars"]
    if not isinstance(bars, list) or not bars:
        raise ValueError("bars must be a nonempty list.")
    if len(bars) > MAX_CASE_BARS:
        raise ValueError(f"Cases support at most {MAX_CASE_BARS} bars.")
    index = case["decision_index"]
    if type(index) is not int or not 0 <= index < len(bars):
        raise ValueError("decision_index must be an integer within the bars, starting at 0.")
    position = case["position"]
    if position not in ("cash", "long"):
        raise ValueError("position must be cash or long.")
    entry_price = case.get("entry_price")
    if position == "cash":
        if entry_price is not None:
            raise ValueError("entry_price must be absent or null when position is cash.")
    else:
        _validate_price(entry_price, "entry_price")
    allowed_actions = ("buy", "hold") if position == "cash" else ("sell", "hold")
    if case["expected_action"] not in allowed_actions:
        raise ValueError(f"expected_action for position {position} must be {' or '.join(allowed_actions)}.")

    previous_day = None
    for i, bar in enumerate(bars):
        if not isinstance(bar, dict) or set(bar) != {"date", "Open", "Close"}:
            raise ValueError(f"bars[{i}] must contain exactly date, Open, and Close.")
        value = bar["date"]
        try:
            if not isinstance(value, str) or len(value) != 10:
                raise ValueError
            day = date.fromisoformat(value)
            if day.isoformat() != value:
                raise ValueError
        except ValueError:
            raise ValueError(f"bars[{i}].date must be a valid YYYY-MM-DD date.") from None
        if previous_day is not None and day <= previous_day:
            raise ValueError("Bar dates must be unique and ordered from oldest to newest.")
        previous_day = day
        for field in ("Open", "Close"):
            _validate_price(bar[field], f"bars[{i}].{field}")

    encoded = json.dumps(case, allow_nan=False, separators=(",", ":")).encode("utf-8")
    if len(encoded) > MAX_CASE_BYTES:
        raise ValueError("Cases support at most 64 KiB of compact JSON.")

    return {
        "history": [{"date": bar["date"], "Open": bar["Open"], "Close": bar["Close"]}
                    for bar in bars[:index + 1]],
        "position": position,
        "entry_price": entry_price,
    }
