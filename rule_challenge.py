"""Validate synthetic cases and run rules with answer-free input in Docker."""

import hashlib
import json
import math
import subprocess
import uuid
from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory

from numeric_eval_runner import container_command, image_id


MAX_CASE_BARS = 365
MAX_CASE_BYTES = 64 * 1024
MAX_RULE_BYTES = 64 * 1024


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


def run_challenge(code: str, case: dict) -> str:
    """Return one rule action from restricted Docker; never execute on the host."""
    prepared = prepare_challenge_input(case)
    if not isinstance(code, str) or not code.strip():
        raise ValueError("Rule code must be nonblank Python text.")
    code_bytes = code.encode("utf-8")
    if len(code_bytes) > MAX_RULE_BYTES:
        raise ValueError("Rule code supports at most 64 KiB of UTF-8 text.")
    image = image_id()
    worker = Path(__file__).with_name("numeric_eval") / "rule_check.py"
    worker_bytes = worker.read_bytes()
    with TemporaryDirectory(prefix="replay-rule-") as directory:
        inputs = Path(directory).resolve()
        inputs.chmod(0o755)
        (inputs / "input.json").write_text(
            json.dumps(prepared, allow_nan=False, separators=(",", ":")), encoding="utf-8"
        )
        (inputs / "rule.py").write_bytes(code_bytes)
        (inputs / "check.py").write_bytes(worker_bytes)
        for path in inputs.iterdir():
            path.chmod(0o444)
        action = _run_rule_container(image, inputs)
        if (prepared["position"], action) in (("cash", "sell"), ("long", "buy")):
            raise RuntimeError("Rule action is invalid for the starting position.")
        return action


def compare_challenge(code: str, case: dict) -> dict:
    """Compare an untrusted report for this case only; this does not verify the rule."""
    reported_action = run_challenge(code, case)
    expected_action = case["expected_action"]
    return {
        "expected_action": expected_action,
        "reported_action": reported_action,
        "match": reported_action == expected_action,
        "decision_date": case["bars"][case["decision_index"]]["date"],
        "code_sha256": hashlib.sha256(code.encode("utf-8")).hexdigest(),
    }


def _run_rule_container(image, inputs):
    name = f"replay-rule-{uuid.uuid4().hex}"
    try:
        subprocess.run(container_command(name, image, inputs),
                       check=True, capture_output=True, text=True, timeout=15)
        waited = subprocess.run(["docker", "wait", name], check=True,
                                capture_output=True, text=True, timeout=30)
        # Successful workers are silent, so even rotated logs cannot hide extra output behind a report.
        logs = subprocess.run(["docker", "logs", name], check=True,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=10)
        if logs.stdout:
            raise RuntimeError("Rule produced extra output.")
        action = {"10": "buy", "11": "sell", "12": "hold"}.get(waited.stdout.strip())
        if action is None:
            raise RuntimeError("Rule execution failed.")
        return action
    finally:
        subprocess.run(["docker", "rm", "--force", name],
                       check=True, capture_output=True, timeout=10)
