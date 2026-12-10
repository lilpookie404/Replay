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
const storageKey = "replay.challengeCases";

function memoryStorage() {
  const values = new Map();
  return {
    values,
    getItem(key) { return values.get(key) ?? null; },
    setItem(key, value) { values.set(key, value); },
  };
}

function setup(fetch, { ready = true, generation = false, crypto = webcrypto, storage = memoryStorage() } = {}) {
  const downloads = [];
  const objectURLs = new Map();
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
      click() {
        if (this.tagName === "a") downloads.push({ name: this.download, blob: objectURLs.get(this.href) });
      },
    };
  }
  const elements = {};
  const document = Object.assign(element(), {
    getElementById: (id) => elements["challenge-bars-list"]?.querySelectorAll("input").find((input) => input.id === id)
      ?? (elements[id] ??= Object.assign(element(), { id })),
    createElement: (tagName) => element(tagName), createTextNode: (textContent) => ({ textContent }),
  });
  const get = document.getElementById;
  document.body = element("body");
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
  const context = createContext({
    document, fetch, crypto, TextEncoder, Event, Blob, localStorage: storage,
    URL: {
      createObjectURL(blob) { const url = `blob:test/${objectURLs.size}`; objectURLs.set(url, blob); return url; },
      revokeObjectURL(url) { objectURLs.delete(url); },
    },
    setTimeout(callback) { callback(); },
  });
  if (generation) runInContext(readFileSync(`${__dirname}/static/generate.js`, "utf8"), context);
  runInContext(script, context);
  return {
    elements, click: get("check-generated-rule").listeners.click,
    add: get("add-challenge-bar").listeners.click,
    remove: get("remove-challenge-bar").listeners.click,
    save: get("save-challenge-case").listeners.click,
    load: get("load-challenge-case").listeners.click,
    retest: get("retest-saved-cases").listeners.click,
    storage,
    downloads,
    exportCases: get("export-challenge-cases").listeners.click,
    importFile(file) {
      get("import-challenge-cases").files = file ? [file] : [];
      const pending = get("import-challenge-cases").listeners.change();
      get("challenge-form").dispatchEvent(new Event("change"));
      return pending;
    },
    change(id, value, type = "input") {
      get(id).value = value;
      get(id).dispatchEvent(new Event(type));
      get("challenge-form").dispatchEvent(new Event(type));
    },
    setIdea(value) {
      get("idea").value = value;
      get("code-output").dataset.ready = "false";
      document.dispatchEvent(new Event("replay:code-changed"));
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
  for (const id of ["challenge-case-name", "save-challenge-case", "saved-challenge-case", "load-challenge-case", "challenge-storage-error"]) {
    assert.ok(template.includes(`id="${id}"`));
  }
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

test("saving stores only version, idea, name, and validated case without generating or checking code", () => {
  const ui = setup(() => assert.fail("Saving must not send a request"), { ready: false });
  ui.change("challenge-case-name", "  Entry signal  ");
  ui.save();
  const saved = JSON.parse(ui.storage.getItem(storageKey));
  assert.deepEqual(Object.keys(saved).sort(), ["cases", "schema_version"]);
  assert.equal(saved.schema_version, 1);
  assert.deepEqual(saved.cases, [{
    idea: "Buy a breakout.", name: "Entry signal", case: {
      bars: [
        { date: "2025-01-02", Open: 100, Close: 101 },
        { date: "2025-01-03", Open: 102, Close: 103 },
        { date: "2025-01-06", Open: 104, Close: 105 },
      ], decision_index: 1, position: "cash", entry_price: null, expected_action: "buy",
    },
  }]);
  assert.match(ui.elements["challenge-storage-status"].textContent, /Saved/);
  assert.equal(ui.elements["challenge-storage-error"].textContent, "");
  assert.equal(ui.elements["saved-challenge-case"].value, "Entry signal");
});

test("reloading restores saved bars and every decision field and clears an old match", async () => {
  const storage = memoryStorage();
  const original = setup(() => assert.fail("Saving must not check"), { storage });
  original.add();
  fillAddedBar(original, 4);
  original.change("challenge-decision-day", "3", "change");
  original.change("challenge-position", "long", "change");
  original.change("challenge-entry-price", "99.5");
  original.change("challenge-expected-action", "sell", "change");
  original.change("challenge-case-name", "Exit case");
  original.save();
  const ui = setup(async () => response(), { storage });
  await ui.click();
  assert.match(ui.elements["challenge-result"].textContent, /Match/);
  ui.change("saved-challenge-case", "Exit case", "change");
  assert.equal(ui.elements["load-challenge-case"].disabled, false);
  ui.load();
  assert.equal(ui.elements["challenge-bars-list"].children.length, 4);
  const last = ui.elements["challenge-bars-list"].lastElementChild.querySelectorAll("input");
  assert.deepEqual(last.map((input) => input.value), ["2025-01-07", "100", "101"]);
  assert.equal(ui.elements["challenge-decision-day"].value, "3");
  assert.equal(ui.elements["challenge-position"].value, "long");
  assert.equal(ui.elements["challenge-entry-price"].value, "99.5");
  assert.equal(ui.elements["challenge-expected-action"].value, "sell");
  assert.equal(ui.elements["challenge-case-name"].value, "Exit case");
  assert.doesNotMatch(ui.elements["challenge-result"].textContent, /Match/);
  assert.match(ui.elements["challenge-storage-status"].textContent, /Loaded/);
});

test("multiple cases stay separate by idea and duplicate trimmed names never overwrite", () => {
  const ui = setup(() => assert.fail("Storage must not send requests"));
  for (const name of ["Entry", "Hold"]) {
    ui.change("challenge-case-name", name);
    ui.save();
  }
  const before = ui.storage.getItem(storageKey);
  ui.change("challenge-case-name", " Entry ");
  ui.change("challenge-bar-1-close", "500");
  ui.save();
  assert.match(ui.elements["challenge-storage-error"].textContent, /already exists/i);
  assert.equal(ui.storage.getItem(storageKey), before);
  ui.setIdea("Sell after a drop.");
  assert.equal(ui.elements["saved-challenge-case"].children.length, 1);
  ui.change("challenge-case-name", "Entry");
  ui.save();
  assert.equal(JSON.parse(ui.storage.getItem(storageKey)).cases.length, 3);
  ui.setIdea("  Buy a breakout.  ");
  assert.deepEqual(ui.elements["saved-challenge-case"].children.slice(1).map((option) => option.value), ["Entry", "Hold"]);
});

test("regeneration and generation failure keep saved cases without writing code or results", async () => {
  let attempt = 0;
  const ui = setup(async (url) => {
    assert.equal(url, "/api/generate");
    return ++attempt <= 2 ? response({ brief: "Buy.", explanation: "Buy.", code: code + attempt })
      : response({ error: "Generation failed" }, false);
  }, { generation: true, ready: false });
  ui.change("challenge-case-name", "Kept case");
  ui.save();
  const saved = ui.storage.getItem(storageKey);
  for (let i = 0; i < 3; i += 1) {
    await ui.elements["generate-strategy"].listeners.click();
    assert.equal(ui.storage.getItem(storageKey), saved);
    assert.equal(ui.elements["saved-challenge-case"].children[1].value, "Kept case");
  }
});

test("saving requires a name, an idea, and a valid case", () => {
  const ui = setup(() => assert.fail("Invalid saves must not send requests"));
  ui.save();
  assert.match(ui.elements["challenge-storage-error"].textContent, /name/i);
  ui.change("challenge-case-name", "Invalid");
  ui.change("challenge-bar-1-date", "2025-02-30");
  ui.save();
  assert.match(ui.elements["challenge-storage-error"].textContent, /date/i);
  ui.setIdea(" ");
  ui.save();
  assert.match(ui.elements["challenge-storage-error"].textContent, /idea/i);
  assert.equal(ui.storage.values.size, 0);
});

test("missing, denied, or full browser storage shows a visible error without false success", () => {
  for (const storage of [null, { getItem() { throw new Error("Private storage details"); } }, {
    getItem() { return null; }, setItem() { throw new Error("Quota exceeded"); },
  }]) {
    const ui = setup(() => assert.fail("Storage failures must not send requests"), { storage });
    ui.change("challenge-case-name", "Case");
    ui.save();
    assert.match(ui.elements["challenge-storage-error"].textContent, /storage.*(unavailable|full)/i);
    assert.equal(ui.elements["challenge-storage-status"].textContent, "");
    assert.doesNotMatch(ui.elements["challenge-storage-error"].textContent, /Private storage details|Quota exceeded/);
  }
});

test("storage failures after saving preserve existing data and do not claim a save or load", () => {
  const storage = memoryStorage();
  const ui = setup(() => assert.fail("Storage must not send requests"), { storage });
  ui.change("challenge-case-name", "Original");
  ui.save();
  const original = storage.getItem(storageKey);
  storage.setItem = () => { throw new Error("Quota exceeded"); };
  ui.change("challenge-case-name", "New case");
  ui.save();
  assert.equal(storage.getItem(storageKey), original);
  assert.match(ui.elements["challenge-storage-error"].textContent, /full or unavailable/);
  assert.equal(ui.elements["challenge-storage-status"].textContent, "");
  ui.change("challenge-bar-1-close", "200");
  storage.getItem = () => { throw new Error("Read denied"); };
  ui.load();
  assert.equal(ui.elements["challenge-bar-1-close"].value, "200");
  assert.match(ui.elements["challenge-storage-error"].textContent, /storage is unavailable/i);
  assert.equal(ui.elements["challenge-storage-status"].textContent, "");
});

test("malformed saved data is neither loaded nor overwritten", () => {
  const fixture = setup(() => assert.fail("Storage must not send requests"));
  fixture.change("challenge-case-name", "Original");
  fixture.save();
  const valid = JSON.parse(fixture.storage.getItem(storageKey));
  const malformed = ["{", "null", JSON.stringify({ ...valid, schema_version: 2 }),
    JSON.stringify({ ...valid, code: "Never save code" })];
  for (const mutate of [
    (data) => { data.cases[0].case.bars[0].Open = "100"; },
    (data) => { data.cases[0].case.bars[0].date = "2025-02-30"; },
    (data) => { data.cases[0].case.decision_index = 99; },
    (data) => { data.cases[0].case.expected_action = "sell"; },
    (data) => { data.cases[0].case.entry_price = 100; },
    (data) => { data.cases[0].result = { match: true }; },
    (data) => { data.cases.push(data.cases[0]); },
  ]) {
    const data = JSON.parse(JSON.stringify(valid));
    mutate(data);
    malformed.push(JSON.stringify(data));
  }
  for (const raw of malformed) {
    const storage = memoryStorage();
    storage.setItem(storageKey, raw);
    const ui = setup(() => assert.fail("Malformed data must not send requests"), { storage });
    assert.match(ui.elements["challenge-storage-error"].textContent, /saved cases.*(malformed|schema)/i);
    ui.change("challenge-case-name", "New case");
    ui.save();
    ui.change("saved-challenge-case", "Original", "change");
    ui.load();
    assert.equal(storage.getItem(storageKey), raw);
    assert.equal(ui.elements["challenge-bars-list"].children.length, 3);
    assert.equal(ui.elements["challenge-bar-1-date"].value, "2025-01-02");
  }
});

test("loading a case invalidates an in-flight comparison even if its values are identical", async () => {
  let finish;
  const ui = setup(() => new Promise((resolve) => { finish = resolve; }));
  ui.change("challenge-case-name", "Saved");
  ui.save();
  const pending = ui.click();
  ui.load();
  finish(response());
  await pending;
  assert.doesNotMatch(ui.elements["challenge-result"].textContent, /Match/);
  assert.equal(ui.elements["challenge-error"].textContent, "");
});

test("JSON backup round trip exports every idea and merges once without code or results", async () => {
  const source = setup(() => assert.fail("Backups must not send requests"));
  for (const [idea, name] of [["Buy a breakout.", "Entry"], ["Buy a breakout.", "Hold"], ["Sell after a drop.", "Exit"]]) {
    source.setIdea(idea);
    source.change("challenge-case-name", name);
    source.save();
  }
  source.setIdea("");
  source.exportCases();
  assert.equal(source.downloads.length, 1);
  assert.equal(source.downloads[0].name, "replay-cases-v1.json");
  assert.equal(source.downloads[0].blob.type, "application/json");
  const exported = JSON.parse(await source.downloads[0].blob.text());
  assert.deepEqual(exported, JSON.parse(source.storage.getItem(storageKey)));
  assert.equal(exported.schema_version, 1);
  assert.equal(exported.cases.length, 3);
  for (const item of exported.cases) assert.deepEqual(Object.keys(item).sort(), ["case", "idea", "name"]);

  const target = setup(() => assert.fail("Import must not send requests"));
  target.change("challenge-case-name", "Existing");
  target.save();
  let writes = 0;
  const setItem = target.storage.setItem;
  target.storage.setItem = (...args) => { writes += 1; setItem(...args); };
  await target.importFile(source.downloads[0].blob);
  const merged = JSON.parse(target.storage.getItem(storageKey));
  assert.equal(writes, 1);
  assert.equal(merged.cases.length, 4);
  assert.deepEqual(merged.cases.slice(1), exported.cases);
  assert.match(target.elements["challenge-storage-status"].textContent, /Imported 3/);
  assert.equal(target.elements["challenge-storage-error"].textContent, "");
  target.change("saved-challenge-case", "Entry", "change");
  target.load();
  assert.equal(target.elements["challenge-expected-action"].value, "buy");
});

test("import rejects unsupported schema, invalid cases, unknown fields, and both kinds of duplicates atomically", async () => {
  const source = setup(() => assert.fail("Backups must not send requests"));
  source.change("challenge-case-name", "Imported");
  source.save();
  const valid = JSON.parse(source.storage.getItem(storageKey));
  const inputs = [
    ["{", /valid JSON/i],
    [JSON.stringify({ ...valid, schema_version: 2 }), /version/i],
    [JSON.stringify({ ...valid, code: "Never import code" }), /collection|fields/i],
    [JSON.stringify({ ...valid, cases: [valid.cases[0], valid.cases[0]] }), /duplicate/i],
    [JSON.stringify({ ...valid, cases: [{ ...valid.cases[0], name: "Existing" }] }), /duplicate/i],
  ];
  const invalid = JSON.parse(JSON.stringify(valid.cases[0]));
  invalid.name = "Invalid second case";
  invalid.case.bars[0].Close = 0;
  inputs.push([JSON.stringify({ ...valid, cases: [valid.cases[0], invalid] }), /price/i]);
  for (const [text, message] of inputs) {
    const ui = setup(() => assert.fail("Import must not send requests"));
    ui.change("challenge-case-name", "Existing");
    ui.save();
    const before = ui.storage.getItem(storageKey);
    let writes = 0;
    ui.storage.setItem = () => { writes += 1; assert.fail("Invalid imports must not write"); };
    await ui.importFile(new Blob([text]));
    assert.equal(writes, 0);
    assert.equal(ui.storage.getItem(storageKey), before);
    assert.match(ui.elements["challenge-storage-error"].textContent, message);
    assert.equal(ui.elements["challenge-storage-status"].textContent, "");
    assert.equal(ui.elements["import-challenge-cases"].disabled, false);
  }
});

test("oversized or unreadable imports are rejected without a storage write", async () => {
  for (const file of [
    { size: 5 * 1024 * 1024 + 1, text() { assert.fail("Oversized files must not be read"); } },
    { size: 10, text() { throw new Error("Private filename details"); } },
  ]) {
    const ui = setup(() => assert.fail("Import must not send requests"));
    const before = ui.storage.getItem(storageKey);
    let writes = 0;
    ui.storage.setItem = () => { writes += 1; };
    await ui.importFile(file);
    assert.equal(writes, 0);
    assert.equal(ui.storage.getItem(storageKey), before);
    assert.match(ui.elements["challenge-storage-error"].textContent, /5 MiB|read.*backup/i);
    assert.doesNotMatch(ui.elements["challenge-storage-error"].textContent, /Private filename/);
    assert.equal(ui.elements["import-challenge-cases"].value, "");
  }
});

test("the 5 MiB boundary is accepted and export refuses a larger, unrestorable backup", async () => {
  const limit = 5 * 1024 * 1024;
  const text = JSON.stringify({ schema_version: 1, cases: [] });
  const ui = setup(() => assert.fail("Backups must not send requests"));
  await ui.importFile(new Blob([text, " ".repeat(limit - text.length)]));
  assert.equal(ui.elements["challenge-storage-error"].textContent, "");
  assert.match(ui.elements["challenge-storage-status"].textContent, /Imported 0/);
  ui.change("challenge-case-name", "Large idea");
  ui.save();
  const data = JSON.parse(ui.storage.getItem(storageKey));
  data.cases[0].idea = "x".repeat(limit);
  ui.storage.setItem(storageKey, JSON.stringify(data));
  ui.exportCases();
  assert.equal(ui.downloads.length, 0);
  assert.match(ui.elements["challenge-storage-error"].textContent, /5 MiB/);
});

test("an import storage-full failure preserves existing cases without claiming success", async () => {
  const source = setup(() => assert.fail("Backups must not send requests"));
  source.change("challenge-case-name", "Imported");
  source.save();
  const target = setup(() => assert.fail("Import must not send requests"));
  target.change("challenge-case-name", "Existing");
  target.save();
  const before = target.storage.getItem(storageKey);
  let writes = 0;
  target.storage.setItem = () => { writes += 1; throw new Error("Quota exceeded"); };
  await target.importFile(new Blob([source.storage.getItem(storageKey)]));
  assert.equal(writes, 1);
  assert.equal(target.storage.getItem(storageKey), before);
  assert.match(target.elements["challenge-storage-error"].textContent, /full or unavailable/);
  assert.equal(target.elements["challenge-storage-status"].textContent, "");
});

test("import rereads storage after the file finishes reading and prevents duplicate imports", async () => {
  const source = setup(() => assert.fail("Backups must not send requests"));
  source.change("challenge-case-name", "Imported");
  source.save();
  let finish;
  const target = setup(() => assert.fail("Import must not send requests"));
  const pending = target.importFile({ size: 1000, text: () => new Promise((resolve) => { finish = resolve; }) });
  assert.equal(target.elements["import-challenge-cases"].disabled, true);
  await target.importFile({ size: 1, text() { assert.fail("Duplicate import must not read"); } });
  target.change("challenge-case-name", "Saved while reading");
  target.save();
  finish(source.storage.getItem(storageKey));
  await pending;
  const cases = JSON.parse(target.storage.getItem(storageKey)).cases;
  assert.deepEqual(cases.map((item) => item.name), ["Saved while reading", "Imported"]);
});

test("export refuses malformed stored data and contains a visible trading-idea disclosure", () => {
  const storage = memoryStorage();
  storage.setItem(storageKey, JSON.stringify({ schema_version: 1, cases: [], result: { match: true } }));
  const ui = setup(() => assert.fail("Export must not send requests"), { storage });
  ui.exportCases();
  assert.equal(ui.downloads.length, 0);
  assert.match(ui.elements["challenge-storage-error"].textContent, /malformed|schema/i);
  const template = readFileSync(`${__dirname}/templates/index.html`, "utf8");
  assert.match(template, /including trading idea text/);
});

function saveCases(ui, names) {
  for (const name of names) {
    ui.change("challenge-case-name", name);
    ui.save();
  }
}

function comparisonFor(payload, action = payload.case.expected_action) {
  return {
    expected_action: payload.case.expected_action, reported_action: action,
    match: action === payload.case.expected_action,
    decision_date: payload.case.bars[payload.case.decision_index].date,
    code_sha256: hash(payload.code),
  };
}

test("saved cases retest sequentially, show progress, and block overlapping runs", async () => {
  const requests = [];
  const finishes = [];
  let firstStarted;
  let secondStarted;
  const first = new Promise((resolve) => { firstStarted = resolve; });
  const second = new Promise((resolve) => { secondStarted = resolve; });
  const ui = setup((url, options) => {
    assert.equal(url, "/api/check-rule");
    requests.push(JSON.parse(options.body));
    const pending = new Promise((resolve) => { finishes.push(resolve); });
    (requests.length === 1 ? firstStarted : secondStarted)();
    return pending;
  });
  assert.equal(ui.elements["retest-saved-cases"].disabled, true);
  saveCases(ui, ["Entry", "Hold"]);
  assert.equal(ui.elements["retest-saved-cases"].disabled, false);
  const before = ui.storage.getItem(storageKey);
  const pending = ui.retest();
  await first;
  await ui.retest();
  await ui.click();
  assert.equal(requests.length, 1);
  assert.equal(ui.elements["retest-saved-cases"].disabled, true);
  assert.match(ui.elements["retest-results"].textContent, /0 of 2/);
  assert.deepEqual(Object.keys(requests[0]).sort(), ["case", "code"]);
  assert.equal(requests[0].code, code);
  finishes[0](response(comparisonFor(requests[0])));
  await second;
  assert.equal(requests.length, 2);
  assert.match(ui.elements["retest-results"].textContent, /1 of 2.*1 pass.*0 mismatch.*0 error/);
  finishes[1](response(comparisonFor(requests[1])));
  await pending;
  assert.match(ui.elements["retest-results"].textContent, /complete.*2 of 2.*2 pass.*0 mismatch.*0 error/i);
  assert.equal(ui.storage.getItem(storageKey), before);
  assert.equal(ui.elements["retest-saved-cases"].disabled, false);
  assert.equal(ui.elements["results-status"].textContent, "Keep SMA results");
});

test("a retest shows only the first mismatch with its decision date and saved bars", async () => {
  const ui = setup(async (url, options) => response(comparisonFor(JSON.parse(options.body), "hold")));
  ui.change("challenge-bar-1-close", "111");
  ui.change("challenge-decision-day", "2", "change");
  saveCases(ui, ["First mismatch"]);
  ui.change("challenge-bar-1-close", "222");
  saveCases(ui, ["Second mismatch"]);
  await ui.retest();
  assert.match(ui.elements["retest-results"].textContent, /0 pass.*2 mismatch.*0 error/);
  const detail = ui.elements["retest-mismatch"].textContent;
  for (const text of ["First mismatch", "2025-01-06", "Expected action: buy", "Reported action: hold", "111", "2025-01-02"]) {
    assert.ok(detail.includes(text), text);
  }
  assert.equal(detail.includes("Second mismatch"), false);
  assert.equal(detail.includes("222"), false);
  assert.equal(ui.elements["retest-mismatch"].hidden, false);
});

test("API, connection, and malformed-report failures count as errors while remaining cases continue", async () => {
  for (const failure of [
    async () => response({ error: "Private sandbox failure details" }, false),
    async () => { throw new Error("Private connection details"); },
    async () => response(report({ code_sha256: "0".repeat(64) })),
  ]) {
    let attempts = 0;
    const ui = setup(async (url, options) => ++attempts === 1
      ? failure() : response(comparisonFor(JSON.parse(options.body))));
    saveCases(ui, ["Unavailable", "Matching"]);
    await ui.retest();
    assert.equal(attempts, 2);
    assert.match(ui.elements["retest-results"].textContent, /complete.*1 pass.*0 mismatch.*1 error/i);
    assert.doesNotMatch(ui.elements["retest-results"].textContent, /Private/);
    assert.equal(ui.elements["retest-mismatch"].hidden, true);
  }
});

test("regeneration retests the same saved cases against the new code without changing storage", async () => {
  let generations = 0;
  const checkedCodes = [];
  const ui = setup(async (url, options) => {
    if (url === "/api/generate") {
      return response({ brief: "Buy.", explanation: "Buy.", code: code + ++generations });
    }
    const payload = JSON.parse(options.body);
    checkedCodes.push(payload.code);
    return response(comparisonFor(payload, generations === 1 ? "buy" : "hold"));
  }, { generation: true, ready: false });
  saveCases(ui, ["Entry", "Hold"]);
  const before = ui.storage.getItem(storageKey);
  await ui.elements["generate-strategy"].listeners.click();
  await ui.retest();
  assert.match(ui.elements["retest-results"].textContent, /2 pass.*0 mismatch/);
  await ui.elements["generate-strategy"].listeners.click();
  assert.equal(checkedCodes.length, 2);
  assert.doesNotMatch(ui.elements["retest-results"].textContent, /2 pass/);
  await ui.retest();
  assert.deepEqual(checkedCodes, [code + "1", code + "1", code + "2", code + "2"]);
  assert.match(ui.elements["retest-results"].textContent, /0 pass.*2 mismatch/);
  assert.equal(ui.storage.getItem(storageKey), before);
});

test("idea or code changes hide partial counts and discard late retest responses", async () => {
  for (const [edit, lateSuccess] of [
    [(ui) => ui.setCode(code), true], [(ui) => ui.setCode(code), false],
    [(ui) => ui.setIdea("Another idea"), true], [(ui) => ui.setIdea("Another idea"), false],
  ]) {
    let attempts = 0;
    let finish;
    let latePayload;
    let secondStarted;
    const second = new Promise((resolve) => { secondStarted = resolve; });
    const ui = setup((url, options) => {
      if (++attempts === 1) return Promise.resolve(response(comparisonFor(JSON.parse(options.body))));
      latePayload = JSON.parse(options.body);
      secondStarted();
      return new Promise((resolve) => { finish = resolve; });
    });
    saveCases(ui, ["First", "Second", "Never sent"]);
    const pending = ui.retest();
    await second;
    assert.match(ui.elements["retest-results"].textContent, /1 pass/);
    edit(ui);
    finish(lateSuccess ? response(comparisonFor(latePayload)) : response({ error: "Stale failure" }, false));
    await pending;
    assert.equal(attempts, 2);
    assert.doesNotMatch(ui.elements["retest-results"].textContent, /1 pass|Stale/);
    assert.equal(ui.elements["retest-error"].textContent, "");
    assert.equal(ui.elements["retest-mismatch"].hidden, true);
  }
});

test("saving another case clears a running snapshot and stops its remaining requests", async () => {
  let finish;
  let payload;
  let started;
  const checking = new Promise((resolve) => { started = resolve; });
  let requests = 0;
  const ui = setup((url, options) => {
    requests += 1;
    payload = JSON.parse(options.body);
    started();
    return new Promise((resolve) => { finish = resolve; });
  });
  saveCases(ui, ["First", "Second"]);
  const pending = ui.retest();
  await checking;
  saveCases(ui, ["Added during retest"]);
  finish(response(comparisonFor(payload)));
  await pending;
  assert.equal(requests, 1);
  assert.equal(JSON.parse(ui.storage.getItem(storageKey)).cases.length, 3);
  assert.doesNotMatch(ui.elements["retest-results"].textContent, /1 pass/);
  assert.equal(ui.elements["retest-error"].textContent, "");
});

test("retesting excludes other ideas and rejects missing code or unreadable saved data before requests", async () => {
  let attempts = 0;
  const ui = setup(async (url, options) => {
    attempts += 1;
    return response(comparisonFor(JSON.parse(options.body)));
  });
  saveCases(ui, ["Here"]);
  ui.setIdea("Another idea");
  saveCases(ui, ["Elsewhere"]);
  ui.setIdea("Buy a breakout.");
  await ui.retest();
  assert.equal(attempts, 0);
  ui.setCode(code);
  await ui.retest();
  assert.equal(attempts, 1);
  ui.storage.setItem(storageKey, "{");
  await ui.retest();
  assert.equal(attempts, 1);
  assert.match(ui.elements["retest-error"].textContent, /saved cases.*malformed/i);
});

test("a code hash failure restores controls without claiming a retest is still running", async () => {
  let requests = 0;
  const crypto = { subtle: { digest: async () => { throw new Error("Private crypto details"); } } };
  const ui = setup(() => { requests += 1; }, { crypto });
  saveCases(ui, ["Entry"]);
  await ui.retest();
  assert.equal(requests, 0);
  assert.doesNotMatch(ui.elements["retest-results"].textContent, /Retesting:/);
  assert.match(ui.elements["retest-error"].textContent, /Could not start/);
  assert.doesNotMatch(ui.elements["retest-error"].textContent, /Private crypto/);
  assert.equal(ui.elements["retest-saved-cases"].disabled, false);
  assert.equal(ui.elements["retest-saved-cases"].attributes["aria-busy"], undefined);
});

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
