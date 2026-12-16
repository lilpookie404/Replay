const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { runInNewContext } = require("node:vm");

const script = readFileSync(`${__dirname}/static/generate.js`, "utf8");

function setup(fetch) {
  const codeEvents = [];
  function element(tagName = "div") {
    return {
      tagName,
      children: [],
      value: "  Buy a breakout.  ",
      get valueAsNumber() { return this.value.trim() ? Number(this.value) : NaN; },
      disabled: false,
      hidden: false,
      open: false,
      attributes: {},
      dataset: {},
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
    "ticker", "start-date", "end-date",
    "run-chosen-sma", "fast-sma", "slow-sma",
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
  elements["run-chosen-sma"].textContent = "Run chosen SMA";
  elements["fast-sma"].value = "5";
  elements["slow-sma"].value = "20";
  elements.ticker.value = " aapl ";
  elements["start-date"].value = "2025-01-01";
  elements["end-date"].value = "2025-04-01";
  elements["results-status"].textContent = "No simulation run yet";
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
    dispatchEvent: (event) => codeEvents.push({
      type: event.type, ready: elements["code-output"].dataset.ready,
      code: elements["code-output"].textContent,
    }),
  }, fetch, Event });
  const click = elements["generate-strategy"].listeners.click;
  assert.equal(typeof click, "function", "Generate strategy must have a click handler.");
  return {
    elements, click, codeEvents, smaClick: elements["run-chosen-sma"].listeners.click,
  };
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
  assert.equal(elements["code-note"].textContent, "Check this generated rule against one synthetic case below.");
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "Generate strategy");
  assert.equal(button.attributes["aria-busy"], undefined);
});

test("only a valid generation marks code ready and signals a challenge reset", async () => {
  let finish;
  const { elements, click, codeEvents } = setup(() => new Promise((resolve) => { finish = resolve; }));
  assert.equal(elements["code-output"].dataset.ready, "false");
  const pending = click();
  assert.equal(elements["code-output"].dataset.ready, "false");
  assert.equal(codeEvents.at(-1).type, "replay:code-changed");
  assert.equal(codeEvents.at(-1).ready, "false");
  const code = "# café\r\ndef decide(history, position, entry_price):\r\n    return 'buy'\r\n";
  finish({ ok: true, json: async () => ({ brief: "Buy.", explanation: "Buy a signal.", code }) });
  await pending;
  assert.equal(elements["code-output"].dataset.ready, "true");
  assert.deepEqual(codeEvents.at(-1), { type: "replay:code-changed", ready: "true", code });
  elements.idea.listeners.input();
  assert.equal(elements["code-output"].dataset.ready, "false");
  assert.equal(codeEvents.at(-1).ready, "false");
});

test("new and failed generations invalidate previously ready code", async () => {
  for (const failure of [
    async () => ({ ok: false, json: async () => ({ error: "Try again." }) }),
    async () => ({ ok: true, json: async () => ({ brief: "Missing code", explanation: "Invalid" }) }),
    async () => { throw new Error("Disconnected"); },
  ]) {
    let attempt = 0;
    const { elements, click, codeEvents } = setup(() => ++attempt === 1
      ? Promise.resolve({ ok: true, json: async () => ({ brief: "Buy.", explanation: "Buy.", code: "# ready" }) })
      : failure());
    await click();
    assert.equal(elements["code-output"].dataset.ready, "true");
    const eventsBefore = codeEvents.length;
    const pending = click();
    assert.equal(elements["code-output"].dataset.ready, "false");
    await pending;
    assert.equal(elements["code-output"].dataset.ready, "false");
    assert.ok(codeEvents.slice(eventsBefore).every((event) => event.ready === "false"));
  }
});

test("a generation for an edited idea cannot make code ready", async () => {
  let finish;
  const { elements, click } = setup(() => new Promise((resolve) => { finish = resolve; }));
  const pending = click();
  elements.idea.value = "A newer idea";
  elements.idea.listeners.input();
  finish({ ok: true, json: async () => ({ brief: "Buy.", explanation: "Buy.", code: "# old idea" }) });
  await pending;
  assert.equal(elements["code-output"].dataset.ready, "false");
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
  assert.equal(elements["code-note"].textContent, "Check this generated rule against one synthetic case below.");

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

test("generation never starts the separate SMA simulation", async () => {
  for (const backtest_spec of [{ type: "sma_crossover", fast: 5, slow: 20 }, { type: "unsupported" }]) {
    const requests = [];
    const { elements, click } = setup(async (url) => {
      requests.push(url);
      return { ok: true, json: async () => ({
        brief: "Buy below RSI 30.", explanation: "Sell above RSI 70.",
        code: "raise RuntimeError('Display only')", backtest_spec,
      }) };
    });
    await click();
    assert.equal(elements["run-chosen-sma"].disabled, false);
    assert.deepEqual(requests, ["/api/generate"]);
  }
});

function smaReport(fast = 5, slow = 20) {
  return {
    ticker: "AAPL", trade_count: 8,
    parameters: { fast, slow, initial_cash: 100000 },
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

test("SMA requires a ticker and both dates before making a request", async () => {
  for (const field of ["ticker", "start-date", "end-date"]) {
    const { elements, smaClick } = setup(() => assert.fail("Missing inputs must not run."));
    elements[field].value = "   ";
    await smaClick();
    assert.match(elements["example-error"].textContent, /ticker.*dates/i);
    assert.equal(elements["example-error-dialog"].open, true);
    assert.equal(elements["run-chosen-sma"].disabled, false);
  }
});

test("missing inputs after success clear the previous charts, metrics, and status without another request", async () => {
  for (const field of ["ticker", "start-date", "end-date"]) {
    let requests = 0;
    const { elements, smaClick } = setup(async () => {
      requests += 1;
      return { ok: true, json: async () => smaReport() };
    });
    await smaClick();
    plottedPoints(elements["equity-chart"]);
    plottedPoints(elements["drawdown-chart"]);
    assert.match(elements["results-status"].textContent, /SMA complete/i);

    elements[field].value = "   ";
    await smaClick();

    assertEmptyResults(elements);
    assert.equal(elements["results-status"].textContent, "No simulation run yet");
    assert.match(elements["example-error"].textContent, /ticker.*dates/i);
    assert.equal(elements["example-error-dialog"].open, true);
    assert.equal(requests, 1);
    assert.equal(elements["run-chosen-sma"].disabled, false);
    assert.equal(elements["explanation-output"].textContent, "Previous explanation");
    assert.equal(elements["code-output"].textContent, "previous_code = True");
  }
});

test("SMA sends only its five fields, clears results, and prevents duplicate requests", async () => {
  let finish;
  const requests = [];
  const { elements, smaClick } = setup((url, options) => {
    requests.push({ url, options });
    return new Promise((resolve) => { finish = resolve; });
  });
  elements["metric-total-return"].textContent = "Old return";
  elements["metric-final-equity"].textContent = "Old equity";
  const pending = smaClick();
  const button = elements["run-chosen-sma"];
  assertEmptyResults(elements);
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, "Running chosen SMA...");
  assert.equal(button.attributes["aria-busy"], "true");
  assert.match(elements["results-status"].textContent, /running/i);
  await smaClick();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/backtest-sma");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    ticker: "aapl", start_date: "2025-01-01", end_date: "2025-04-01", fast: 5, slow: 20,
  });
  elements["fast-sma"].value = "7";
  elements["slow-sma"].value = "30";
  finish({ ok: true, json: async () => smaReport() });
  await pending;
  assert.match(elements["results-status"].textContent, /5\/20.*complete/i);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "Run chosen SMA");
  assert.equal(button.attributes["aria-busy"], undefined);
  assert.equal(elements["explanation-output"].textContent, "Previous explanation");
  assert.equal(elements["code-output"].textContent, "previous_code = True");
});

test("SMA formats its summary and top-level maximum drawdown", async () => {
  const report = smaReport();
  report.summary.max_drawdown = -0.2;
  const { elements, smaClick } = setup(async () => ({ ok: true, json: async () => report }));
  await smaClick();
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
    parameters: { fast: 5, slow: 20, initial_cash: 100000 },
    summary: { initial_cash: 100000, total_pnl: 0, portfolio_return: 0, win_rate: null },
    equity_curve: [{ date: "2025-01-02", value: 100000 }, { date: "2025-01-03", value: 100000 }],
    drawdown_curve: [{ date: "2025-01-02", value: 0 }, { date: "2025-01-03", value: 0 }],
    max_drawdown: 0,
  };
  const { elements, smaClick } = setup(async () => ({ ok: true, json: async () => report }));
  await smaClick();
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
    parameters: { fast: 5, slow: 20, initial_cash: 100000 },
    summary: { initial_cash: 100000, total_pnl: -630, portfolio_return: -0.0063, win_rate: 0 },
    equity_curve: [{ date: "2025-01-02", value: 100000 }, { date: "2025-01-03", value: 99370 }],
    drawdown_curve: [{ date: "2025-01-02", value: 0 }, { date: "2025-01-03", value: -0.0063 }],
    max_drawdown: 0.0063,
  };
  const { elements, smaClick } = setup(async () => ({ ok: true, json: async () => report }));
  await smaClick();
  assert.equal(elements["metric-total-return"].textContent, "-0.63%");
  assert.equal(elements["metric-final-equity"].textContent, "$99,370.00");
  assert.equal(elements["metric-win-rate"].textContent, "0.00%");
  assert.equal(elements["metric-max-drawdown"].textContent, "0.63%");
});

test("SMA API failure after success leaves results empty and renders the safe error as text", async () => {
  let attempt = 0;
  const { elements, smaClick } = setup(async () => {
    attempt += 1;
    return attempt === 1
      ? { ok: true, json: async () => smaReport() }
      : { ok: false, json: async () => ({ error: "SMA simulation unavailable. <Check sandbox>" }) };
  });
  await smaClick();
  assert.equal(elements["metric-final-equity"].textContent, "$112,567.00");
  await smaClick();
  assertEmptyResults(elements);
  assert.equal(elements["example-error"].textContent, "SMA simulation unavailable. <Check sandbox>");
  assert.equal(elements["example-error-dialog"].open, true);
  assert.match(elements["results-status"].textContent, /failed/i);
  assert.equal(elements["run-chosen-sma"].disabled, false);
  assert.equal(elements["explanation-output"].textContent, "Previous explanation");
  assert.equal(elements["code-output"].textContent, "previous_code = True");
});

test("SMA connection failure after success clears results and permits a retry", async () => {
  let attempt = 0;
  const { elements, smaClick } = setup(async () => {
    attempt += 1;
    if (attempt === 2) throw new Error("Connection refused");
    return { ok: true, json: async () => smaReport() };
  });
  await smaClick();
  await smaClick();
  assertEmptyResults(elements);
  assert.match(elements["example-error"].textContent, /could not run/i);
  assert.equal(elements["example-error-dialog"].open, true);
  assert.equal(elements["run-chosen-sma"].disabled, false);
  await smaClick();
  assert.equal(elements["example-error"].textContent, "");
  assert.equal(elements["metric-final-equity"].textContent, "$112,567.00");
});

test("malformed SMA responses cannot display partial or fabricated summary values", async () => {
  for (const report of [undefined, null, {}, { ...smaReport(), summary: {} }, {
    ...smaReport(),
    summary: { initial_cash: 100000, total_pnl: "100", portfolio_return: 0.1, win_rate: 0.5 },
  }]) {
    const { elements, smaClick } = setup(async () => ({ ok: true, json: async () => {
      if (report === undefined) throw new SyntaxError("Invalid JSON");
      return report;
    } }));
    await smaClick();
    assertEmptyResults(elements);
    assert.match(elements["example-error"].textContent, /could not run/i);
    assert.equal(elements["run-chosen-sma"].disabled, false);
  }
});

function plottedPoints(svg) {
  const line = svg.children.find((child) => child.tagName === "polyline");
  assert.ok(line, "The SVG must contain a plotted curve.");
  assert.equal(line.namespaceURI, "http://www.w3.org/2000/svg");
  return line.attributes.points.split(" ").map((point) => point.split(",").map(Number));
}

test("equity and drawdown plots sort dated points and describe their ranges", async () => {
  const report = smaReport();
  const { elements, smaClick } = setup(async () => ({ ok: true, json: async () => report }));
  await smaClick();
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
  const { elements, smaClick } = setup(() => {
    attempt += 1;
    return attempt === 1
      ? Promise.resolve({ ok: true, json: async () => smaReport() })
      : new Promise((resolve) => { finish = resolve; });
  });
  await smaClick();
  plottedPoints(elements["equity-chart"]);
  const pending = smaClick();
  assertEmptyResults(elements);
  finish({ ok: false, json: async () => ({ error: "Price data unavailable." }) });
  await pending;
  assertEmptyResults(elements);
  assert.equal(elements["example-error"].textContent, "Price data unavailable.");
});

test("malformed chart data leaves both charts and all summary values empty", async () => {
  const corruptions = [
    (report) => { report.parameters.fast = 7; },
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
    const report = smaReport();
    corrupt(report);
    const { elements, smaClick } = setup(async () => ({ ok: true, json: async () => report }));
    await smaClick();
    assertEmptyResults(elements);
    assert.match(elements["example-error"].textContent, /could not run/i);
    assert.equal(elements["run-chosen-sma"].disabled, false);
  }
});

test("a single dated point remains visible without invalid SVG coordinates", async () => {
  const report = smaReport();
  report.equity_curve = [{ date: "2025-01-02", value: 100000 }];
  report.drawdown_curve = [{ date: "2025-01-02", value: 0 }];
  report.max_drawdown = 0;
  const { elements, smaClick } = setup(async () => ({ ok: true, json: async () => report }));
  await smaClick();
  for (const name of ["equity", "drawdown"]) {
    const svg = elements[`${name}-chart`];
    assert.equal(plottedPoints(svg).length, 1);
    assert.ok(plottedPoints(svg).flat().every(Number.isFinite));
    assert.ok(svg.children.some((child) => child.tagName === "circle"));
  }
});

test("generating another idea cannot replace or clear SMA simulation charts", async () => {
  const requests = [];
  const { elements, smaClick, click } = setup(async (url) => {
    requests.push(url);
    return { ok: true, json: async () => url === "/api/backtest-sma" ? smaReport() : ({
      brief: "Buy below RSI 30.", explanation: "Sell above RSI 70.", code: "signals = []",
      equity_curve: [], drawdown_curve: [], max_drawdown: 1,
    }) };
  });
  await smaClick();
  const before = plottedPoints(elements["equity-chart"]);
  await click();
  assert.deepEqual(plottedPoints(elements["equity-chart"]), before);
  assert.equal(elements["metric-max-drawdown"].textContent, "25.00%");
  assert.deepEqual(requests, ["/api/backtest-sma", "/api/generate"]);
});

test("chosen SMA sends exactly five fields for 7/30 and labels its reviewed results", async () => {
  const requests = [];
  const { elements, smaClick } = setup(async (url, options) => {
    requests.push({ url, options });
    return { ok: true, json: async () => smaReport(7, 30) };
  });
  assert.equal(typeof smaClick, "function", "Run chosen SMA needs a click handler.");
  elements["fast-sma"].value = "7";
  elements["slow-sma"].value = "30";
  await smaClick();

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/backtest-sma");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    ticker: "aapl", start_date: "2025-01-01", end_date: "2025-04-01", fast: 7, slow: 30,
  });
  assert.match(elements["results-status"].textContent, /7\/30.*complete.*AAPL/i);
  assert.equal(elements["metric-final-equity"].textContent, "$112,567.00");
  assert.equal(elements["metric-max-drawdown"].textContent, "25.00%");
  for (const name of ["equity", "drawdown"]) {
    plottedPoints(elements[`${name}-chart`]);
    assert.match(elements[`${name}-chart`].attributes["aria-label"], /7\/30/);
  }
  assert.equal(elements["run-chosen-sma"].disabled, false);
  assert.equal(elements["run-chosen-sma"].textContent, "Run chosen SMA");
  assert.equal(elements["explanation-output"].textContent, "Previous explanation");
  assert.equal(elements["code-output"].textContent, "previous_code = True");
});

test("invalid chosen SMA periods clear stale results without making a request", async () => {
  for (const [fast, slow] of [
    ["", "30"], ["7", ""], ["abc", "30"], ["7.5", "30"], ["7", "30.5"],
    ["1", "30"], ["0", "30"], ["-2", "30"], ["7", "7"], ["30", "7"], ["7", "101"],
  ]) {
    const { elements, smaClick } = setup(() => assert.fail("Invalid periods must not run."));
    assert.equal(typeof smaClick, "function");
    elements["fast-sma"].value = fast;
    elements["slow-sma"].value = slow;
    elements["metric-final-equity"].textContent = "Old equity";
    await smaClick();
    assertEmptyResults(elements);
    assert.match(elements["example-error"].textContent, /integers.*2.*fast.*slow.*100/i);
    assert.equal(elements["example-error-dialog"].open, true);
    assert.equal(elements["run-chosen-sma"].disabled, false);
  }
});

test("chosen SMA rejects missing or mismatched returned periods and clears previous results", async () => {
  for (const parameters of [
    undefined, null, { fast: 5, slow: 20 }, { fast: 5, slow: 30 }, { fast: 7, slow: 20 },
    { fast: "7", slow: 30 }, { fast: 7, slow: "30" }, { fast: 7 }, { slow: 30 },
  ]) {
    let attempt = 0;
    const { elements, smaClick } = setup(async () => ({
      ok: true,
      json: async () => ++attempt === 1
        ? smaReport(7, 30)
        : { ...smaReport(7, 30), parameters },
    }));
    elements["fast-sma"].value = "7";
    elements["slow-sma"].value = "30";
    await smaClick();
    plottedPoints(elements["equity-chart"]);
    await smaClick();

    assertEmptyResults(elements);
    assert.match(elements["results-status"].textContent, /failed/i);
    assert.equal(elements["example-error-dialog"].open, true);
    assert.match(elements["example-error"].textContent, /could not run/i);
    assert.equal(elements["run-chosen-sma"].disabled, false);
    assert.equal(elements["explanation-output"].textContent, "Previous explanation");
    assert.equal(elements["code-output"].textContent, "previous_code = True");
  }
});
