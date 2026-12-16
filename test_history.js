const assert = require("node:assert/strict");
const { createHash, webcrypto } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { createContext, runInContext } = require("node:vm");

const code = "# café\r\ndef decide(history, position, entry_price):\r\n    return 'hold'\r\n";
const hash = createHash("sha256").update(code).digest("hex");
const report = (changes = {}) => ({
  ticker: "SPY", start_date: "2025-01-01", end_date: "2025-01-07", code_sha256: hash,
  daily: [
    { date: "2025-01-02", cash: 100000, shares: 0, equity: 100000 },
    { date: "2025-01-03", cash: 40, shares: 980, equity: 100980 },
    { date: "2025-01-06", cash: 40, shares: 980, equity: 102940 },
  ],
  trades: [{ decision_date: "2025-01-02", fill_date: "2025-01-03", action: "buy", shares: 980, price: 102 }],
  ...changes,
});
const response = (data = report(), ok = true) => ({ ok, json: async () => data });

function setup(fetch, { ready = true, crypto = webcrypto } = {}) {
  function element() {
    return {
      value: "", dataset: {}, children: [], attributes: {}, listeners: {}, disabled: false,
      get textContent() { return this.children.map((child) => child.textContent).join(""); },
      set textContent(value) { this.children = value ? [{ textContent: value }] : []; },
      set innerHTML(value) { assert.fail("History must render as text."); },
      append(...children) { this.children.push(...children); },
      replaceChildren(...children) { this.children = children; },
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; },
      addEventListener(name, listener) { (this.listeners[name] ??= []).push(listener); },
      dispatchEvent(event) { return Promise.all((this.listeners[event.type] ?? []).map((listener) => listener(event))); },
    };
  }
  const elements = {};
  const document = Object.assign(element(), {
    getElementById: (id) => elements[id] ??= element(),
    createElement: element, createElementNS: element,
    createTextNode: (textContent) => ({ textContent }),
  });
  const get = document.getElementById;
  const context = createContext({ document, fetch, crypto, TextEncoder, Event });
  runInContext(readFileSync(`${__dirname}/static/generate.js`, "utf8"), context);
  get("code-output").textContent = code;
  get("code-output").dataset.ready = String(ready);
  get("ticker").value = " spy ";
  get("start-date").value = "2025-01-01";
  get("end-date").value = "2025-01-07";
  get("results-status").textContent = "Keep SMA results";
  get("metric-final-equity").textContent = "$123,456.00";
  runInContext(readFileSync(`${__dirname}/static/history.js`, "utf8"), context);
  return {
    elements,
    click: () => get("run-rule-history").dispatchEvent(new Event("click")),
    change(id, value, type = "input") {
      get(id).value = value;
      return get(id).dispatchEvent(new Event(type));
    },
    setCode(text, ready = true) {
      get("code-output").textContent = text;
      get("code-output").dataset.ready = String(ready);
      return document.dispatchEvent(new Event("replay:code-changed"));
    },
  };
}

test("history posts exact visible code and shared inputs, blocks duplicates, and plots separate results", async () => {
  let finish;
  const requests = [];
  const ui = setup((url, options) => {
    requests.push({ url, options });
    return new Promise((resolve) => { finish = resolve; });
  });
  const pending = ui.click();
  const button = ui.elements["run-rule-history"];
  assert.equal(button.disabled, true);
  assert.equal(button.attributes["aria-busy"], "true");
  await ui.click();
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/run-rule-history");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    code, ticker: "spy", start_date: "2025-01-01", end_date: "2025-01-07", starting_cash: 100000,
  });
  finish(response());
  await pending;
  assert.match(ui.elements["history-summary"].textContent, /Final equity: \$102,940.00. Return: 2.94%. Fills: 1. Daily bars: 3/);
  assert.equal(ui.elements["history-code-hash"].textContent, `Code SHA-256: ${hash}`);
  assert.equal(ui.elements["history-equity-chart"].attributes.hidden, undefined);
  assert.match(ui.elements["history-equity-chart"].attributes["aria-label"], new RegExp(hash));
  assert.equal(ui.elements["history-equity-chart"].children[1].attributes.points.split(" ").length, 3);
  assert.equal(ui.elements["history-equity-empty"].hidden, true);
  assert.equal(ui.elements["history-status"].textContent, "Generated rule complete: SPY");
  assert.equal(ui.elements["results-status"].textContent, "Keep SMA results");
  assert.equal(ui.elements["metric-final-equity"].textContent, "$123,456.00");
  assert.equal(button.disabled, false);
  assert.equal(button.attributes["aria-busy"], undefined);
});

test("placeholder, blank, stale, and oversized code cannot be submitted", async () => {
  const ui = setup(() => assert.fail("No valid code"), { ready: false });
  await ui.click();
  await ui.setCode("   ");
  await ui.click();
  await ui.setCode(code);
  await ui.change("idea", "A newer idea");
  assert.equal(ui.elements["run-rule-history"].disabled, true);
  await ui.click();
  await ui.setCode("é".repeat(32769));
  await ui.click();
  assert.match(ui.elements["history-error"].textContent, /64 KiB/);
});

test("missing inputs and reversed dates prevent requests", async () => {
  for (const [id, value] of [["ticker", " "], ["start-date", ""], ["end-date", ""],
    ["start-date", "2025-01-07"], ["end-date", "2024-12-31"]]) {
    const ui = setup(() => assert.fail("Invalid inputs"));
    await ui.change(id, value);
    await ui.click();
    assert.match(ui.elements["history-error"].textContent, /ticker and both dates/);
  }
});

test("one flat daily bar with no fills is a valid result", async () => {
  const ui = setup(async () => response(report({ daily: [report().daily[0]], trades: [] })));
  await ui.click();
  assert.match(ui.elements["history-summary"].textContent, /Return: 0.00%. Fills: 0. Daily bars: 1/);
  assert.equal(ui.elements["history-equity-chart"].children.length, 3);
});

test("API, network, JSON, and hash failures clear prior results and allow retry", async () => {
  for (const failure of [
    async () => response({ error: "<b>Rule history runner unavailable</b>" }, false),
    async () => response({}, false),
    async () => { throw new Error("Private network details"); },
    async () => ({ ok: true, json: async () => { throw new Error("Private JSON details"); } }),
  ]) {
    let fail = false;
    const ui = setup((...args) => fail ? failure(...args) : Promise.resolve(response()));
    await ui.click();
    fail = true;
    await ui.click();
    assert.equal(ui.elements["history-status"].textContent, "Generated rule run failed");
    assert.ok(ui.elements["history-error"].textContent);
    assert.doesNotMatch(ui.elements["history-error"].textContent, /Private/);
    assert.equal(ui.elements["history-summary"].textContent, "");
    assert.equal(ui.elements["history-code-hash"].textContent, "");
    assert.equal(ui.elements["history-equity-chart"].attributes.hidden, "");
    assert.equal(ui.elements["run-rule-history"].disabled, false);
  }
  const ui = setup(async () => response(), { crypto: {} });
  await ui.click();
  assert.equal(ui.elements["history-status"].textContent, "Generated rule run failed");
  assert.equal(ui.elements["history-code-hash"].textContent, "");
  assert.equal(ui.elements["history-equity-chart"].attributes.hidden, "");
});

test("mismatched provenance and malformed curves never render results", async () => {
  for (const changes of [
    { code_sha256: "0".repeat(64) }, { ticker: "AAPL" }, { start_date: "2025-01-02" },
    { end_date: "2025-01-08" }, { daily: [] }, { daily: null }, { trades: null },
    { daily: Array(366).fill(report().daily[0]) },
    { daily: [{ date: "2025-02-30", equity: 100000 }] },
    { daily: [{ date: "2024-12-31", equity: 100000 }] },
    { daily: [{ date: "2025-01-07", equity: 100000 }] },
    { daily: [{ date: "2025-01-02", equity: -1 }] },
    { daily: [{ date: "2025-01-02", equity: null }] },
    { daily: [report().daily[1], report().daily[0]] },
    { daily: [report().daily[0], report().daily[0]] },
  ]) {
    const ui = setup(async () => response(report({ trades: [], ...changes })));
    await ui.click();
    assert.equal(ui.elements["history-status"].textContent, "Generated rule run failed", JSON.stringify(changes));
    assert.equal(ui.elements["history-summary"].textContent, "");
    assert.equal(ui.elements["history-code-hash"].textContent, "");
  }
});

test("input or code changes clear completed results and discard pending successes or errors", async () => {
  for (const edit of [
    (ui) => ui.change("ticker", "AAPL"),
    (ui) => ui.change("start-date", "2025-01-02", "change"),
    (ui) => ui.change("end-date", "2025-01-08"),
    (ui) => ui.setCode("# a new rule"),
    (ui) => ui.setCode(code, false),
    async (ui) => { await ui.change("ticker", "AAPL"); await ui.change("ticker", " spy "); },
  ]) {
    const completed = setup(async () => response());
    await completed.click();
    await edit(completed);
    assert.equal(completed.elements["history-summary"].textContent, "");
    assert.equal(completed.elements["history-code-hash"].textContent, "");
    assert.equal(completed.elements["history-equity-chart"].attributes.hidden, "");
    for (const fail of [false, true]) {
      let finish;
      let reject;
      const ui = setup(() => new Promise((resolve, fail) => { finish = resolve; reject = fail; }));
      const pending = ui.click();
      await edit(ui);
      if (fail) reject(new Error("Stale error"));
      else finish(response());
      await pending;
      assert.equal(ui.elements["history-status"].textContent, "No generated rule run yet");
      assert.equal(ui.elements["history-error"].textContent, "");
      assert.equal(ui.elements["history-summary"].textContent, "");
    }
  }
});

test("a code change during hashing also discards the result", async () => {
  let finish;
  let started;
  const hashing = new Promise((resolve) => { started = resolve; });
  const ui = setup(async () => response(), { crypto: { subtle: {
    digest() { started(); return new Promise((resolve) => { finish = resolve; }); },
  } } });
  const pending = ui.click();
  await hashing;
  await ui.setCode("# new code");
  finish(await webcrypto.subtle.digest("SHA-256", new TextEncoder().encode(code)));
  await pending;
  assert.equal(ui.elements["history-code-hash"].textContent, "");
  assert.equal(ui.elements["history-status"].textContent, "No generated rule run yet");
});
