"""Coordinate one-bar Docker decisions with trusted next-open accounting."""

import json
import secrets
import subprocess
import uuid
from pathlib import Path
from tempfile import TemporaryDirectory

from numeric_eval.rule_stream import read_action, stream_container_command
from numeric_eval_runner import image_id
from rule_history import account_history


def run_rule_history(code: str, bars: list[dict], starting_cash: float) -> dict:
    """Request each decision in order, supplying only bars seen so far and current state."""
    if not bars or len(bars) > 365:
        raise ValueError("History must contain between 1 and 365 bars.")
    if not isinstance(code, str) or not code.strip() or len(code.encode("utf-8")) > 64 * 1024:
        raise ValueError("Rule code must be nonblank and at most 64 KiB.")

    worker = Path(__file__).parent / "numeric_eval" / "rule_stream.py"
    with TemporaryDirectory(prefix="replay-history-") as directory:
        inputs = Path(directory).resolve()
        inputs.chmod(0o755)
        (inputs / "stream.py").write_bytes(worker.read_bytes())
        (inputs / "rule.py").write_text(code, encoding="utf-8")
        for path in inputs.iterdir():
            path.chmod(0o444)
        name = f"replay-history-{uuid.uuid4().hex}"
        process = subprocess.Popen(
            stream_container_command(name, image_id(), inputs),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        )
        decisions = []
        try:
            for index, bar in enumerate(bars):
                previous = account_history(bars[:index + 1], decisions + ["hold"], starting_cash)
                state = previous["daily"][-1]
                position = "long" if state["shares"] else "cash"
                entry_price = next(
                    (trade["price"] for trade in reversed(previous["trades"])
                     if trade["action"] == "buy"), None,
                ) if position == "long" else None
                request_id = secrets.token_hex(32)
                request = {
                    "request_id": request_id,
                    "bar": {"date": bar["date"], "Open": bar["Open"], "Close": bar["Close"]},
                    "position": position,
                    "entry_price": entry_price,
                }
                process.stdin.write(json.dumps(request, allow_nan=False, separators=(",", ":")).encode() + b"\n")
                process.stdin.flush()
                decisions.append(read_action(process, request_id, position))
            try:
                process.stdin.close()
            except (BrokenPipeError, OSError):
                pass
            tail, errors = process.communicate(timeout=25)
            if tail or errors or process.returncode != 0:
                raise RuntimeError("Rule stream failed or produced extra output.")
            return account_history(bars, decisions, starting_cash)
        finally:
            try:
                try:
                    if process.stdin and not process.stdin.closed:
                        process.stdin.close()
                except (BrokenPipeError, OSError):
                    pass
            finally:
                try:
                    removed = subprocess.run(["docker", "rm", "--force", name],
                                             capture_output=True, text=True, timeout=10)
                    if removed.returncode != 0:
                        raise RuntimeError("Could not remove the rule stream container.")
                finally:
                    if process.poll() is None:
                        process.kill()
                    try:
                        process.communicate(timeout=10)
                    finally:
                        for stream in (process.stdin, process.stdout, process.stderr):
                            if stream and not stream.closed:
                                try:
                                    stream.close()
                                except (BrokenPipeError, OSError):
                                    pass
