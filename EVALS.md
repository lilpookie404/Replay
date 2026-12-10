# Reviewing model responses

`python -m unittest` tests generation with fake API responses and includes real
Docker execution tests in `test_rule_check.py`. The full suite requires Docker
and the existing `replay-numeric-eval:1` image described below. It does not grade
saved model outputs or validate trading strategies.

When authorized, `python eval_runner.py` sends one request per case and saves
a new `eval_results_<timestamp>.jsonl` file. Each record includes the case and
its review criteria, raw response, API status, and any request error. New
records have `review_status: "pending"`, including completed API responses.

Review each response against the criteria stored in its result record. Those
criteria preserve what was requested for that run even if `eval_cases.json`
changes later. Trace the implementation rather than relying on its explanation:

- Check signal timestamps, fill prices, returns, and trade logs for agreement.
- Check final-bar branches for a fallback that violates next-bar execution.
- Check indicator warm-up periods and invalid window handling.
- Check open positions and unrealized P&L at the end of the data.
- Check both realized and unrealized fractional returns at `qty > 1`: divide
  currency P&L by `entry_price * qty`. For entry 100 and qty 2, exit 110 gives
  P&L 20 and return 0.10; an open trade marked at 105 gives P&L 10 and return
  0.05. Changing quantity must not change these fractional returns.
- Check summary denominators and empty win/loss groups as well as trade rows.
- Check for placeholder logic, discarded loops, and conflicting implementations.

The suite remains three requests. The `unfinished_open_trade` case also
covers non-unit quantities and a completed trade's return calculation.

Preserve the raw results. Record each manual verdict (`pass`, `fail`, or
`unresolved`) and its supporting findings in a separate
`eval_review_<timestamp>.json`, referencing the results file. A pass applies
only to that case's reviewed criteria. Leave uncertain verdicts unresolved.

The first run's user review is in `eval_review_20261117T184149440483Z.json`:
one case passed its listed window rules and two cases failed. The raw run has
been preserved. No generated code was executed during that review.

`ast.parse` checks Python syntax. Semantic review remains manual; these steps
do not establish trading correctness or authorize executing generated code.

## Separate numerical baseline check

`numeric_eval_runner.py` is a separate, explicitly invoked execution step. It
pins the reviewed run `eval_results_20261118T041241597328Z.jsonl` using its
static-review SHA-256. It refuses modified results, unreviewed outputs, missing
Docker, and missing sandbox images. It never falls back to host execution.
Earlier results and static reviews are preserved.

Build the sandbox image once with a running Docker engine, then run the check:

```sh
docker build -t replay-numeric-eval:1 numeric_eval
source .venv/bin/activate
python numeric_eval_runner.py
```

The image contains Python 3.12, NumPy 2.1.3, and pandas 2.2.3. These packages
are isolated from Replay's application environment and `requirements.txt`.
The build context excludes everything except the Dockerfile. Package downloads
happen during the image build; numerical containers have no external network.

Each reviewed response runs in its own non-root container, with a read-only
root and read-only staged code/fixtures. The project, `.env`, Docker socket,
and host credentials are not mounted. The container has no capabilities,
cannot gain privileges, and is capped at one CPU, 512 MB memory, 32 processes,
16 MB temporary storage, and 25 seconds of wall time. Logs are bounded to one
64 KB file. The host also times out waiting and removes its named container.
These controls reduce risk; containers and the Docker engine must remain patched.

`numeric_eval/fixtures.json` contains literal, hand-calculated expectations.
Windows are shortened to 2 and 3 for small fixtures, so this stage does not
establish correctness for every parameter choice. The main nine-bar fixture is:

| Bar index | Open | Close | Signal at Close | Fill at this Open |
|---|---|---|---|---|
| 0 | 100 | 100 | Warm-up | None |
| 1 | 100 | 100 | Warm-up | None |
| 2 | 100 | 98 | Previous slow MA unavailable | None |
| 3 | 100 | 102 | Equal averages | None |
| 4 | 100 | 104 | Buy | None |
| 5 | 100 | 96 | Sell | Buy |
| 6 | 110 | 98 | None | Sell |
| 7 | 100 | 102 | Buy | None |
| 8 | 100 | 105 | None | Buy, remains open |

At quantity 2, the closed trade earns 20 (return 0.10); the open trade earns
10 unrealized (return 0.05). Initial capital 200 ends at equity 230, return
0.15. The third response instead reports return on aggregate entry outlay:
30 / 400 = 0.075. Those are distinct denominators and are checked separately.
At quantity 1, currency P&L and initial capital halve; fractional returns stay
the same. Separate fixtures cover a closed loss, empty win/loss groups,
unfilled final-bar buys and sells, warm-up, equal windows, and invalid windows.

The stage saves a new `numeric_results_<timestamp>.jsonl` with observations,
individual check results, baseline/fixture/worker hashes, image ID, and package
versions. A mismatch makes the command exit nonzero. These results are separate
from API completion, mocked unit tests, and static-review verdicts.
Fixtures and the trusted worker are frozen at the start of each run, so edits
during execution cannot silently change later cases or their recorded hashes.

The numerical-runner unit tests check trusted comparison/runner code and mocked
Docker operations. They never execute the saved generated programs. The rule
challenge integration tests execute only their synthetic rule fixtures inside
Docker. Numerical success is limited to the fixtures and pinned runtime, not
trading suitability.

The first numerical run is `numeric_results_20261118T060903450073Z.jsonl`:
15 checks passed for each of the three responses (45 total), including both
quantities, fill timing, P&L/return reconciliation, open positions, warm-up,
and invalid windows. Its Python runtime was 3.12.16. The trusted isolation
probe passed all eight checks and is saved separately as
`numeric_sandbox_probe_20261118T060903449053Z.json`. All temporary containers
were removed. Static reviews and original model responses were not modified.

Docker references: [runtime restrictions](https://docs.docker.com/engine/containers/run/),
[security boundaries](https://docs.docker.com/engine/security/), and
[bounded logs](https://docs.docker.com/engine/logging/drivers/json-file/).

## Daily-price backtest

With the sandbox image built and Docker running:

```sh
source .venv/bin/activate
python backtest.py
```

Enter one ticker and exact `YYYY-MM-DD` start/end dates. Start is inclusive;
end is exclusive. `download_daily_prices` fetches adjusted daily Open/Close
prices from yfinance. At least 21 returned bars are required for the current
5/20 SMA crossover to compare both current and previous complete windows.

Chart reports support at most 365 returned daily bars. Longer histories are
rejected after download validation and before loading the baseline or starting
Docker; the web API returns a safe 400 error asking for a shorter date range.
The report keeps every daily equity and drawdown point without rounding or
downsampling. The worker uses compact JSON and checks its encoded size,
including the final newline, before printing: at most 48 KiB, leaving headroom
inside the existing 64 KiB Docker log limit. Oversized reports fail rather than
being truncated. Tests cover the 365-bar boundary, rejection of 366 and 700
bars, and exact encoded-size boundaries without a live download or Docker run.

This command runs the already reviewed and hash-pinned
`moving_average_execution_timing` strategy, using 5/20 windows and initial cash
100000. It prints a summary, trade count, actual data dates, parameters, and
provenance hashes. It does not generate a new strategy or place trades.

The host downloads and validates prices, then stages only the prices, their
date index, the pinned strategy, and the trusted container entry point. The
strategy runs in the same restricted offline Docker environment as the
numerical checks. Docker unavailability stops the flow without host execution.
Neither `.env` nor OpenAI is used in the download/backtest path.

Unit tests mock price-provider and Docker calls. A separate wiring check used
a mocked 25-bar download with the real sandbox: one open trade produced the
expected P&L of 20000 and account return of 0.20. This is test-only input;
the app has no sample-data fallback.

A live AAPL check requested 2025-01-01 through 2025-04-01 (exclusive). It
returned 60 bars, from 2025-01-02 through 2025-03-31, and one closed trade.
The actual summary key was `total_pnl`, with value -628.8905188715553;
`portfolio_return` was -0.006288905188715553. The run used the reviewed
5/20 strategy and initial cash 100000 inside the sandbox, without OpenAI or
trade placement. These values describe that historical download and period.

## Synthetic rule challenge

`rule_challenge.run_challenge(code, case)` validates the complete synthetic case
with `prepare_challenge_input()` before starting Docker. It stages only that
function's prepared history, position, and entry price in `input.json`, the
generated source in `rule.py`, and the trusted `numeric_eval/rule_check.py` worker
as `check.py`. The expected action, future bars, and project files are not
mounted. Rule source is limited to 64 KiB of UTF-8 text.

The worker uses the existing restricted image and container settings, including
the memory cap and 25-second wall-time limit. A child process inside the
container calls `decide()` with a 20-second timeout. The parent requires a zero
child exit status and a well-formed reported action in a temporary result file.
It reads at most five bytes and emits no report text: exit codes 10, 11, and 12
carry `buy`, `sell`, and `hold`. Selling while in cash and buying while already
long fail, checked against the original prepared position. Early child process
exits without a valid result fail. The host rejects any Docker log output,
including native descriptor writes, whitespace, and fake JSON reports.
Log rotation cannot hide extra output behind a legitimate report
because an accepted worker never prints one. Unhandled exceptions (including
Python `SystemExit`) and invalid direct return values fail. The host removes each
container even on failure. No generated code runs on the host, and there is no
fallback without Docker.

Run `.venv/bin/python -m unittest test_rule_check` for the real Docker tests, or
`.venv/bin/python -m unittest` for the complete suite. Docker and the prebuilt
image are required; these execution tests do not silently skip. Other challenge
tests inspect staged inputs with mocked Docker calls without executing code.

`test_rule_check.py` also runs three hand-written rule families against twelve
small, synthetic cases in real Docker. Expected actions are assigned explicitly
in the host-side test fixtures and compared with `run_challenge()`'s report:

| Rule family | Fixture rule | Hand-labeled cases |
| --- | --- | --- |
| Streak | Buy after three strictly rising close-to-close moves while in cash; sell after three falling moves while long. | Rising: buy; falling: sell; equal close breaks the streak: hold; short history: hold. |
| Crossover | Buy on a fresh upward 2/3 SMA cross; sell on a fresh downward cross. | Upward cross: buy; downward cross: sell; already above without a new cross: hold; incomplete previous window: hold. |
| Breakout | Buy above the prior three closes' maximum; sell below their minimum. | Above prior high: buy; below prior low: sell; equal to prior high: hold; short history: hold. |

One additional Docker test uses `compare_challenge()` with deliberately wrong
rules and reuses three hand-labeled hold cases: the streak rule buys after only
two rises, the crossover rule buys while fast is already above slow without a
new cross, and the breakout rule buys when the close equals the prior high.
For each, the host asserts `expected_action` is `hold`, `reported_action` is
`buy`, and `match` is `false`. All start in cash, so the reported buys are valid
position actions and produce mismatches rather than sandbox failures.

The expected labels remain outside the container. Rule source is never executed
on the host, and these tests use neither OpenAI nor downloaded market prices.
This is Stage 1 coverage of those particular fixtures and reported actions, not
proof that every generated strategy is correct or that a rule is verified.

This local prototype keeps arbitrary Python and accepts a well-formed reported
action. Replay cannot prove how the rule produced it or that `decide()` returned
normally. Generated code can write to its result file and exit with status zero;
`test_well_formed_report_is_accepted_without_proving_a_return` demonstrates this
accepted limitation. Docker restrictions limit what arbitrary code can access;
they do not make its report trustworthy.

`compare_challenge()` calls `run_challenge()` and, after Docker finishes,
compares the reported action with the expected label in trusted host code. The
label stays outside the container. It returns the expected and reported actions,
a match boolean, the decision date, and the SHA-256 hash of the exact UTF-8 code
bytes tested. A match means only “this code reported the expected action for
this case,” not “the rule is verified.”

`POST /api/check-rule` accepts a JSON object containing exactly `code` and
`case`, calls `compare_challenge()`, and returns its comparison result. It does
not generate code or call OpenAI. This route limits the request body to 256 KiB
before JSON parsing, including streamed bodies without a Content-Length header.
Invalid input, including oversized requests, returns a safe JSON 400; Docker
and worker failures return a generic JSON 503 without exception text or local
paths. The page starts with three sample bars and supports one editable case
with 1–365 bars. Add bar appends a blank row; Remove last bar keeps at least one
row. Decision-day choices follow the visible bars, preserving the selection
when possible and otherwise moving it to the last remaining bar. The page sends
the case and current generated code when the user chooses Check generated rule.
Placeholder code cannot be sent. Editing the case or starting another idea
clears the previous comparison; responses for older inputs are discarded.
The page checks the returned actions,
decision date, match flag, and full code hash before displaying the comparison
and a shortened hash. The existing generation and SMA API routes are unchanged.

Save case reuses `readCase()` to validate the visible case and requires a name
of 1–100 characters and a nonblank trading idea. Cases are grouped by the
trimmed, case-sensitive idea text, independent of code generation. Multiple
named cases can belong to one idea; duplicate trimmed, case-sensitive names
within that idea are rejected instead of overwritten. Loading restores all bars
and decision fields and clears the old comparison, including pending responses.

Browser `localStorage` key `replay.challengeCases` contains `schema_version: 1`
and a `cases` array. Each entry contains exactly `idea`, `name`, and `case`;
generated code and comparison results are never stored. Saved records and cases
are validated before loading or writing. Malformed or unsupported data is left
unchanged with a visible error. Unavailable or full storage also shows an error
without claiming success. These cases are local to this browser and origin and
can be lost when browser data is cleared; local saving is not a durable backup.

Export cases downloads all saved ideas and cases as `replay-cases-v1.json`,
using the same version 1 schema and validation as local storage. It includes
trading idea text, as disclosed next to the controls, but no generated code or
results. Keep a copy of the downloaded file outside browser storage.

Import cases accepts a JSON file up to 5 MiB, checked before reading or parsing.
Export uses the same size ceiling so it cannot produce an oversized backup that
this UI refuses to restore. The import validates the complete incoming
collection, rereads existing storage after loading the file, and validates the
entire merged collection before one storage write. Unsupported schema versions,
malformed JSON, invalid records or cases, and duplicate idea-and-name pairs
(within the file or against existing storage) reject the entire import. Nothing
is replaced, dropped, or partially imported. Read failures and storage-full
failures show a visible error and leave existing cases unchanged. Backup and
restore do not call an API, generate code, execute rules, or retest saved cases.

Retest saved cases takes a snapshot of every saved case under the current idea
and checks each against the current generated code through `/api/check-rule`,
one request at a time. It requires ready generated code and at least one saved
case. Single-case checks and retesting cannot overlap. Each response must have
the expected label, valid reported action, matching decision date, consistent
match flag, and the full SHA-256 hash of the submitted code.

The page shows completed/total progress and pass, mismatch, and error counts.
API failures, connection failures, and invalid reports count as errors; remaining
cases still run. The first mismatch includes its saved name, expected/reported
actions, decision date, and saved bars, including a note that later bars remain
excluded from rule input. A pass means only that the code reported the expected
action for that case; the strategy is not verified.

Changing the idea, starting or completing another generation, or changing the
saved collection clears the temporary results and stops further requests from
the old run. An in-flight request may finish, but its stale response is ignored.
Editing the unsaved form does not change the saved snapshot. Retest results and
code are never written into saved cases or backups. Regeneration does not start
retesting automatically; the user chooses Retest saved cases again.

Run `node --test test_generate.js test_challenge.js` for the generation and
challenge script tests. These use mocked requests without executing rule code.

## Stage 2: hand-calculated next-open example

Start in cash with $1,200 and zero shares, with no fees. An up day means
Close > Open; a down day means Close < Open. At each daily close, buy on an
up day while in cash, sell on a down day while long, and otherwise hold.
Use only history through that close. A buy uses all available cash; a sell
closes the entire position. Decisions fill at the next bar's Open, before
that bar's close decision. A decision alone does not change cash or shares.

| Day | Open / Close | Fill at Open | Decision at Close | Closing cash | Closing shares | Closing equity |
| --- | --- | --- | --- | ---: | ---: | ---: |
| Day 1 | 100 / 100 | None | Hold: flat day, in cash | $1,200 | 0 | $1,200 |
| Day 2 | 100 / 110 | None | Buy: up day, in cash | $1,200 | 0 | $1,200 |
| Day 3 | 120 / 125 | Buy 10 shares at $120 | Hold: up day, already long | $0 | 10 | $1,250 |
| Day 4 | 130 / 120 | None | Sell: down day, long | $0 | 10 | $1,200 |
| Day 5 | 115 / 120 | Sell 10 shares at $115 | Buy: up day, in cash; cannot fill | $1,150 | 0 | $1,150 |

The buy decided at Day 2 close fills at Day 3 Open: $1,200 / $120 = 10
shares, with entry price $120 and no cash remaining. Day 3 closing equity
is 10 × $125 = $1,250. The Day 4 sell decision leaves those shares held
through that close, where equity is 10 × $120 = $1,200.

The sell decided at Day 4 close fills at Day 5 Open: 10 × $115 = $1,150
cash. The one completed round trip loses $50: 10 × ($115 − $120).
Final equity is $1,150, a return of −$50 / $1,200 = −4.1667% (rounded).
Day 5's buy signal has no next bar, so it cannot fill; the example ends
in cash with zero shares, without inventing a fill at Day 5 close.

`rule_history.account_history()` now accounts for supplied decisions without
executing generated code. It returns daily cash, whole shares, and closing equity,
plus actual next-open fills. `test_rule_history.py` covers this calculation,
leftover cash, impossible position actions, and numeric limits; unsupported
arithmetic or non-finite monetary outputs raise a clear `ValueError`.
Safely obtaining decisions from generated code remains a separate step.
