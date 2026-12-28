import hashlib
import math
import os
import subprocess
from pathlib import Path

from dotenv import load_dotenv
from flask import Flask, jsonify, render_template, request
from openai import OpenAI, OpenAIError
from werkzeug.exceptions import BadRequest, RequestEntityTooLarge, TooManyRequests
from werkzeug.middleware.proxy_fix import ProxyFix

import backtest
import request_limits
import rule_challenge
from rule_stream_runner import run_rule_history
from replay import parse_strategy_sections, request_strategy


app = Flask(__name__)
if os.getenv("REPLAY_BEHIND_PROXY") == "1":
    # Use the visitor address set by our one proxy; otherwise ignore the header.
    app.wsgi_app = ProxyFix(app.wsgi_app, x_for=1, x_proto=0)
MAX_CHALLENGE_REQUEST_BYTES = 256 * 1024
MAX_IDEA_CHARACTERS = 10_000
app.config["MAX_CONTENT_LENGTH"] = MAX_CHALLENGE_REQUEST_BYTES

SAFE_BACKTEST_INPUT_ERRORS = {
    backtest.HISTORY_LIMIT_ERROR,
    "Ticker must be a nonblank string.",
    "Enter a single stock ticker.",
    "Start and end dates are required as ISO date strings (YYYY-MM-DD).",
    "Start and end dates must be valid ISO dates (YYYY-MM-DD).",
    "Start and end dates must use YYYY-MM-DD.",
    "Start date must be before end date.",
    "The 5/20 crossover backtest needs at least 21 daily bars.",
}


@app.errorhandler(TooManyRequests)
def too_many_requests(error):
    return jsonify(error=error.description), 429, {"Retry-After": str(error.retry_after)}


@app.errorhandler(RequestEntityTooLarge)
def request_too_large(error):
    return jsonify(error="Requests support at most 256 KiB."), 413


@app.get("/")
def index():
    return render_template("index.html")


@app.post("/api/generate")
def generate():
    payload = request.get_json(silent=True)
    idea = payload.get("idea") if isinstance(payload, dict) else None
    if not isinstance(idea, str) or not idea.strip():
        return jsonify(error="Please enter a trading idea as text."), 400
    idea = idea.strip()
    if len(idea) > MAX_IDEA_CHARACTERS:
        return jsonify(error=f"Trading ideas support at most {MAX_IDEA_CHARACTERS:,} characters."), 400

    try:
        load_dotenv(Path(__file__).with_name(".env"))
    except (OSError, UnicodeError):
        return jsonify(error="Could not read the server's .env file."), 500

    api_key = os.getenv("OPENAI_API_KEY", "").strip()
    if not api_key:
        return jsonify(error="OPENAI_API_KEY is missing from the server configuration."), 503

    try:
        with (request_limits.generation.run(),
              OpenAI(api_key=api_key, max_retries=0, timeout=120.0) as client):
            response = request_strategy(client, idea)
    except OpenAIError:
        return jsonify(error="OpenAI request failed. Check server configuration or try again."), 502

    text = response.output_text
    if response.status != "completed" or not isinstance(text, str) or not text.strip():
        return jsonify(error="OpenAI returned an incomplete or empty response."), 502
    try:
        brief, explanation, code = parse_strategy_sections(text)
    except ValueError as error:
        return jsonify(error=str(error)), 502

    return jsonify(text=text, brief=brief, explanation=explanation, code=code)


@app.post("/api/check-rule")
def check_rule():
    # One extra byte detects oversized streams before JSON parsing.
    request.max_content_length = MAX_CHALLENGE_REQUEST_BYTES + 1
    try:
        body = request.stream.read(MAX_CHALLENGE_REQUEST_BYTES + 1)
        if len(body) > MAX_CHALLENGE_REQUEST_BYTES:
            raise RequestEntityTooLarge()
        if not request.is_json:
            return jsonify(error="Provide only code and case as a JSON object."), 400
        payload = app.json.loads(body)
    except RequestEntityTooLarge:
        return jsonify(error="Rule challenge requests support at most 256 KiB."), 400
    except (BadRequest, ValueError, RecursionError):
        return jsonify(error="Provide a valid JSON object with only code and case."), 400
    if not isinstance(payload, dict) or set(payload) != {"code", "case"}:
        return jsonify(error="Provide only code and case as a JSON object."), 400

    try:
        with request_limits.rule_checks.run():
            result = rule_challenge.compare_challenge(payload["code"], payload["case"])
    except ValueError:
        return jsonify(error="Invalid rule challenge inputs."), 400
    except (OSError, RuntimeError, subprocess.SubprocessError):
        return jsonify(error="Rule challenge is unavailable. Try again later."), 503
    return jsonify(result)


@app.post("/api/run-rule-history")
def run_rule_history_api():
    request.max_content_length = MAX_CHALLENGE_REQUEST_BYTES + 1
    try:
        body = request.stream.read(MAX_CHALLENGE_REQUEST_BYTES + 1)
        if len(body) > MAX_CHALLENGE_REQUEST_BYTES:
            return jsonify(error="Rule history requests support at most 256 KiB."), 400
        if not request.is_json:
            return jsonify(error="Provide rule history inputs as a JSON object."), 400
        payload = app.json.loads(body)
    except RequestEntityTooLarge:
        return jsonify(error="Rule history requests support at most 256 KiB."), 400
    except (BadRequest, ValueError, RecursionError):
        return jsonify(error="Provide valid JSON rule history inputs."), 400
    fields = {"code", "ticker", "start_date", "end_date", "starting_cash"}
    if not isinstance(payload, dict) or set(payload) != fields:
        return jsonify(error="Provide only code, ticker, start_date, end_date, and starting_cash."), 400
    code = payload["code"]
    try:
        valid_code = (isinstance(code, str) and bool(code.strip())
                      and len(code.encode("utf-8")) <= rule_challenge.MAX_RULE_BYTES)
    except UnicodeEncodeError:
        valid_code = False
    if not valid_code:
        return jsonify(error="Code must be nonblank UTF-8 text within the 64 KiB limit."), 400
    if any(not isinstance(payload[field], str) or not payload[field].strip()
           for field in ("ticker", "start_date", "end_date")):
        return jsonify(error="Ticker and ISO start/end dates are required."), 400
    cash = payload["starting_cash"]
    try:
        valid_cash = type(cash) in (int, float) and cash > 0 and math.isfinite(cash)
    except OverflowError:
        valid_cash = False
    if not valid_cash:
        return jsonify(error="starting_cash must be a positive finite number."), 400

    try:
        with request_limits.historical_runs.run():
            prices = backtest.download_daily_prices(payload["ticker"], payload["start_date"], payload["end_date"])
            if prices.empty:
                return jsonify(error="No daily prices were found for that date range."), 400
            if len(prices) > 365:
                return jsonify(error="Rule history supports at most 365 daily bars."), 400
            bars = [
                {"date": day.date().isoformat(), "Open": float(row["Open"]), "Close": float(row["Close"])}
                for day, row in prices.iterrows()
            ]
            report = run_rule_history(code, bars, cash)
    except RuntimeError as error:
        if str(error).startswith("No daily prices returned for "):
            return jsonify(error="No daily prices were found for that date range."), 400
        return jsonify(error="Rule history runner is unavailable. Try again later."), 503
    except ValueError:
        return jsonify(error="Invalid rule history inputs or price data."), 400
    except (OSError, subprocess.SubprocessError):
        return jsonify(error="Rule history runner is unavailable. Try again later."), 503

    return jsonify({**report, "ticker": payload["ticker"].strip().upper(),
                    "start_date": payload["start_date"], "end_date": payload["end_date"],
                    "code_sha256": hashlib.sha256(code.encode("utf-8")).hexdigest()})


@app.post("/api/backtest-example")
def backtest_example():
    payload = request.get_json(silent=True)
    fields = {"example_strategy", "ticker", "start_date", "end_date"}
    if not isinstance(payload, dict) or set(payload) != fields:
        return jsonify(error="Provide only example_strategy, ticker, start_date, and end_date as a JSON object."), 400
    if payload["example_strategy"] != "reviewed_sma_5_20":
        return jsonify(error="Choose the reviewed_sma_5_20 example strategy."), 400
    if any(not isinstance(payload[field], str) or not payload[field].strip()
           for field in ("ticker", "start_date", "end_date")):
        return jsonify(error="Ticker, start_date, and end_date must be nonblank text."), 400

    try:
        with request_limits.historical_runs.run():
            report = backtest.run_backtest(payload["ticker"], payload["start_date"], payload["end_date"])
    except ValueError as error:
        message = str(error)
        return jsonify(error=message if message in SAFE_BACKTEST_INPUT_ERRORS else "Invalid backtest inputs."), 400
    except (OSError, RuntimeError, subprocess.SubprocessError):
        return jsonify(error="Reviewed-example backtest is unavailable. Check price-data availability and the local sandbox, then try again."), 503

    return jsonify({key: value for key, value in report.items() if key != "generated_code_executed"})


@app.post("/api/backtest-sma")
def backtest_sma():
    payload = request.get_json(silent=True)
    fields = {"ticker", "start_date", "end_date", "fast", "slow"}
    if not isinstance(payload, dict) or set(payload) != fields:
        return jsonify(error="Provide only ticker, start_date, end_date, fast, and slow as a JSON object."), 400
    if any(not isinstance(payload[field], str) or not payload[field].strip()
           for field in ("ticker", "start_date", "end_date")):
        return jsonify(error="Ticker, start_date, and end_date must be nonblank text."), 400
    fast, slow = payload["fast"], payload["slow"]
    if type(fast) is not int or type(slow) is not int or not 2 <= fast < slow <= 100:
        return jsonify(error="fast and slow must be integers satisfying 2 <= fast < slow <= 100."), 400

    try:
        with request_limits.historical_runs.run():
            report = backtest.run_backtest(
                payload["ticker"], payload["start_date"], payload["end_date"], fast=fast, slow=slow
            )
    except ValueError as error:
        message = str(error)
        safe_errors = SAFE_BACKTEST_INPUT_ERRORS | {
            f"The {fast}/{slow} crossover backtest needs at least {slow + 1} daily bars."
        }
        return jsonify(error=message if message in safe_errors else "Invalid backtest inputs."), 400
    except (OSError, RuntimeError, subprocess.SubprocessError):
        return jsonify(error="SMA backtest is unavailable. Check price-data availability and the local sandbox, then try again."), 503

    return jsonify({key: value for key, value in report.items() if key != "generated_code_executed"})


if __name__ == "__main__":
    app.run(host="127.0.0.1", debug=False, load_dotenv=False)
