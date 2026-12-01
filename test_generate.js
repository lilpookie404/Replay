const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const script = readFileSync(`${__dirname}/static/generate.js`, "utf8");

function setup(fetch) {
  function element(tagName = "div") {
    return {
      tagName,
      children: [],
      value: "  Buy a breakout.  ",
      disabled: false,
      hidden: false,
      open: false,
      attributes: {},
      listeners: {},
      get textContent() { return this.children.map((child) => child.textContent).join(""); },
      set textContent(value) { this.children = value ? [{ textContent: value }] : []; },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; },
      addEventListener(name, listener) { this.listeners[name] = listener; },
      showModal() { this.open = true; },
      close() { this.open = false; },
      set innerHTML(value) { assert.fail("Generated content must not be rendered as HTML."); },
    };
  }
  const elements = {};
  for (const id of [
    "idea", "generate-strategy", "generation-error", "explanation-output", "code-output",
    "explanation-placeholder", "code-note", "brief-status", "brief-idea", "brief-summary",
    "example-strategy", "run-example-backtest", "ticker", "start-date", "end-date",
    "example-error", "example-error-dialog", "results-status", "metric-total-return",
    "metric-final-equity", "metric-max-drawdown", "metric-win-rate", "metric-trades",
    "equity-chart", "equity-chart-empty", "equity-chart-values", "equity-chart-dates",
    "drawdown-chart", "drawdown-chart-empty", "drawdown-chart-values", "drawdown-chart-dates",
  ]) {
    elements[id] = element();
  }
  elements["generate-strategy"].textContent = "Generate strategy";
  elements["explanation-output"].textContent = "Previous explanation";
  elements["code-output"].textContent = "previous_code = True";
  elements["example-strategy"].checked = false;
  elements["example-strategy"].value = "reviewed_sma_5_20";
  elements["run-example-backtest"].disabled = true;
  elements["run-example-backtest"].textContent = "Run example backtest";
  elements.ticker.value = " aapl ";
  elements["start-date"].value = "2025-01-01";
  elements["end-date"].value = "2025-04-01";
  elements["results-status"].textContent = "No example run yet";
  for (const id of ["metric-total-return", "metric-final-equity", "metric-win-rate", "metric-trades"]) {
    elements[id].textContent = "—";
  }
  elements["metric-max-drawdown"].textContent = "Unavailable";
  for (const name of ["equity", "drawdown"]) {
    elements[`${name}-chart`].setAttribute("hidden", "");
    elements[`${name}-chart-dates`].textContent = "Trading dates";
  }
  runInNewContext(script, { document: {
    getElementById: (id) => elements[id],
    createElement: (tagName) => element(tagName),
    createElementNS: (namespaceURI, tagName) => Object.assign(element(tagName), { namespaceURI }),
    createTextNode: (textContent) => ({ tagName: "#text", textContent }),
  }, fetch });
  const click = elements["generate-strategy"].listeners.click;
  assert.equal(typeof click, "function", "Generate strategy must have a click handler.");
  return { elements, click, exampleClick: elements["run-example-backtest"].listeners.click };
}

test("generation sends JSON, prevents duplicate requests, and renders results as text", async () => {
  let finish;
  const requests = [];
  const { elements, click } = setup((url, options) => {
    requests.push({ url, options });
    return new Promise((resolve) => { finish = resolve; });
  });
  const pending = click();
  const button = elements["generate-strategy"];
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "Generating...");
  assert.equal(button.attributes["aria-busy"], "true");
  assert.equal(elements["explanation-output"].textContent, "");
  assert.equal(elements["code-output"].textContent, "");
  assert.equal(elements["brief-status"].textContent, "Awaiting generation");
  await click();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/generate");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(requests[0].options.body), { idea: "  Buy a breakout.  " });

  const explanation = "<img src=x onerror=alert(1)> Buy a breakout.";
  const brief = "Buy after a breakout.";
  const code = "raise RuntimeError('Display only')\n# <script>alert(1)</script>";
  elements.idea.value = "Another idea typed while waiting.";
  finish({ ok: true, json: async () => ({ brief, explanation, code }) });
  await pending;
  assert.equal(elements["explanation-output"].textContent, explanation);
  assert.equal(elements["code-output"].textContent, code);
  assert.equal(elements["brief-status"].textContent, "Generated");
  assert.equal(elements["brief-idea"].textContent, "Buy a breakout.");
  assert.equal(elements["brief-summary"].textContent, brief);
  assert.equal(elements["explanation-placeholder"].hidden, true);
  assert.equal(elements["code-note"].textContent, "Generated code is for inspection only.");
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "Generate strategy");
  assert.equal(button.attributes["aria-busy"], undefined);
});

test("explanation formats headings, paragraphs, lists, and inline terms safely", async () => {
  const explanation = "## Entry rules\nBuy after the signal.\n\n- Use **next-day Open**.\n- Requires `pandas`.\n\n## Assumptions\n<img src=x onerror=alert(1)> remains text.";
  const { elements, click } = setup(async () => ({
    ok: true,
    json: async () => ({ brief: "Buy after a signal.", explanation, code: "signals = []" }),
  }));
  await click();
  const blocks = elements["explanation-output"].children;
  assert.deepEqual(blocks.map((block) => block.tagName), ["h4", "p", "ul", "h4", "p"]);
  assert.deepEqual(blocks[2].children.map((item) => item.tagName), ["li", "li"]);
  assert.deepEqual(blocks[2].children[0].children.map((part) => part.tagName), ["#text", "strong", "#text"]);
  assert.equal(blocks[2].children[1].children[1].tagName, "code");
  assert.equal(blocks[4].textContent, "<img src=x onerror=alert(1)> remains text.");
  assert.equal(elements["brief-summary"].textContent.includes("**"), false);
});

test("empty input shows an error without sending a request", async () => {
  const { elements, click } = setup(() => assert.fail("Empty ideas must not make requests."));
  elements.idea.value = "   ";
  await click();
  assert.match(elements["generation-error"].textContent, /enter a trading idea/i);
  assert.equal(elements["explanation-output"].textContent, "Previous explanation");
  assert.equal(elements["code-output"].textContent, "previous_code = True");
  assert.equal(elements["generate-strategy"].disabled, false);
});

test("API errors appear beside the button with previous results cleared", async () => {
  const { elements, click } = setup(async () => ({
    ok: false,
    json: async () => ({ error: "OpenAI request failed. Try again." }),
  }));
  await click();
  assert.equal(elements["generation-error"].textContent, "OpenAI request failed. Try again.");
  assert.equal(elements["explanation-output"].textContent, "");
  assert.equal(elements["code-output"].textContent, "");
  assert.equal(elements["generate-strategy"].disabled, false);
});

test("connection failures restore the button and leave previous results cleared", async () => {
  const { elements, click } = setup(async () => { throw new Error("Connection refused"); });
  await click();
  assert.match(elements["generation-error"].textContent, /could not generate/i);
  assert.equal(elements["explanation-output"].textContent, "");
  assert.equal(elements["code-output"].textContent, "");
  assert.equal(elements["generate-strategy"].textContent, "Generate strategy");
  assert.equal(elements["generate-strategy"].disabled, false);
});

test("malformed responses leave both result panels cleared", async () => {
  for (const response of [
    { ok: true, json: async () => { throw new Error("Invalid JSON"); } },
    { ok: true, json: async () => ({ explanation: "Missing code" }) },
    { ok: true, json: async () => ({ explanation: "Missing brief", code: "signals = []" }) },
    { ok: true, json: async () => ({ explanation: "", code: "" }) },
  ]) {
    const { elements, click } = setup(async () => response);
    await click();
    assert.match(elements["generation-error"].textContent, /could not generate/i);
    assert.equal(elements["explanation-output"].textContent, "");
    assert.equal(elements["code-output"].textContent, "");
    assert.equal(elements["generate-strategy"].disabled, false);
  }
});

test("a retry clears the previous error and can display a successful response", async () => {
  let attempt = 0;
  const { elements, click } = setup(async () => {
    attempt += 1;
    return attempt === 1
      ? { ok: false, json: async () => ({ error: "Try again." }) }
      : { ok: true, json: async () => ({ brief: "Buy.", explanation: "Buy after a signal.", code: "signals = []" }) };
  });
  await click();
  assert.equal(elements["generation-error"].textContent, "Try again.");
  await click();
  assert.equal(elements["generation-error"].textContent, "");
  assert.equal(elements["code-output"].textContent, "signals = []");
});

test("success followed by failure restores the initial placeholder and note", async () => {
  let attempt = 0;
  let finish;
  const { elements, click } = setup(() => {
    attempt += 1;
    return attempt === 1
      ? Promise.resolve({ ok: true, json: async () => ({ brief: "Buy.", explanation: "Buy after a signal.", code: "signals = []" }) })
      : new Promise((resolve) => { finish = resolve; });
  });
  await click();
  assert.equal(elements["explanation-placeholder"].hidden, true);
  assert.equal(elements["code-note"].textContent, "Generated code is for inspection only.");

  elements.idea.value = "Sell on a breakdown.";
  const pending = click();
  assert.equal(elements["explanation-output"].textContent, "");
  assert.equal(elements["code-output"].textContent, "");
  assert.equal(elements["explanation-placeholder"].hidden, false);
  assert.equal(elements["code-note"].textContent, "Awaiting your first idea.");
  assert.equal(elements["brief-status"].textContent, "Awaiting generation");
  assert.equal(elements["brief-idea"].textContent, "Your submitted idea will appear here.");
  assert.equal(elements["brief-summary"].textContent, "Generate a strategy to see a quick overview.");

  finish({ ok: false, json: async () => ({ error: "OpenAI request failed." }) });
  await pending;
  assert.equal(elements["explanation-output"].textContent, "");
  assert.equal(elements["code-output"].textContent, "");
  assert.equal(elements["explanation-placeholder"].hidden, false);
  assert.equal(elements["code-note"].textContent, "Awaiting your first idea.");
  assert.equal(elements["brief-status"].textContent, "Awaiting generation");
  assert.equal(elements["brief-idea"].textContent, "Your submitted idea will appear here.");
  assert.equal(elements["generation-error"].textContent, "OpenAI request failed.");
  assert.equal(elements["generate-strategy"].disabled, false);
});

test("generation never selects or starts the separate reviewed example", async () => {
  for (const checked of [false, true]) {
    for (const backtest_spec of [{ type: "sma_crossover", fast: 5, slow: 20 }, { type: "unsupported" }]) {
      const requests = [];
      const { elements, click } = setup(async (url) => {
        requests.push(url);
        return { ok: true, json: async () => ({
          brief: "Buy below RSI 30.", explanation: "Sell above RSI 70.",
          code: "raise RuntimeError('Display only')", backtest_spec,
        }) };
      });
      elements["example-strategy"].checked = checked;
      elements["example-strategy"].listeners.change();
      await click();
      assert.equal(elements["example-strategy"].checked, checked);
      assert.equal(elements["run-example-backtest"].disabled, !checked);
      assert.deepEqual(requests, ["/api/generate"]);
    }
  }
});

function exampleSetup(fetch) {
  const ui = setup(fetch);
  assert.equal(typeof ui.exampleClick, "function", "The reviewed example needs a click handler.");
  ui.elements["example-strategy"].checked = true;
  ui.elements["example-strategy"].listeners.change();
  return ui;
}

function exampleReport() {
  return {
    ticker: "AAPL", trade_count: 8,
    summary: { initial_cash: 100000, total_pnl: 12567, portfolio_return: 0.12567, win_rate: 0.625 },
    equity_curve: [
      { date: "2025-01-07", value: 112567 }, { date: "2025-01-02", value: 100000 },
      { date: "2025-01-06", value: 90000 }, { date: "2025-01-03", value: 120000 },
    ],
    drawdown_curve: [
      { date: "2025-01-03", value: 0 }, { date: "2025-01-07", value: -0.06194166666666667 },
      { date: "2025-01-02", value: 0 }, { date: "2025-01-06", value: -0.25 },
    ],
    max_drawdown: 0.25,
  };
}

function assertEmptyResults(elements) {
  for (const id of ["metric-total-return", "metric-final-equity", "metric-win-rate", "metric-trades"]) {
    assert.equal(elements[id].textContent, "—", id);
  }
  assert.equal(elements["metric-max-drawdown"].textContent, "Unavailable");
  for (const name of ["equity", "drawdown"]) {
    assert.equal(elements[`${name}-chart`].children.length, 0);
    assert.equal(elements[`${name}-chart`].attributes.hidden, "");
    assert.equal(elements[`${name}-chart-empty`].hidden, false);
    assert.equal(elements[`${name}-chart-dates`].textContent, "Trading dates");
  }
}

test("example starts unchecked and cannot run until explicitly chosen", async () => {
  const { elements, exampleClick } = setup(() => assert.fail("An unchecked example must not run."));
  assert.equal(elements["example-strategy"].checked, false);
  assert.equal(elements["run-example-backtest"].disabled, true);
  assert.equal(typeof exampleClick, "function");
  await exampleClick();
  assert.match(elements["example-error"].textContent, /choose.*example/i);
  assert.equal(elements["example-error-dialog"].open, true);
  elements["example-strategy"].checked = true;
  elements["example-strategy"].listeners.change();
  assert.equal(elements["run-example-backtest"].disabled, false);
  elements["example-strategy"].checked = false;
  elements["example-strategy"].listeners.change();
  assert.equal(elements["run-example-backtest"].disabled, true);
});

test("example requires a ticker and both dates before making a request", async () => {
  for (const field of ["ticker", "start-date", "end-date"]) {
    const { elements, exampleClick } = exampleSetup(() => assert.fail("Missing inputs must not run."));
    elements[field].value = "   ";
    await exampleClick();
    assert.match(elements["example-error"].textContent, /ticker.*dates/i);
    assert.equal(elements["example-error-dialog"].open, true);
    assert.equal(elements["run-example-backtest"].disabled, false);
  }
});

test("missing inputs after success clear the previous charts, metrics, and status without another request", async () => {
  for (const field of ["ticker", "start-date", "end-date"]) {
    let requests = 0;
    const { elements, exampleClick } = exampleSetup(async () => {
      requests += 1;
      return { ok: true, json: async () => exampleReport() };
    });
    await exampleClick();
    plottedPoints(elements["equity-chart"]);
    plottedPoints(elements["drawdown-chart"]);
    assert.match(elements["results-status"].textContent, /example complete/i);

    elements[field].value = "   ";
    await exampleClick();

    assertEmptyResults(elements);
    assert.equal(elements["results-status"].textContent, "No example run yet");
    assert.match(elements["example-error"].textContent, /ticker.*dates/i);
    assert.equal(elements["example-error-dialog"].open, true);
    assert.equal(requests, 1);
    assert.equal(elements["run-example-backtest"].disabled, false);
    assert.equal(elements["example-strategy"].checked, true);
    assert.equal(elements["explanation-output"].textContent, "Previous explanation");
    assert.equal(elements["code-output"].textContent, "previous_code = True");
  }
});

test("example sends only its four fields, clears results, and prevents duplicate requests", async () => {
  let finish;
  const requests = [];
  const { elements, exampleClick } = exampleSetup((url, options) => {
    requests.push({ url, options });
    return new Promise((resolve) => { finish = resolve; });
  });
  elements["metric-total-return"].textContent = "Old return";
  elements["metric-final-equity"].textContent = "Old equity";
  const pending = exampleClick();
  const button = elements["run-example-backtest"];
  assertEmptyResults(elements);
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "Running example...");
  assert.equal(button.attributes["aria-busy"], "true");
  assert.match(elements["results-status"].textContent, /running/i);
  await exampleClick();
  elements["example-strategy"].checked = false;
  elements["example-strategy"].listeners.change();
  elements["example-strategy"].checked = true;
  elements["example-strategy"].listeners.change();
  assert.equal(button.disabled, true);
  await exampleClick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/backtest-example");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    example_strategy: "reviewed_sma_5_20", ticker: "aapl",
    start_date: "2025-01-01", end_date: "2025-04-01",
  });
  finish({ ok: true, json: async () => exampleReport() });
  await pending;
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "Run example backtest");
  assert.equal(button.attributes["aria-busy"], undefined);
  assert.equal(elements["explanation-output"].textContent, "Previous explanation");
  assert.equal(elements["code-output"].textContent, "previous_code = True");
  assert.equal(elements["example-strategy"].checked, true);
});

test("example formats its summary and top-level maximum drawdown", async () => {
  const report = exampleReport();
  report.summary.max_drawdown = -0.2;
  const { elements, exampleClick } = exampleSetup(async () => ({ ok: true, json: async () => report }));
  await exampleClick();
  assert.equal(elements["metric-total-return"].textContent, "12.57%");
  assert.equal(elements["metric-final-equity"].textContent, "$112,567.00");
  assert.equal(elements["metric-win-rate"].textContent, "62.50%");
  assert.equal(elements["metric-trades"].textContent, "8");
  assert.equal(elements["metric-max-drawdown"].textContent, "25.00%");
  assert.match(elements["results-status"].textContent, /complete/i);
});

test("a null win rate shows a dash while zero return and trades remain numeric", async () => {
  const report = {
    trade_count: 0,
    summary: { initial_cash: 100000, total_pnl: 0, portfolio_return: 0, win_rate: null },
    equity_curve: [{ date: "2025-01-02", value: 100000 }, { date: "2025-01-03", value: 100000 }],
    drawdown_curve: [{ date: "2025-01-02", value: 0 }, { date: "2025-01-03", value: 0 }],
    max_drawdown: 0,
  };
  const { elements, exampleClick } = exampleSetup(async () => ({ ok: true, json: async () => report }));
  await exampleClick();
  assert.equal(elements["metric-total-return"].textContent, "0.00%");
  assert.equal(elements["metric-final-equity"].textContent, "$100,000.00");
  assert.equal(elements["metric-win-rate"].textContent, "—");
  assert.equal(elements["metric-trades"].textContent, "0");
  assert.equal(elements["metric-max-drawdown"].textContent, "0.00%");
  for (const name of ["equity", "drawdown"]) {
    const points = plottedPoints(elements[`${name}-chart`]);
    assert.equal(points[0][1], points[1][1]);
    assert.ok(points.flat().every(Number.isFinite));
  }
});

test("losses retain their sign and a zero win rate is displayed as a percentage", async () => {
  const report = {
    trade_count: 1,
    summary: { initial_cash: 100000, total_pnl: -630, portfolio_return: -0.0063, win_rate: 0 },
    equity_curve: [{ date: "2025-01-02", value: 100000 }, { date: "2025-01-03", value: 99370 }],
    drawdown_curve: [{ date: "2025-01-02", value: 0 }, { date: "2025-01-03", value: -0.0063 }],
    max_drawdown: 0.0063,
  };
  const { elements, exampleClick } = exampleSetup(async () => ({ ok: true, json: async () => report }));
  await exampleClick();
  assert.equal(elements["metric-total-return"].textContent, "-0.63%");
  assert.equal(elements["metric-final-equity"].textContent, "$99,370.00");
  assert.equal(elements["metric-win-rate"].textContent, "0.00%");
  assert.equal(elements["metric-max-drawdown"].textContent, "0.63%");
});

test("example API failure after success leaves results empty and renders the safe error as text", async () => {
  let attempt = 0;
  const { elements, exampleClick } = exampleSetup(async () => {
    attempt += 1;
    return attempt === 1
      ? { ok: true, json: async () => exampleReport() }
      : { ok: false, json: async () => ({ error: "Reviewed example unavailable. <Check sandbox>" }) };
  });
  await exampleClick();
  assert.equal(elements["metric-final-equity"].textContent, "$112,567.00");
  await exampleClick();
  assertEmptyResults(elements);
  assert.equal(elements["example-error"].textContent, "Reviewed example unavailable. <Check sandbox>");
  assert.equal(elements["example-error-dialog"].open, true);
  assert.match(elements["results-status"].textContent, /failed/i);
  assert.equal(elements["run-example-backtest"].disabled, false);
  assert.equal(elements["explanation-output"].textContent, "Previous explanation");
  assert.equal(elements["code-output"].textContent, "previous_code = True");
});

test("example connection failure after success clears results and permits a retry", async () => {
  let attempt = 0;
  const { elements, exampleClick } = exampleSetup(async () => {
    attempt += 1;
    if (attempt === 2) throw new Error("Connection refused");
    return { ok: true, json: async () => exampleReport() };
  });
  await exampleClick();
  await exampleClick();
  assertEmptyResults(elements);
  assert.match(elements["example-error"].textContent, /could not run/i);
  assert.equal(elements["example-error-dialog"].open, true);
  assert.equal(elements["run-example-backtest"].disabled, false);
  await exampleClick();
  assert.equal(elements["example-error"].textContent, "");
  assert.equal(elements["metric-final-equity"].textContent, "$112,567.00");
});

test("completion restores the button only if the example is still selected", async () => {
  for (const ok of [true, false]) {
    let finish;
    const { elements, exampleClick } = exampleSetup(() => new Promise((resolve) => { finish = resolve; }));
    const pending = exampleClick();
    elements["example-strategy"].checked = false;
    elements["example-strategy"].listeners.change();
    finish({ ok, json: async () => ok ? exampleReport() : { error: "Unavailable." } });
    await pending;
    assert.equal(elements["example-strategy"].checked, false);
    assert.equal(elements["run-example-backtest"].disabled, true);
    assert.equal(elements["run-example-backtest"].textContent, "Run example backtest");
  }
});

test("malformed example responses cannot display partial or fabricated summary values", async () => {
  for (const report of [undefined, null, {}, { trade_count: 1, summary: {} }, {
    trade_count: 1,
    summary: { initial_cash: 100000, total_pnl: "100", portfolio_return: 0.1, win_rate: 0.5 },
  }]) {
    const { elements, exampleClick } = exampleSetup(async () => ({ ok: true, json: async () => {
      if (report === undefined) throw new SyntaxError("Invalid JSON");
      return report;
    } }));
    await exampleClick();
    assertEmptyResults(elements);
    assert.match(elements["example-error"].textContent, /could not run/i);
    assert.equal(elements["run-example-backtest"].disabled, false);
  }
});

function plottedPoints(svg) {
  const line = svg.children.find((child) => child.tagName === "polyline");
  assert.ok(line, "The SVG must contain a plotted curve.");
  assert.equal(line.namespaceURI, "http://www.w3.org/2000/svg");
  return line.attributes.points.split(" ").map((point) => point.split(",").map(Number));
}

test("equity and drawdown plots sort dated points and describe their ranges", async () => {
  const report = exampleReport();
  const { elements, exampleClick } = exampleSetup(async () => ({ ok: true, json: async () => report }));
  await exampleClick();
  const equity = plottedPoints(elements["equity-chart"]);
  const drawdown = plottedPoints(elements["drawdown-chart"]);
  assert.equal(equity.length, 4);
  assert.equal(drawdown.length, 4);
  assert.ok(equity.flat().every(Number.isFinite));
  assert.ok(drawdown.flat().every(Number.isFinite));
  for (let i = 1; i < equity.length; i++) assert.ok(equity[i][0] > equity[i - 1][0]);
  // Jan 3 and Jan 6 are respectively 1 and 4 days into the five-day span.
  assert.ok(Math.abs((equity[1][0] - equity[0][0]) / (equity[3][0] - equity[0][0]) - 0.2) < 1e-9);
  assert.ok(Math.abs((equity[2][0] - equity[0][0]) / (equity[3][0] - equity[0][0]) - 0.8) < 1e-9);
  assert.ok(equity[1][1] < equity[3][1] && equity[3][1] < equity[0][1] && equity[0][1] < equity[2][1]);
  assert.equal(drawdown[0][1], drawdown[1][1]);
  assert.ok(drawdown[2][1] > drawdown[3][1]);
  for (const name of ["equity", "drawdown"]) {
    assert.equal(elements[`${name}-chart`].attributes.hidden, undefined);
    assert.equal(elements[`${name}-chart-empty`].hidden, true);
    assert.equal(elements[`${name}-chart-dates`].textContent, "2025-01-02 to 2025-01-07");
  }
  assert.match(elements["equity-chart-values"].textContent, /90,000.*120,000/);
  assert.match(elements["drawdown-chart-values"].textContent, /-25.00%.*0.00%/);
  assert.equal(report.equity_curve[0].date, "2025-01-07");
});

test("a successful plot clears immediately on rerun and stays empty after failure", async () => {
  let attempt = 0;
  let finish;
  const { elements, exampleClick } = exampleSetup(() => {
    attempt += 1;
    return attempt === 1
      ? Promise.resolve({ ok: true, json: async () => exampleReport() })
      : new Promise((resolve) => { finish = resolve; });
  });
  await exampleClick();
  plottedPoints(elements["equity-chart"]);
  const pending = exampleClick();
  assertEmptyResults(elements);
  finish({ ok: false, json: async () => ({ error: "Price data unavailable." }) });
  await pending;
  assertEmptyResults(elements);
  assert.equal(elements["example-error"].textContent, "Price data unavailable.");
});

test("malformed chart data leaves both charts and all summary values empty", async () => {
  const corruptions = [
    (report) => { delete report.equity_curve; },
    (report) => { report.equity_curve = []; },
    (report) => { report.drawdown_curve = null; },
    (report) => { report.equity_curve[0].value = NaN; },
    (report) => { report.equity_curve[0].value = Infinity; },
    (report) => { report.equity_curve[0].value = "112567"; },
    (report) => { report.equity_curve[0].date = "2025-02-30"; },
    (report) => { report.equity_curve[0].date = report.equity_curve[1].date; },
    (report) => { report.drawdown_curve.pop(); },
    (report) => { report.drawdown_curve[0].date = "2025-01-04"; },
    (report) => { report.drawdown_curve[0].value = 0.1; },
    (report) => { report.drawdown_curve[1].value = -0.1; },
    (report) => { report.max_drawdown = null; },
    (report) => { report.max_drawdown = -0.25; },
    (report) => { report.max_drawdown = Infinity; },
    (report) => { report.max_drawdown = 0.1; },
  ];
  for (const corrupt of corruptions) {
    const report = exampleReport();
    corrupt(report);
    const { elements, exampleClick } = exampleSetup(async () => ({ ok: true, json: async () => report }));
    await exampleClick();
    assertEmptyResults(elements);
    assert.match(elements["example-error"].textContent, /could not run/i);
    assert.equal(elements["run-example-backtest"].disabled, false);
  }
});

test("a single dated point remains visible without invalid SVG coordinates", async () => {
  const report = exampleReport();
  report.equity_curve = [{ date: "2025-01-02", value: 100000 }];
  report.drawdown_curve = [{ date: "2025-01-02", value: 0 }];
  report.max_drawdown = 0;
  const { elements, exampleClick } = exampleSetup(async () => ({ ok: true, json: async () => report }));
  await exampleClick();
  for (const name of ["equity", "drawdown"]) {
    const svg = elements[`${name}-chart`];
    assert.equal(plottedPoints(svg).length, 1);
    assert.ok(plottedPoints(svg).flat().every(Number.isFinite));
    assert.ok(svg.children.some((child) => child.tagName === "circle"));
  }
});

test("generating another idea cannot replace or clear reviewed-example charts", async () => {
  const requests = [];
  const { elements, exampleClick, click } = exampleSetup(async (url) => {
    requests.push(url);
    return { ok: true, json: async () => url === "/api/backtest-example" ? exampleReport() : ({
      brief: "Buy below RSI 30.", explanation: "Sell above RSI 70.", code: "signals = []",
      equity_curve: [], drawdown_curve: [], max_drawdown: 1,
    }) };
  });
  await exampleClick();
  const before = plottedPoints(elements["equity-chart"]);
  await click();
  assert.deepEqual(plottedPoints(elements["equity-chart"]), before);
  assert.equal(elements["metric-max-drawdown"].textContent, "25.00%");
  assert.deepEqual(requests, ["/api/backtest-example", "/api/generate"]);
});
