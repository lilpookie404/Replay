"""Container-only, one-bar-at-a-time rule reports over newline-delimited JSON.

The caller sends exactly {request_id, bar, position, entry_price}, then uses
read_action() to accept one matching {request_id, action} response before
sending another bar. Use a fresh, unpredictable request_id for every step;
it is excluded from the generated child's input, files, arguments, and environment.
Only received bars are retained;
future bars and expected answers must never be mounted or sent ahead of time.
Position and entry price come from the caller, which will own accounting.
Each decision runs in a fresh child with a copy of the received history.
Actions remain untrusted reports, not proof of how the rule produced them.
"""

import json
import math
import os
import selectors
import subprocess
import sys
import time
from datetime import date
from pathlib import Path
from tempfile import TemporaryDirectory


MAX_BARS = 365
MAX_FRAME_BYTES = 4096
MAX_INPUT_BYTES = 64 * 1024
MAX_CODE_BYTES = 64 * 1024
MAX_RESPONSE_BYTES = 256
STREAM_TIMEOUT_SECONDS = 120


def stream_container_command(name, image, inputs):
    """Host-only launcher: keep the existing restrictions with a stream budget."""
    from numeric_eval_runner import container_command

    command = container_command(name, image, inputs)
    command[command.index("--detach")] = "--interactive"
    command[command.index("25s")] = f"{STREAM_TIMEOUT_SECONDS}s"
    command[-1] = "/input/stream.py"
    return command


def read_action(process, request_id, position, timeout=25):
    """Host-only bounded framing check; reject noise before sending another bar.

    Frames use the worker's compact JSON format, with no surrounding output.
    A matching frame identifies this step, not the truth of the reported action.
    A later extra frame is rejected against the next step's fresh identifier.
    On shutdown the caller must also reject leftover output or a nonzero exit.
    """
    data = bytearray()
    deadline = time.monotonic() + timeout
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        selector.register(process.stderr, selectors.EVENT_READ)
        while b"\n" not in data:
            ready = selector.select(max(0, deadline - time.monotonic()))
            if not ready:
                raise RuntimeError("Rule stream response timed out.")
            for key, _ in ready:
                chunk = os.read(key.fd, MAX_RESPONSE_BYTES + 1 - len(data))
                if key.fileobj is process.stderr:
                    if chunk:
                        raise RuntimeError("Unexpected rule stream output.")
                    selector.unregister(key.fileobj)
                elif not chunk:
                    raise RuntimeError("Rule stream ended without a response.")
                else:
                    data.extend(chunk)
                    if len(data) > MAX_RESPONSE_BYTES:
                        raise RuntimeError("Unexpected rule stream output.")
        for key, _ in selector.select(0):
            if os.read(key.fd, MAX_RESPONSE_BYTES + 1):
                raise RuntimeError("Extra rule stream output.")

    line, _, extra = data.partition(b"\n")
    try:
        response = json.loads(line)
    except (ValueError, UnicodeDecodeError):
        raise RuntimeError("Unexpected rule stream output.") from None
    if (extra or not isinstance(response, dict)
            or set(response) != {"request_id", "action"}
            or response["request_id"] != request_id
            or response["action"] not in ("buy", "sell", "hold")
            or line != json.dumps(response, separators=(",", ":")).encode("utf-8")):
        raise RuntimeError("Unmatched or extra rule stream output.")
    action = response["action"]
    if (position, action) in (("cash", "sell"), ("long", "buy")):
        raise RuntimeError("Impossible rule stream action.")
    return action


def validate_step(message, previous_date):
    if not isinstance(message, dict) or set(message) != {"request_id", "bar", "position", "entry_price"}:
        raise ValueError("A step must contain only request_id, bar, position, and entry_price")
    identifier = message["request_id"]
    if (not isinstance(identifier, str) or len(identifier) != 64
            or any(char not in "0123456789abcdef" for char in identifier)):
        raise ValueError("Invalid request identifier")
    bar = message["bar"]
    if not isinstance(bar, dict) or set(bar) != {"date", "Open", "Close"}:
        raise ValueError("A bar must contain only date, Open, and Close")
    day = bar["date"]
    if (not isinstance(day, str) or len(day) != 10
            or date.fromisoformat(day).isoformat() != day
            or (previous_date is not None and day <= previous_date)):
        raise ValueError("Bar dates must be valid, unique, and ordered")
    position = message["position"]
    entry = message["entry_price"]
    if position not in ("cash", "long") or (position == "cash" and entry is not None):
        raise ValueError("Invalid position or entry price")
    prices = [bar["Open"], bar["Close"]]
    if position == "long":
        prices.append(entry)
    if any(type(value) not in (int, float) or value <= 0 or not math.isfinite(value)
           for value in prices):
        raise ValueError("Prices must be positive finite numbers")


def report_action(prepared):
    payload = json.dumps(prepared, allow_nan=False, separators=(",", ":")).encode("utf-8")
    if len(payload) > MAX_INPUT_BYTES:
        raise ValueError("Prepared history exceeds the input limit")
    with TemporaryDirectory(prefix="rule-step-") as directory:
        result = Path(directory) / "action"
        with (Path(directory) / "output").open("w+b") as output:
            completed = subprocess.run(
                [sys.executable, "-I", "-B", __file__, "--rule", str(result)],
                input=payload, stdout=output, stderr=subprocess.STDOUT, timeout=20,
            )
            if completed.returncode != 0 or output.seek(0, os.SEEK_END):
                raise ValueError("Rule failed or produced extra output")
        # Accept a well-formed reported action; arbitrary Python can forge this file.
        with result.open("rb") as output:
            action = output.read(5)
        if action not in (b"buy", b"sell", b"hold"):
            raise ValueError("Invalid reported action")
        action = action.decode("ascii")
        if (prepared["position"], action) in (("cash", "sell"), ("long", "buy")):
            raise ValueError("Impossible position action")
        return action


def main():
    if not Path("/.dockerenv").is_file() or os.getuid() == 0:
        raise RuntimeError("Rules require the unprivileged Docker runner")
    try:
        if len(sys.argv) == 3 and sys.argv[1] == "--rule":
            raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
            if len(raw) > MAX_INPUT_BYTES:
                raise ValueError("Prepared history exceeds the input limit")
            prepared = json.loads(raw)
            with Path("/input/rule.py").open("rb") as source:
                code = source.read(MAX_CODE_BYTES + 1)
            if not code.strip() or len(code) > MAX_CODE_BYTES:
                raise ValueError("Invalid rule source size")
            namespace = {"__name__": "generated_rule"}
            exec(compile(code.decode("utf-8"), "generated_rule.py", "exec"), namespace)
            action = namespace["decide"](prepared["history"], prepared["position"], prepared["entry_price"])
            if type(action) is not str or action not in ("buy", "sell", "hold"):
                raise ValueError("Rule must return buy, sell, or hold")
            Path(sys.argv[2]).write_bytes(action.encode("ascii"))
            return 0

        if len(sys.argv) != 1:
            raise ValueError("Invalid stream worker arguments")
        history = []
        while True:
            frame = sys.stdin.buffer.readline(MAX_FRAME_BYTES + 1)
            if not frame:
                return 0
            if len(frame) > MAX_FRAME_BYTES or not frame.endswith(b"\n") or len(history) >= MAX_BARS:
                raise ValueError("Invalid frame size or bar limit")
            message = json.loads(frame)
            validate_step(message, history[-1]["date"] if history else None)
            history.append(message["bar"])
            prepared = {"history": history, "position": message["position"],
                        "entry_price": message["entry_price"]}
            action = report_action(prepared)
            print(json.dumps({"request_id": message["request_id"], "action": action},
                             separators=(",", ":")), flush=True)
    except BaseException:
        # Fail closed without exposing generated exceptions or local paths.
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
