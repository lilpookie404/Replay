"""Container-only worker: accepted reports use exit codes 10, 11, and 12."""

import json
import os
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory


def main():
    if not Path("/.dockerenv").is_file() or os.getuid() == 0:
        raise RuntimeError("Rules require the unprivileged Docker runner")

    try:
        prepared = json.loads(Path("/input/input.json").read_text(encoding="utf-8"))
        if not isinstance(prepared, dict) or set(prepared) != {"history", "position", "entry_price"}:
            raise ValueError("Rule input must contain only prepared decision arguments")
        if len(sys.argv) == 3 and sys.argv[1] == "--rule":
            code = Path("/input/rule.py").read_text(encoding="utf-8")
            namespace = {"__name__": "generated_rule"}
            exec(compile(code, "generated_rule.py", "exec"), namespace)
            action = namespace["decide"](prepared["history"], prepared["position"], prepared["entry_price"])
            if type(action) is not str or action not in ("buy", "sell", "hold"):
                raise ValueError("Rule must return buy, sell, or hold")
            Path(sys.argv[2]).write_bytes(action.encode("ascii"))
            return 0

        if len(sys.argv) != 1:
            raise ValueError("Invalid rule worker arguments")
        with TemporaryDirectory(prefix="rule-result-") as directory:
            result = Path(directory) / "action"
            # Accept a well-formed reported action; we cannot prove how the rule produced it.
            completed = subprocess.run(
                [sys.executable, "-I", "-B", __file__, "--rule", str(result)],
                stdin=subprocess.DEVNULL, timeout=20,
            )
            if completed.returncode != 0:
                return 1
            with result.open("rb") as output:
                action = output.read(5)
            if action not in (b"buy", b"sell", b"hold"):
                return 1
            if (prepared["position"], action) in (("cash", b"sell"), ("long", b"buy")):
                return 1
        return {b"buy": 10, b"sell": 11, b"hold": 12}[action]
    except BaseException:
        # Unhandled rule exceptions fail, including SystemExit and KeyboardInterrupt.
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
