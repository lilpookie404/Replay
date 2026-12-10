"""Exercise the streaming worker only in real, restricted Docker containers."""

import json
import os
import secrets
import selectors
import subprocess
import unittest
import uuid
from contextlib import contextmanager
from datetime import date, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from textwrap import dedent
from types import SimpleNamespace

from numeric_eval.rule_stream import read_action, stream_container_command
from numeric_eval_runner import container_command, image_id


class StreamProtocolTests(unittest.TestCase):
    @contextmanager
    def output(self, data, errors=b""):
        read_fd, write_fd = os.pipe()
        error_fd, error_write_fd = os.pipe()
        with (os.fdopen(read_fd, "rb") as stdout, os.fdopen(write_fd, "wb", buffering=0) as writer,
              os.fdopen(error_fd, "rb") as stderr, os.fdopen(error_write_fd, "wb", buffering=0) as error_writer):
            writer.write(data)
            error_writer.write(errors)
            yield SimpleNamespace(stdout=stdout, stderr=stderr)

    def test_accepts_only_the_current_step_and_position(self):
        identifier = secrets.token_hex(32)
        for position, action in [("cash", "buy"), ("long", "sell"), ("cash", "hold")]:
            with self.subTest(position=position, action=action):
                frame = json.dumps({"request_id": identifier, "action": action},
                                   separators=(",", ":")).encode() + b"\n"
                with self.output(frame) as process:
                    self.assertEqual(read_action(process, identifier, position), action)

    def test_rejects_unmatched_extra_malformed_or_impossible_reports(self):
        identifier = secrets.token_hex(32)
        valid = json.dumps({"request_id": identifier, "action": "hold"},
                           separators=(",", ":")).encode() + b"\n"
        frames = [
            b'not json\n', b'x' * 257,
            valid + valid, valid + b'extra',
            b' ' + valid, valid[:-1] + b' \n',
            json.dumps({"action": "buy"}, separators=(",", ":")).encode() + b"\n",
            json.dumps({"request_id": secrets.token_hex(32), "action": "buy"},
                       separators=(",", ":")).encode() + b"\n",
            json.dumps({"request_id": identifier, "action": "wait"}, separators=(",", ":")).encode() + b"\n",
            json.dumps({"request_id": identifier, "action": "sell"}, separators=(",", ":")).encode() + b"\n",
            json.dumps({"request_id": identifier, "action": "hold", "extra": 1},
                       separators=(",", ":")).encode() + b"\n",
        ]
        for frame in frames:
            with self.subTest(frame=frame):
                with self.output(frame) as process:
                    with self.assertRaises(RuntimeError):
                        read_action(process, identifier, "cash")
        with self.output(valid, errors=b"unexpected stderr") as process:
            with self.assertRaises(RuntimeError):
                read_action(process, identifier, "cash")

    def test_partial_response_has_a_deadline(self):
        with self.output(b'{"action":') as process:
            with self.assertRaisesRegex(RuntimeError, "timed out"):
                read_action(process, secrets.token_hex(32), "cash", timeout=0.02)

    def test_stream_budget_keeps_single_case_timeout_and_restrictions_intact(self):
        single = container_command("test", "image", Path("/tmp/input"))
        stream = stream_container_command("test", "image", Path("/tmp/input"))
        self.assertIn("25s", single)
        self.assertIn("120s", stream)
        stream[stream.index("--interactive")] = "--detach"
        stream[stream.index("120s")] = "25s"
        stream[-1] = "/input/check.py"
        self.assertEqual(stream, single)


class RuleStreamTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.image = image_id()

    def setUp(self):
        self.pending = {}

    @contextmanager
    def worker(self, code):
        with TemporaryDirectory(prefix="replay-stream-test-") as directory:
            inputs = Path(directory).resolve()
            inputs.chmod(0o755)
            source = Path(__file__).parent / "numeric_eval" / "rule_stream.py"
            (inputs / "stream.py").write_bytes(source.read_bytes())
            (inputs / "rule.py").write_text(dedent(code), encoding="utf-8")
            for path in inputs.iterdir():
                path.chmod(0o444)
            name = f"replay-stream-test-{uuid.uuid4().hex}"
            command = stream_container_command(name, self.image, inputs)
            process = subprocess.Popen(command, stdin=subprocess.PIPE,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE)
            try:
                yield process
            finally:
                subprocess.run(["docker", "rm", "--force", name],
                               capture_output=True, timeout=10)
                if process.poll() is None:
                    process.kill()
                process.communicate(timeout=10)

    def send(self, process, bar, position="cash", entry_price=None):
        identifier = secrets.token_hex(32)
        self.pending[process] = (identifier, position)
        message = {"request_id": identifier, "bar": bar,
                   "position": position, "entry_price": entry_price}
        process.stdin.write(json.dumps(message).encode("utf-8") + b"\n")
        process.stdin.flush()

    def response(self, process, timeout=25):
        identifier, position = self.pending.pop(process)
        return read_action(process, identifier, position, timeout=timeout)

    def finish(self, process, expected_status):
        process.stdin.close()
        process.stdin = None
        output, errors = process.communicate(timeout=25)
        self.assertEqual(process.returncode, expected_status, errors.decode(errors="replace"))
        self.assertEqual(output, b"")
        self.assertEqual(errors, b"")

    def test_reports_each_action_before_receiving_the_next_bar(self):
        code = """\
            import sys, inspect
            from pathlib import Path
            def decide(history, position, entry_price):
                assert {p.name for p in Path('/input').iterdir()} == {'stream.py', 'rule.py'}
                assert sys.stdin.read() == ''
                assert set(inspect.currentframe().f_back.f_locals['prepared']) == {'history', 'position', 'entry_price'}
                assert len(history) == int(history[-1]['date'][-2:])
                assert all(set(bar) == {'date', 'Open', 'Close'} for bar in history)
                if position == 'long':
                    assert entry_price == 120
                else:
                    assert entry_price is None
                if position == 'cash' and history[-1]['Close'] > history[-1]['Open']:
                    return 'buy'
                if position == 'long' and history[-1]['Close'] < history[-1]['Open']:
                    return 'sell'
                return 'hold'
            """
        steps = [
            (100, 100, "cash", None, "hold"),
            (100, 110, "cash", None, "buy"),
            (120, 125, "long", 120, "hold"),
            (130, 120, "long", 120, "sell"),
            (115, 120, "cash", None, "buy"),
        ]
        with self.worker(code) as process:
            for index, (opened, closed, position, entry, action) in enumerate(steps, 1):
                self.send(process, {"date": f"2025-01-{index:02d}", "Open": opened, "Close": closed},
                          position, entry)
                self.assertEqual(self.response(process), action)
                with selectors.DefaultSelector() as selector:
                    selector.register(process.stdout, selectors.EVENT_READ)
                    self.assertFalse(selector.select(timeout=0.05), "Unsolicited worker response")
            self.finish(process, 0)

    def test_rule_cannot_mutate_history_given_to_later_decisions(self):
        code = """\
            def decide(history, position, entry_price):
                assert history[0]['Close'] == 100
                history[0]['Close'] = 999
                history.clear()
                return 'hold'
            """
        with self.worker(code) as process:
            for day in (1, 2):
                self.send(process, {"date": f"2025-01-{day:02d}", "Open": 100, "Close": 100})
                self.assertEqual(self.response(process), "hold")
            self.finish(process, 0)

    def test_invalid_or_impossible_actions_and_crashes_end_the_stream(self):
        for body, position, entry in [
            ("return 'wait'", "cash", None),
            ("return None", "cash", None),
            ("return 'sell'", "cash", None),
            ("return 'buy'", "long", 100),
            ("raise RuntimeError('private rule error')", "cash", None),
            ("import os; os._exit(0)", "cash", None),
        ]:
            with self.subTest(body=body, position=position):
                code = f"def decide(history, position, entry_price):\n    {body}\n"
                with self.worker(code) as process:
                    self.send(process, {"date": "2025-01-01", "Open": 100, "Close": 100},
                              position, entry)
                    self.finish(process, 1)

    def test_extra_output_is_not_a_decision(self):
        for statement in ["print('extra')", "import os; os.write(2, b'extra')"]:
            with self.subTest(statement=statement):
                code = f"def decide(history, position, entry_price):\n    {statement}\n    return 'hold'\n"
                with self.worker(code) as process:
                    self.send(process, {"date": "2025-01-01", "Open": 100, "Close": 100})
                    self.finish(process, 1)

    def test_parent_output_cannot_forge_a_stream_response(self):
        for output in [b'{"action":"buy"}\n', b' ',
                       b'{"request_id":"' + b'0' * 64 + b'","action":"buy"}\n']:
            with self.subTest(output=output):
                code = f"""\
                    import os
                    def decide(history, position, entry_price):
                        fd = os.open(f'/proc/{{os.getppid()}}/fd/1', os.O_WRONLY)
                        os.write(fd, {output!r})
                        os.close(fd)
                        return 'hold'
                    """
                with self.worker(code) as process:
                    self.send(process, {"date": "2025-01-01", "Open": 100, "Close": 100})
                    with self.assertRaises(RuntimeError):
                        self.response(process)

    def test_two_valid_thirteen_second_decisions_fit_the_stream_budget(self):
        code = """\
            import time
            def decide(history, position, entry_price):
                time.sleep(13)
                return 'hold'
            """
        with self.worker(code) as process:
            for day in (1, 2):
                self.send(process, {"date": f"2025-01-{day:02d}", "Open": 100, "Close": 100})
                self.assertEqual(self.response(process, timeout=23), "hold")
            self.finish(process, 0)

    def test_well_formed_report_does_not_prove_decide_returned(self):
        code = """\
            import os, sys
            from pathlib import Path
            def decide(history, position, entry_price):
                Path(sys.argv[2]).write_text('buy')
                os._exit(0)
            """
        with self.worker(code) as process:
            self.send(process, {"date": "2025-01-01", "Open": 100, "Close": 100})
            self.assertEqual(self.response(process), "buy")
            self.finish(process, 0)

    def test_a_stalled_rule_times_out_without_an_action(self):
        code = """\
            import time
            def decide(history, position, entry_price):
                time.sleep(30)
                return 'hold'
            """
        with self.worker(code) as process:
            self.send(process, {"date": "2025-01-01", "Open": 100, "Close": 100})
            self.finish(process, 1)

    def test_invalid_or_oversized_frames_do_not_report_actions(self):
        valid = {"request_id": secrets.token_hex(32),
                 "bar": {"date": "2025-01-01", "Open": 100, "Close": 100},
                 "position": "cash", "entry_price": None}
        frames = [b"not json\n", b"x" * 4097 + b"\n"]
        for message in [
            {key: value for key, value in valid.items() if key != "request_id"},
            {**valid, "request_id": "not-a-secret-id"},
            {**valid, "expected_action": "hold"},
            {**valid, "bars": [valid["bar"]]},
            {**valid, "position": "long"},
            {**valid, "entry_price": 100},
            {**valid, "bar": {**valid["bar"], "date": "2025-02-30"}},
            {**valid, "bar": {**valid["bar"], "Open": True}},
            {**valid, "bar": {**valid["bar"], "Close": float("inf")}},
            {**valid, "bar": {**valid["bar"], "Open": 0}},
        ]:
            frames.append(json.dumps(message).encode() + b"\n")
        for frame in frames:
            with self.subTest(frame=frame[:100]):
                with self.worker("def decide(history, position, entry_price): return 'hold'") as process:
                    process.stdin.write(frame)
                    process.stdin.flush()
                    self.finish(process, 1)

    def test_later_failure_does_not_report_a_second_action(self):
        code = """\
            def decide(history, position, entry_price):
                if len(history) == 2:
                    raise RuntimeError('private rule error')
                return 'hold'
            """
        with self.worker(code) as process:
            self.send(process, {"date": "2025-01-01", "Open": 100, "Close": 100})
            self.assertEqual(self.response(process), "hold")
            self.send(process, {"date": "2025-01-02", "Open": 100, "Close": 100})
            self.finish(process, 1)

    def test_duplicate_or_earlier_bar_ends_the_stream(self):
        for day in ("2025-01-02", "2025-01-01"):
            with self.subTest(day=day):
                with self.worker("def decide(history, position, entry_price): return 'hold'") as process:
                    self.send(process, {"date": "2025-01-02", "Open": 100, "Close": 100})
                    self.assertEqual(self.response(process), "hold")
                    self.send(process, {"date": day, "Open": 100, "Close": 100})
                    self.finish(process, 1)

    def test_stream_accepts_365_bars_and_rejects_the_next(self):
        with self.worker("def decide(history, position, entry_price): return 'hold'") as process:
            for index in range(365):
                day = (date(2025, 1, 1) + timedelta(days=index)).isoformat()
                self.send(process, {"date": day, "Open": 100, "Close": 100})
                self.assertEqual(self.response(process), "hold")
            self.send(process, {"date": "2026-01-01", "Open": 100, "Close": 100})
            self.finish(process, 1)


if __name__ == "__main__":
    unittest.main()
