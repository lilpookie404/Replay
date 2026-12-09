const assert = require("node:assert/strict");
const { createHash, webcrypto } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const { createContext, runInContext } = require("node:vm");

const script = readFileSync(`${__dirname}/static/challenge.js`, "utf8");
const code = "# café\r\ndef decide(history, position, entry_price):\r\n    return 'buy'\r\n";
const hash = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const report = (changes = {}) => ({
  expected_action: "buy", reported_action: "buy", match: true,
  decision_date: "2025-01-03", code_sha256: hash(code), ...changes,
});
const response = (data = report(), ok = true) => ({ ok, json: async () => data });

function setup(fetch, { ready = true, generation = false, crypto = webcrypto } = {}) {
  function element(tagName = "div") {
    return {
      tagName, value: "", dataset: {}, disabled: false, attributes: {}, listeners: {}, children: [],
      get valueAsNumber() { return this.value.trim() ? Number(this.value) : NaN; },
      get textContent() { return this.children.map((child) => child.textContent).join(""); },
      set textContent(value) { this.children = value ? [{ textContent: value }] : []; },
      set innerHTML(value) { assert.fail("Challenge content must be rendered as text."); },
      addEventListener(name, listener) { this.listeners[name] = listener; },
      dispatchEvent(event) { return this.listeners[event.type]?.(event); },
      setAttribute(name, value) { this.attributes[name] = value; },
      removeAttribute(name) { delete this.attributes[name]; },
      append(...children) {
        for (const child of children) child.parent = this;
        this.children.push(...children);
      },
      replaceChildren(...children) { this.children = []; this.append(...children); },
      get lastElementChild() { return this.children.at(-1); },
      remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); },
      querySelectorAll(selector) {
        return this.children.flatMap((child) => [
          ...(child.tagName === selector ? [child] : []), ...(child.querySelectorAll?.(selector) ?? []),
        ]);
      },
      querySelector(selector) { return this.querySelectorAll(selector)[0]; },
      cloneNode() {
        const cloned = element(this.tagName);
        for (const key of ["id", "name", "type", "htmlFor", "value"]) cloned[key] = this[key];
        cloned.append(...this.children.map((child) => child.cloneNode?.(true) ?? { ...child }));
        return cloned;
      },
      focus() { this.focused = true; },
    };
  }
  const elements = {};
  const document = Object.assign(element(), {
    getElementById: (id) => elements["challenge-bars-list"]?.querySelectorAll("input").find((input) => input.id === id)
      ?? (elements[id] ??= Object.assign(element(), { id })),
    createElement: (tagName) => element(tagName), createTextNode: (textContent) => ({ textContent }),
  });
  const get = document.getElementById;
  get("code-output").textContent = ready ? code : "# Your strategy code will appear here.";
  get("code-output").dataset.ready = String(ready);
  get("check-generated-rule").disabled = true;
  get("idea").value = "Buy a breakout.";
  for (const [i, day, open, close] of [
    [1, "2025-01-02", "100", "101"], [2, "2025-01-03", "102", "103"],
    [3, "2025-01-06", "104", "105"],
  ]) {
    const row = element("fieldset");
    const legend = element("legend");
    legend.textContent = `Bar ${i}`;
    row.append(legend);
    for (const [field, value] of [["date", day], ["open", open], ["close", close]]) {
      const id = `challenge-bar-${i}-${field}`;
      const input = get(id);
      input.tagName = "input";
      input.value = value;
      input.type = field === "date" ? "date" : "number";
      input.name = `bar_${i}_${field}`;
      const label = element("label");
      label.htmlFor = id;
      row.append(label, input);
    }
    get("challenge-bars-list").append(row);
  }
  get("challenge-decision-day").value = "1";
  get("challenge-position").value = "cash";
  get("challenge-expected-action").value = "buy";
  get("results-status").textContent = "Keep SMA results";
  const context = createContext({ document, fetch, crypto, TextEncoder, Event });
  if (generation) runInContext(readFileSync(`${__dirname}/static/generate.js`, "utf8"), context);
  runInContext(script, context);
  return {
    elements, click: get("check-generated-rule").listeners.click,
    add: get("add-challenge-bar").listeners.click,
    remove: get("remove-challenge-bar").listeners.click,
    change(id, value, type = "input") {
      get(id).value = value;
      get("challenge-form").dispatchEvent(new Event(type));
    },
    setCode(text, isReady = true) {
      get("code-output").textContent = text;
      get("code-output").dataset.ready = String(isReady);
      document.dispatchEvent(new Event("replay:code-changed"));
    },
  };
}

test("challenge script loads after generation and placeholder code can never be sent", async () => {
  const template = readFileSync(`${__dirname}/templates/index.html`, "utf8");
  assert.ok(template.indexOf("generate.js") < template.indexOf("challenge.js"));
  const { elements, click, setCode } = setup(() => assert.fail("No generated code is ready"), { ready: false });
  assert.equal(elements["check-generated-rule"].disabled, true);
  await click();
  setCode("   ");
  assert.equal(elements["check-generated-rule"].disabled, true);
  await click();
});

test("success sends exactly code and one three-bar case, blocks duplicates, and renders text", async () => {
  let finish;
  const requests = [];
  const { elements, click } = setup((url, options) => {
    requests.push({ url, options });
    return new Promise((resolve) => { finish = resolve; });
  });
  assert.equal(elements["check-generated-rule"].disabled, false);
  const pending = click();
  await click();
  assert.equal(elements["check-generated-rule"].disabled, true);
  assert.equal(elements["check-generated-rule"].attributes["aria-busy"], "true");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/check-rule");
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    code, case: {
      bars: [
        { date: "2025-01-02", Open: 100, Close: 101 },
        { date: "2025-01-03", Open: 102, Close: 103 },
        { date: "2025-01-06", Open: 104, Close: 105 },
      ], decision_index: 1, position: "cash", entry_price: null, expected_action: "buy",
    },
  });
  finish(response());
  await pending;
  const text = elements["challenge-result"].textContent;
  for (const value of ["Match", "Expected action: buy", "Reported action: buy", "2025-01-03", hash(code).slice(0, 12)]) {
    assert.ok(text.includes(value), value);
  }
  assert.equal(text.includes(hash(code)), false);
  assert.match(text, /this case only/i);
  assert.equal(elements["challenge-error"].textContent, "");
  assert.equal(elements["check-generated-rule"].disabled, false);
  assert.equal(elements["check-generated-rule"].attributes["aria-busy"], undefined);
  assert.equal(elements["results-status"].textContent, "Keep SMA results");
});

test("mismatch displays the reported action without claiming the rule is verified", async () => {
  const { elements, click } = setup(async () => response(report({ reported_action: "hold", match: false })));
  await click();
  assert.match(elements["challenge-result"].textContent, /Mismatch.*Reported action: hold/);
  assert.equal(elements["challenge-error"].textContent, "");
});

test("a long position sends its positive entry price and expected sell action", async () => {
  let payload;
  const { elements, click, change } = setup(async (url, options) => {
    payload = JSON.parse(options.body);
    return response(report({ expected_action: "sell", reported_action: "sell" }));
  });
  change("challenge-position", "long", "change");
  change("challenge-entry-price", "99.5");
  change("challenge-expected-action", "sell", "change");
  await click();
  assert.equal(payload.case.entry_price, 99.5);
  assert.equal(payload.case.position, "long");
  assert.match(elements["challenge-result"].textContent, /Expected action: sell/);
});

function fillAddedBar(ui, number) {
  const day = new Date(Date.UTC(2025, 0, number + 3)).toISOString().slice(0, 10);
  ui.change(`challenge-bar-${number}-date`, day);
  ui.change(`challenge-bar-${number}-open`, "100");
  ui.change(`challenge-bar-${number}-close`, "101");
  return day;
}

test("adding and removing bars keeps labels, choices, and selected decision valid", async () => {
  const requests = [];
  const ui = setup(async (url, options) => {
    const payload = JSON.parse(options.body);
    requests.push(payload);
    return response(report({ decision_date: payload.case.bars[payload.case.decision_index].date }));
  });
  const list = ui.elements["challenge-bars-list"];
  const decision = ui.elements["challenge-decision-day"];
  assert.equal(list.children.length, 3);
  ui.add();
  assert.equal(list.children.length, 4);
  assert.equal(decision.value, "1");
  assert.deepEqual(decision.children.map((option) => option.value), ["0", "1", "2", "3"]);
  const inputs = list.lastElementChild.querySelectorAll("input");
  assert.deepEqual(inputs.map((input) => input.id), ["challenge-bar-4-date", "challenge-bar-4-open", "challenge-bar-4-close"]);
  assert.deepEqual(list.lastElementChild.querySelectorAll("label").map((label) => label.htmlFor), inputs.map((input) => input.id));
  assert.deepEqual(inputs.map((input) => input.name), ["bar_4_date", "bar_4_open", "bar_4_close"]);
  assert.ok(inputs.every((input) => input.value === ""));
  fillAddedBar(ui, 4);
  ui.change("challenge-decision-day", "3", "change");
  await ui.click();
  assert.equal(requests[0].case.bars.length, 4);
  assert.equal(requests[0].case.decision_index, 3);
  assert.match(ui.elements["challenge-result"].textContent, /2025-01-07/);
  ui.remove();
  assert.equal(list.children.length, 3);
  assert.equal(decision.value, "2");
  assert.doesNotMatch(ui.elements["challenge-result"].textContent, /Match/);
  await ui.click();
  assert.equal(requests[1].case.bars.length, 3);
  assert.equal(requests[1].case.decision_index, 2);
  ui.remove();
  ui.remove();
  assert.equal(list.children.length, 1);
  assert.equal(decision.value, "0");
  assert.equal(ui.elements["remove-challenge-bar"].disabled, true);
  ui.remove();
  assert.equal(list.children.length, 1);
});

test("a rule can be checked at a decision day beyond the first twenty bars", async () => {
  let payload;
  const ui = setup(async (url, options) => {
    payload = JSON.parse(options.body);
    return response(report({ decision_date: payload.case.bars[20].date }));
  });
  for (let i = 4; i <= 21; i += 1) {
    ui.add();
    fillAddedBar(ui, i);
  }
  ui.change("challenge-decision-day", "20", "change");
  await ui.click();
  assert.equal(payload.case.bars.length, 21);
  assert.equal(payload.case.decision_index, 20);
  assert.match(ui.elements["challenge-result"].textContent, /Match/);
});

test("new bars must have valid ordered dates and prices before any request", async () => {
  for (const day of ["", "2025-02-30", "2025-01-06", "2025-01-01", "0000-01-01"]) {
    const ui = setup(() => assert.fail("Invalid new bars must not be sent"));
    ui.add();
    fillAddedBar(ui, 4);
    ui.change("challenge-bar-4-date", day);
    await ui.click();
    assert.match(ui.elements["challenge-error"].textContent, /date/i);
  }
  const ui = setup(async () => response());
  ui.add();
  fillAddedBar(ui, 4);
  ui.change("challenge-bar-4-close", "0");
  await ui.click();
  assert.match(ui.elements["challenge-error"].textContent, /price/i);
  ui.remove();
  await ui.click();
  assert.match(ui.elements["challenge-result"].textContent, /Match/);
});

test("365 bars are accepted, adding a 366th is blocked, and removing re-enables Add", async () => {
  const requests = [];
  const ui = setup(async (url, options) => {
    const payload = JSON.parse(options.body);
    requests.push(payload);
    return response(report({ decision_date: payload.case.bars[payload.case.decision_index].date }));
  });
  for (let i = 4; i <= 365; i += 1) {
    ui.add();
    fillAddedBar(ui, i);
  }
  const list = ui.elements["challenge-bars-list"];
  assert.equal(ui.elements["add-challenge-bar"].disabled, true);
  assert.equal(ui.elements["challenge-decision-day"].children.length, 365);
  assert.match(ui.elements["challenge-bar-count"].textContent, /365 of 365/);
  ui.add();
  assert.equal(list.children.length, 365);
  ui.change("challenge-decision-day", "364", "change");
  await ui.click();
  assert.equal(requests[0].case.bars.length, 365);
  assert.equal(requests[0].case.decision_index, 364);
  assert.match(ui.elements["challenge-result"].textContent, /Match/);
  ui.remove();
  assert.equal(ui.elements["add-challenge-bar"].disabled, false);
  assert.equal(ui.elements["challenge-decision-day"].value, "363");
  ui.add();
  fillAddedBar(ui, 365);
  list.append(list.children[0].cloneNode(true));
  await ui.click();
  assert.equal(requests.length, 1);
  assert.match(ui.elements["challenge-error"].textContent, /365/);
});

test("adding and removing while a check runs invalidates even a restored case", async () => {
  let finish;
  let attempt = 0;
  const ui = setup(() => ++attempt === 1 ? Promise.resolve(response())
    : new Promise((resolve) => { finish = resolve; }));
  await ui.click();
  assert.match(ui.elements["challenge-result"].textContent, /Match/);
  const pending = ui.click();
  ui.add();
  ui.remove();
  finish(response());
  await pending;
  assert.doesNotMatch(ui.elements["challenge-result"].textContent, /Match/);
  assert.equal(ui.elements["challenge-error"].textContent, "");
});

test("invalid dates, prices, decisions, positions and actions send no request", async () => {
  for (const edits of [
    [["challenge-bar-1-date", ""]], [["challenge-bar-1-date", "2025-02-30"]],
    [["challenge-bar-1-date", "0000-01-01"]], [["challenge-bar-1-date", "2025-1-2"]],
    [["challenge-bar-2-date", "2025-01-02"]], [["challenge-bar-3-date", "2025-01-01"]],
    [["challenge-bar-1-open", "0"]], [["challenge-bar-2-close", "-1"]],
    [["challenge-bar-3-open", "Infinity"]], [["challenge-bar-1-close", "NaN"]],
    [["challenge-bar-1-close", ""]], [["challenge-decision-day", ""]],
    [["challenge-decision-day", "3"]], [["challenge-decision-day", "1.5"]],
    [["challenge-position", "flat"]], [["challenge-entry-price", "100"]],
    [["challenge-position", "long"]], [["challenge-position", "long"], ["challenge-entry-price", "0"]],
    [["challenge-position", "long"], ["challenge-entry-price", "100"]],
    [["challenge-expected-action", "sell"]], [["challenge-expected-action", "wait"]],
  ]) {
    const { elements, click, change } = setup(() => assert.fail("Invalid case must not send a request"));
    for (const [id, value] of edits) change(id, value);
    await click();
    assert.ok(elements["challenge-error"].textContent, JSON.stringify(edits));
    assert.doesNotMatch(elements["challenge-result"].textContent, /Match/);
    assert.equal(elements["check-generated-rule"].disabled, false);
  }
});

test("oversized UTF-8 code is rejected before sending", async () => {
  const { elements, click, setCode } = setup(() => assert.fail("Oversized code must not run"));
  setCode("€".repeat(64 * 1024 / 3 + 1));
  await click();
  assert.match(elements["challenge-error"].textContent, /64 KiB/);
});

test("rerunning clears a previous match before API or connection failure", async () => {
  for (const failure of [
    async () => response({ error: "<img src=x onerror=alert(1)> unavailable" }, false),
    async () => { throw new Error("Private network details"); },
    async () => ({ ok: true, json: async () => { throw new Error("Invalid JSON"); } }),
  ]) {
    let attempt = 0;
    const { elements, click } = setup(() => ++attempt === 1 ? Promise.resolve(response()) : failure());
    await click();
    assert.match(elements["challenge-result"].textContent, /Match/);
    const pending = click();
    assert.doesNotMatch(elements["challenge-result"].textContent, /Match/);
    await pending;
    assert.ok(elements["challenge-error"].textContent);
    assert.doesNotMatch(elements["challenge-result"].textContent, /Match/);
    assert.equal(elements["challenge-error"].textContent.includes("Private network details"), false);
    assert.equal(elements["check-generated-rule"].disabled, false);
  }
});

test("malformed or inconsistent comparisons cannot show a match", async () => {
  for (const data of [
    null, {}, report({ match: "true" }), report({ match: false }),
    report({ expected_action: "hold" }), report({ reported_action: "sell", match: false }),
    report({ reported_action: "<script>buy</script>" }), report({ decision_date: "2025-01-06" }),
    report({ code_sha256: "a".repeat(64) }), report({ code_sha256: "short" }),
  ]) {
    const { elements, click } = setup(async () => response(data));
    await click();
    assert.ok(elements["challenge-error"].textContent);
    assert.doesNotMatch(elements["challenge-result"].textContent, /Match/);
  }
});

test("case edits clear matches and discard late successes and errors, even after restoring values", async () => {
  for (const late of [response(), response({ error: "Old failure" }, false), new Error("Old connection failure")]) {
    let finish;
    let fail;
    const { elements, click, change } = setup(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
    const pending = click();
    change("challenge-bar-1-close", "200");
    change("challenge-bar-1-close", "101");
    if (late instanceof Error) fail(late); else finish(late);
    await pending;
    assert.equal(elements["challenge-error"].textContent, "");
    assert.doesNotMatch(elements["challenge-result"].textContent, /Match/);
    assert.equal(elements["check-generated-rule"].disabled, false);
  }
  const { elements, click, change } = setup(async () => response());
  await click();
  change("challenge-decision-day", "0", "change");
  assert.doesNotMatch(elements["challenge-result"].textContent, /Match/);
});

test("new code discards a late response, including one waiting on JSON", async () => {
  for (const newerCode of ["# a newer generated rule", code]) {
    let finishJson;
    let jsonStarted;
    const readingJson = new Promise((resolve) => { jsonStarted = resolve; });
    const { elements, click, setCode } = setup(async () => ({
      ok: true, json: () => {
        jsonStarted();
        return new Promise((resolve) => { finishJson = resolve; });
      },
    }));
    const pending = click();
    await readingJson;
    setCode(newerCode);
    finishJson(report());
    await pending;
    assert.doesNotMatch(elements["challenge-result"].textContent, /Match/);
    assert.equal(elements["challenge-error"].textContent, "");
    assert.equal(elements["check-generated-rule"].disabled, false);
  }
});

test("edits during code hash validation also discard the response", async () => {
  let finishHash;
  let hashStarted;
  const hashing = new Promise((resolve) => { hashStarted = resolve; });
  const crypto = { subtle: { digest: (...args) => {
    hashStarted();
    return new Promise((resolve) => { finishHash = async () => resolve(await webcrypto.subtle.digest(...args)); });
  } } };
  const { elements, click, change } = setup(async () => response(), { crypto });
  const pending = click();
  await hashing;
  change("challenge-expected-action", "hold", "change");
  await finishHash();
  await pending;
  assert.doesNotMatch(elements["challenge-result"].textContent, /Match/);
  assert.equal(elements["challenge-error"].textContent, "");
  assert.equal(elements["check-generated-rule"].disabled, false);
});

test("real generation signals clear a match and discard a pending check when generation fails", async () => {
  let finish;
  let checks = 0;
  let generations = 0;
  const { elements, click } = setup((url) => {
    if (url === "/api/generate") {
      return Promise.resolve(++generations === 1
        ? response({ brief: "Buy.", explanation: "Buy a signal.", code })
        : response({ error: "Generation failed" }, false));
    }
    assert.equal(url, "/api/check-rule");
    return ++checks === 1 ? Promise.resolve(response()) : new Promise((resolve) => { finish = resolve; });
  }, { ready: false, generation: true });
  const generate = elements["generate-strategy"].listeners.click;
  assert.equal(elements["check-generated-rule"].disabled, true);
  await generate();
  assert.equal(elements["check-generated-rule"].disabled, false);
  await click();
  assert.match(elements["challenge-result"].textContent, /Match/);
  const pending = click();
  await generate();
  finish(response());
  await pending;
  assert.doesNotMatch(elements["challenge-result"].textContent, /Match/);
  assert.equal(elements["check-generated-rule"].disabled, true);
  assert.equal(elements["challenge-error"].textContent, "");
});
