import os
import unittest
from io import StringIO
from types import SimpleNamespace
from unittest.mock import Mock, patch

from openai import APITimeoutError

import replay


def strategy_response():
    return (
        "## Brief\nBuy when the fast average crosses above the slow average.\n\n"
        "## Explanation\nBuy on the 5/20 crossover and sell on the reverse crossover.\n\n"
        "## Code\n```python\nraise RuntimeError('Generated code was executed')\n```"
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

    def test_parses_distinct_brief_explanation_and_code(self):
        text = (
            "## Brief\nBuy after a breakout and sell when the trend weakens.\n\n"
            "## Explanation\n### When it buys\nIt waits for the next day's open.\n\n"
            "## Code\n```python\nsignals = []\n```"
        )
        for response in [text, text.replace("\n", "\r\n")]:
            with self.subTest(response=response):
                self.assertEqual(
                    replay.parse_strategy_sections(response),
                    (
                        "Buy after a breakout and sell when the trend weakens.",
                        "### When it buys\nIt waits for the next day's open.",
                        "signals = []",
                    ),
                )

    def test_rejects_missing_or_repeated_brief(self):
        for text in [
            "## Explanation\nBuy after a breakout.\n## Code\n```python\nsignals = []\n```",
            "## Brief\nBuy after a breakout.\n## Explanation\nBuy after a breakout.\n"
            "## Code\n```python\nsignals = []\n```",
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
        code = "def strategy():\n    return []"
        cases = [
            (
                "## Explanation\nBuy on a breakout.\n\n## Code\n"
                "```python\ndef strategy():\n    return []\n```",
                "Buy on a breakout.",
            ),
            (
                "```python\ndef strategy():\n    return []\n```\n"
                "Explanation: Buy on a breakout.",
                "Explanation: Buy on a breakout.",
            ),
            (
                "Buy on a breakout.\n\n"
                "```python\ndef strategy():\n    return []\n```\n"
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
            "raise RuntimeError('Generated code was executed')",
        ))

    def test_request_timeout_shows_clear_error(self):
        request = self.openai.return_value.__enter__.return_value.responses.create
        request.side_effect = APITimeoutError(request=Mock())

        with patch("builtins.input", return_value="Buy on a breakout."):
            replay.main()

        self.assertIn("Error: OpenAI request timed out.", self.output.getvalue())


if __name__ == "__main__":
    unittest.main()
