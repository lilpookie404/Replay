import os
import unittest
from io import StringIO
from types import SimpleNamespace
from unittest.mock import Mock, patch

from openai import APITimeoutError

import replay


DECIDE_CODE = "def decide(history, position, entry_price):\n    return 'hold'"


def strategy_response():
    return (
        "## Brief\nBuy when the fast average crosses above the slow average.\n\n"
        "## Explanation\nBuy on the 5/20 crossover and sell on the reverse crossover.\n\n"
        f"## Code\n```python\n{DECIDE_CODE}\nraise RuntimeError('Generated code was executed')\n```"
    )


class ReplayTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(
            patch.dict(os.environ, {"OPENAI_API_KEY": "fake-key-for-tests"}, clear=True)
        )
        self.load_dotenv = self.enterContext(patch("replay.load_dotenv"))
        self.openai = self.enterContext(patch("replay.OpenAI"))
        self.output = self.enterContext(patch("sys.stdout", new_callable=StringIO))

    def test_space_padded_idea_is_trimmed(self):
        fake_response = SimpleNamespace(
            status="completed",
            output_text=strategy_response(),
        )
        request = self.openai.return_value.__enter__.return_value.responses.create
        request.return_value = fake_response

        with patch(
            "builtins.input", return_value="  Buy when the price breaks above resistance.  "
        ):
            replay.main()

        self.assertIn(
            "Your trading idea: Buy when the price breaks above resistance.\n",
            self.output.getvalue(),
        )
        self.assertIn(fake_response.output_text, self.output.getvalue())
        request.assert_called_once()
        self.assertEqual(
            request.call_args.kwargs["input"],
            "Buy when the price breaks above resistance.",
        )

    def test_strategy_request_asks_for_a_short_readable_explanation(self):
        client = Mock()
        replay.request_strategy(client, "Buy a breakout.")

        instructions = client.responses.create.call_args.kwargs["instructions"]
        self.assertIn("## Brief", instructions)
        self.assertIn("## Explanation", instructions)
        self.assertIn("one or two short sentences", instructions)
        self.assertIn("When it buys", instructions)
        self.assertIn("When it sells", instructions)
        self.assertIn("Key assumptions", instructions)

    def test_strategy_request_defines_the_decide_contract(self):
        client = Mock()
        replay.request_strategy(client, "Buy a breakout.")

        instructions = client.responses.create.call_args.kwargs["instructions"]
        for requirement in [
            "decide(history, position, entry_price)", "daily Open/Close", "current close",
            "ordered list of dictionaries", "oldest to newest", "'date'", "YYYY-MM-DD",
            "'Open'", "'Close'", "numeric prices",
            "{'date': '2025-01-02', 'Open': 100.0, 'Close': 101.0}",
            "'cash'", "'long'", "entry_price", "'buy'", "'sell'", "'hold'", "next open",
        ]:
            with self.subTest(requirement=requirement):
                self.assertIn(requirement, instructions)

    def test_valid_decide_function_is_validated_without_execution(self):
        code = DECIDE_CODE + "\nraise RuntimeError('Validation must not execute code')"
        text = f"Explanation: Hold until a signal.\n```python\n{code}\n```"

        self.assertEqual(replay.validate_response(text), ("Explanation: Hold until a signal.", code))

    def test_missing_decide_function_is_rejected(self):
        for code in [
            "signals = []",
            "def strategy(history, position, entry_price):\n    return 'hold'",
            "def wrapper():\n    def decide(history, position, entry_price):\n        return 'hold'",
            "class Strategy:\n    def decide(history, position, entry_price):\n        return 'hold'",
            "async def decide(history, position, entry_price):\n    return 'hold'",
        ]:
            with self.subTest(code=code):
                with self.assertRaisesRegex(ValueError, "decide"):
                    replay.validate_response(f"Explanation: Hold.\n```python\n{code}\n```")

    def test_wrong_decide_parameters_are_rejected(self):
        for parameters in [
            "history, position", "prices, position, entry_price",
            "history, entry_price, position", "history, position, entry_price, extra",
            "history, position, entry_price, *args", "history, position, entry_price, **kwargs",
            "history, position, *, entry_price", "history, position, entry_price, *, extra=None",
        ]:
            with self.subTest(parameters=parameters):
                code = f"def decide({parameters}):\n    return 'hold'"
                with self.assertRaisesRegex(ValueError, "parameters"):
                    replay.validate_response(f"Explanation: Hold.\n```python\n{code}\n```")

    def test_duplicate_top_level_decide_functions_are_rejected(self):
        wrong_parameters = "def decide(history):\n    return 'hold'"
        asynchronous = "async def decide(history, position, entry_price):\n    return 'hold'"
        for first, second in [
            (DECIDE_CODE, DECIDE_CODE), (DECIDE_CODE, wrong_parameters),
            (wrong_parameters, DECIDE_CODE), (DECIDE_CODE, asynchronous),
            (asynchronous, DECIDE_CODE),
        ]:
            with self.subTest(first=first, second=second):
                text = f"Explanation: Hold.\n```python\n{first}\n\n{second}\n```"
                with self.assertRaisesRegex(ValueError, "exactly one top-level.*decide"):
                    replay.validate_response(text)

    def test_invalid_python_in_decide_is_rejected(self):
        text = "Explanation: Hold.\n```python\ndef decide(history, position, entry_price)\n    return 'hold'\n```"
        with self.assertRaisesRegex(ValueError, "invalid Python"):
            replay.validate_response(text)

    def test_parses_distinct_brief_explanation_and_code(self):
        text = (
            "## Brief\nBuy after a breakout and sell when the trend weakens.\n\n"
            "## Explanation\n### When it buys\nIt waits for the next day's open.\n\n"
            f"## Code\n```python\n{DECIDE_CODE}\n```"
        )
        for response in [text, text.replace("\n", "\r\n")]:
            with self.subTest(response=response):
                self.assertEqual(
                    replay.parse_strategy_sections(response),
                    (
                        "Buy after a breakout and sell when the trend weakens.",
                        "### When it buys\nIt waits for the next day's open.",
                        DECIDE_CODE,
                    ),
                )

    def test_rejects_missing_or_repeated_brief(self):
        for text in [
            f"## Explanation\nBuy after a breakout.\n## Code\n```python\n{DECIDE_CODE}\n```",
            "## Brief\nBuy after a breakout.\n## Explanation\nBuy after a breakout.\n"
            f"## Code\n```python\n{DECIDE_CODE}\n```",
        ]:
            with self.subTest(text=text):
                with self.assertRaisesRegex(ValueError, "brief"):
                    replay.parse_strategy_sections(text)

    def test_empty_answer_requests_an_idea(self):
        with patch("builtins.input", return_value=""):
            replay.main()

        self.assertEqual(self.output.getvalue(), "Please enter a trading idea.\n")
        self.openai.assert_not_called()
        self.load_dotenv.assert_not_called()

    def test_response_rejects_missing_sections_and_invalid_python(self):
        cases = [
            ("Explanation: Buy on a breakout.", "Python code block"),
            ("Explanation: Buy.\n```javascript\nconst signals = [];\n```", "Python code block"),
            ("Explanation: Buy.\n```python\nsignals = []", "Python code block"),
            ("```python\nsignals = []\n```", "explanation"),
            ("Explanation:\n\nCode:\n```python\nsignals = []\n```", "explanation"),
            ("## Explanation\n\n## Code\n```python\nsignals = []\n```", "explanation"),
            ("Explanation: Buy.\n```python\n\n```", "empty"),
            ("Explanation: Buy.\n```python\ndef strategy(:\n    pass\n```", "invalid Python"),
            (
                "Explanation: Buy.\n```python\nsignals = []\n```\n"
                "```python\ndef strategy(:\n    pass\n```",
                "more than one Python code block",
            ),
        ]
        for response, error in cases:
            with self.subTest(response=response):
                with self.assertRaisesRegex(ValueError, error):
                    replay.validate_response(response)

    def test_extracts_explanation_and_code_before_or_after_prose(self):
        code = DECIDE_CODE
        cases = [
            (
                "## Explanation\nBuy on a breakout.\n\n## Code\n"
                f"```python\n{code}\n```",
                "Buy on a breakout.",
            ),
            (
                f"```python\n{code}\n```\n"
                "Explanation: Buy on a breakout.",
                "Explanation: Buy on a breakout.",
            ),
            (
                "Buy on a breakout.\n\n"
                f"```python\n{code}\n```\n"
                "\nExit when the price falls.",
                "Buy on a breakout.\n\n\n\nExit when the price falls.",
            ),
        ]
        for text, explanation in cases:
            with self.subTest(text=text):
                self.assertEqual(replay.validate_response(text), (explanation, code))

    def test_rejects_multiple_python_blocks_even_when_both_are_valid(self):
        text = (
            "Explanation: Buy on a breakout.\n"
            "```python\nsignals = []\n```\n"
            "```python\ntrades = []\n```"
        )
        with self.assertRaisesRegex(ValueError, "more than one Python code block"):
            replay.validate_response(text)

    def test_invalid_python_is_not_displayed(self):
        request = self.openai.return_value.__enter__.return_value.responses.create
        request.return_value = SimpleNamespace(
            status="completed",
            output_text="Explanation: Buy.\n```python\ndef strategy(:\n    pass\n```",
        )
        with patch("builtins.input", return_value="Buy on a breakout."):
            replay.main()

        self.assertIn("Error: AI response contains invalid Python", self.output.getvalue())
        self.assertNotIn("def strategy(:", self.output.getvalue())

    def test_generated_code_is_printed_without_execution(self):
        request = self.openai.return_value.__enter__.return_value.responses.create
        for idea in ["Buy the 5/20 SMA crossover.", "Buy below RSI 30, sell above 70."]:
            with self.subTest(idea=idea):
                response_text = strategy_response()
                request.return_value = SimpleNamespace(status="completed", output_text=response_text)
                with patch("builtins.input", return_value=idea):
                    replay.main()

                self.assertIn(response_text, self.output.getvalue())

    def test_model_backtest_claim_is_not_part_of_parsed_strategy(self):
        text = strategy_response().replace(
            "Buy when the fast average crosses above the slow average.", "Buy below RSI 30."
        ).replace(
            "Buy on the 5/20 crossover and sell on the reverse crossover.", "Sell above RSI 70."
        )
        text += '\n## Backtest specification\n```json\n{"type":"sma_crossover","fast":5,"slow":20}\n```'

        self.assertEqual(replay.parse_strategy_sections(text), (
            "Buy below RSI 30.", "Sell above RSI 70.",
            DECIDE_CODE + "\nraise RuntimeError('Generated code was executed')",
        ))

    def test_request_timeout_shows_clear_error(self):
        request = self.openai.return_value.__enter__.return_value.responses.create
        request.side_effect = APITimeoutError(request=Mock())

        with patch("builtins.input", return_value="Buy on a breakout."):
            replay.main()

        self.assertIn("Error: OpenAI request timed out.", self.output.getvalue())


if __name__ == "__main__":
    unittest.main()
