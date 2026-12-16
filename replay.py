import ast
import os
import re
from pathlib import Path

from dotenv import load_dotenv
from openai import (
    APIConnectionError,
    APITimeoutError,
    AuthenticationError,
    OpenAI,
    OpenAIError,
    RateLimitError,
)


def validate_response(text):
    blocks = list(re.finditer(
        r"^[ \t]*```python[ \t]*\r?\n(.*?)^[ \t]*```[ \t]*\r?$",
        text,
        re.MULTILINE | re.DOTALL,
    ))
    if not blocks:
        raise ValueError("AI response is missing a fenced Python code block.")
    if len(blocks) > 1:
        raise ValueError("AI response contains more than one Python code block; expected exactly one.")

    prose = re.sub(
        r"^[ \t]*```[^\n]*\n.*?^[ \t]*```[ \t]*\r?$",
        "",
        text,
        flags=re.MULTILINE | re.DOTALL,
    )
    if not any(
        line.strip(" \t#*:").lower() not in {"", "explanation", "code"}
        for line in prose.splitlines()
    ):
        raise ValueError("AI response is missing a plain-English explanation.")

    code = blocks[0].group(1)
    if not code.strip():
        raise ValueError("AI response contains an empty Python code block.")
    try:
        module = ast.parse(code)
    except SyntaxError as error:
        raise ValueError(
            f"AI response contains invalid Python (line {error.lineno}: {error.msg})."
        ) from error

    functions = [node for node in module.body
                 if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == "decide"]
    if len(functions) != 1 or not isinstance(functions[0], ast.FunctionDef):
        raise ValueError("AI response must contain exactly one top-level synchronous decide(history, position, entry_price) function.")
    parameters = functions[0].args
    if ([arg.arg for arg in parameters.posonlyargs + parameters.args]
            != ["history", "position", "entry_price"]
            or parameters.vararg or parameters.kwarg or parameters.kwonlyargs):
        raise ValueError("AI response decide function must have exactly the parameters history, position, entry_price, in that order.")

    explanation = "\n".join(
        line for line in prose.splitlines()
        if line.strip(" \t#*:").lower() not in {"explanation", "code"}
    ).strip()
    return explanation, code.strip("\r\n")


def parse_strategy_sections(text):
    text = text.replace("\r\n", "\n")
    _, code = validate_response(text)
    sections = re.search(
        r"(?ms)^[ \t]*## Brief[ \t]*\n(?P<brief>.*?)"
        r"^[ \t]*## Explanation[ \t]*\n(?P<explanation>.*?)"
        r"^[ \t]*## Code[ \t]*\n",
        text,
    )
    if not sections:
        raise ValueError("AI response is missing the brief or explanation section.")
    brief = sections.group("brief").strip()
    explanation = sections.group("explanation").strip()
    if not brief:
        raise ValueError("AI response has an empty brief.")
    if not explanation:
        raise ValueError("AI response has an empty explanation.")
    if brief.casefold() == explanation.casefold():
        raise ValueError("AI response repeated the brief as the explanation.")
    return brief, explanation, code


def request_strategy(client, idea):
    return client.responses.create(
        model="gpt-6-luna",
        instructions=(
            "Turn the user's trading idea into Python strategy code. "
            "Return exactly three sections in order: ## Brief, ## Explanation, "
            "and ## Code. Under ## Brief, give one or two short sentences "
            "that summarize the buy and sell idea in everyday language, "
            "without formulas or implementation details. Under ## Explanation, "
            "give the detailed reasoning with headings When it buys, When it "
            "sells, and Key assumptions. Do not repeat the Brief there. "
            "Explain technical terms briefly and avoid a line-by-line code "
            "walkthrough. Put Python inside one fenced ```python code block "
            "under ## Code. Define exactly one top-level synchronous function named "
            "decide(history, position, entry_price) with exactly those three "
            "parameters in that order. history is an ordered list of dictionaries "
            "representing daily Open/Close bars, ordered by date from oldest to newest "
            "through the current close. Each dictionary has exactly the keys 'date', "
            "'Open', and 'Close', for example "
            "{'date': '2025-01-02', 'Open': 100.0, 'Close': 101.0}. "
            "'date' is a YYYY-MM-DD string; 'Open' and 'Close' are numeric prices. "
            "Access bars by dictionary keys, not as a DataFrame; do not use future data. "
            "position is either 'cash' or 'long'. entry_price is the entry fill "
            "price only when long; when in cash it is None. Return exactly one "
            "of the strings 'buy', 'sell', or 'hold'. A trade would fill at the "
            "next open, never the current close. If there is no following bar, "
            "the trade would remain unfilled. Keep the explanation consistent "
            "with this timing and the decision function. Generate only the "
            "decision logic, without execution, trade logs, or P&L accounting. "
            "Wait for complete rolling windows before comparing indicators, "
            "unless the user explicitly requests a different warm-up rule. "
            "Validate rolling windows as positive integers before calculation; "
            "for fast and slow moving averages require slow >= fast. "
            "Return 'hold' while required indicator history is unavailable. "
            "Provide one complete implementation without placeholder logic. "
            "Check all execution paths for contradictions "
            "with the explanation and the user's requirements before responding. "
            "List any required dependencies. "
            "Do not execute the code or place trades."
        ),
        input=idea,
    )


def main():
    idea = input("Describe a trading idea: ").strip()
    if not idea:
        print("Please enter a trading idea.")
        return
    print(f"Your trading idea: {idea}")

    try:
        load_dotenv(Path(__file__).with_name(".env"))
    except (OSError, UnicodeError):
        print("Error: Could not read .env. Check its permissions and encoding.")
        return

    api_key = os.getenv("OPENAI_API_KEY", "").strip()
    if not api_key:
        print("Error: OPENAI_API_KEY is missing. Add it to your local .env file.")
        return

    try:
        with OpenAI(api_key=api_key, max_retries=0, timeout=120.0) as client:
            response = request_strategy(client, idea)
        if response.status != "completed" or not response.output_text.strip():
            print("Error: OpenAI returned an incomplete or empty response.")
            return
        try:
            parse_strategy_sections(response.output_text)
        except ValueError as error:
            print(f"Error: {error}")
        else:
            print(response.output_text)
    except AuthenticationError:
        print("Error: OpenAI rejected the API key. Check OPENAI_API_KEY in .env.")
    except RateLimitError:
        print("Error: OpenAI rate limit or quota reached. Check billing or try later.")
    except APITimeoutError:
        print("Error: OpenAI request timed out. Try again later.")
    except APIConnectionError:
        print("Error: Could not reach OpenAI. Check your connection or try later.")
    except OpenAIError:
        print("Error: OpenAI request failed. Check model access or try later.")


if __name__ == "__main__":
    main()
