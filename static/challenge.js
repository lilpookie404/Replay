(() => {
  const form = document.getElementById("challenge-form");
  const button = document.getElementById("check-generated-rule");
  const code = document.getElementById("code-output");
  const result = document.getElementById("challenge-result");
  const error = document.getElementById("challenge-error");
  const availability = document.getElementById("challenge-availability");
  const barList = document.getElementById("challenge-bars-list");
  const addBar = document.getElementById("add-challenge-bar");
  const removeBar = document.getElementById("remove-challenge-bar");
  const decisionDay = document.getElementById("challenge-decision-day");
  const caseName = document.getElementById("challenge-case-name");
  const saveCase = document.getElementById("save-challenge-case");
  const savedCase = document.getElementById("saved-challenge-case");
  const loadCase = document.getElementById("load-challenge-case");
  const storageError = document.getElementById("challenge-storage-error");
  const storageStatus = document.getElementById("challenge-storage-status");
  const exportCases = document.getElementById("export-challenge-cases");
  const importCases = document.getElementById("import-challenge-cases");
  const retestButton = document.getElementById("retest-saved-cases");
  const retestResults = document.getElementById("retest-results");
  const retestMismatch = document.getElementById("retest-mismatch");
  const retestError = document.getElementById("retest-error");
  const STORAGE_KEY = "replay.challengeCases";
  const MAX_BARS = 365;
  const MAX_BACKUP_BYTES = 5 * 1024 * 1024;
  let revision = 0;
  let busy = false;
  let importing = false;
  let retesting = false;
  let savedCaseCount = 0;
  let retestRevision = 0;

  function readyCode() {
    return code.dataset.ready === "true" && code.textContent.trim() ? code.textContent : null;
  }

  function updateButton() {
    button.disabled = busy || !readyCode();
    button.textContent = busy && !retesting ? "Checking..." : "Check generated rule";
    retestButton.disabled = busy || !readyCode() || !savedCaseCount;
    retestButton.textContent = retesting ? "Retesting..." : "Retest saved cases";
    availability.textContent = busy ? "Wait for the current check to finish."
      : readyCode() ? "Ready to check one synthetic case."
      : "Generate a strategy before checking this synthetic case.";
    if (busy && !retesting) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
    if (retesting) retestButton.setAttribute("aria-busy", "true");
    else retestButton.removeAttribute("aria-busy");
  }

  function invalidate() {
    revision += 1;
    result.textContent = "No challenge checked yet.";
    error.textContent = "";
    updateButton();
  }

  form.addEventListener("input", invalidate);
  form.addEventListener("change", invalidate);
  document.addEventListener("replay:code-changed", () => {
    invalidate();
    clearRetest();
    refreshSavedCases();
  });
  clearRetest();
  syncBars();
  updateButton();
  refreshSavedCases();

  function syncBars() {
    const selected = Number(decisionDay.value);
    const count = barList.children.length;
    decisionDay.replaceChildren(...Array.from({ length: count }, (_, i) => {
      const option = document.createElement("option");
      option.value = String(i);
      option.textContent = `Bar ${i + 1}`;
      return option;
    }));
    decisionDay.value = String(Number.isInteger(selected) && selected >= 0 ? Math.min(selected, count - 1) : 0);
    addBar.disabled = count >= MAX_BARS;
    removeBar.disabled = count <= 1;
    document.getElementById("challenge-bar-count").textContent = `${count} of ${MAX_BARS} bars`;
  }

  function createBar(number) {
    const row = barList.children[0].cloneNode(true);
    row.querySelector("legend").textContent = `Bar ${number}`;
    const labels = row.querySelectorAll("label");
    row.querySelectorAll("input").forEach((input, i) => {
      const field = ["date", "open", "close"][i];
      input.id = `challenge-bar-${number}-${field}`;
      input.name = `bar_${number}_${field}`;
      input.value = "";
      labels[i].htmlFor = input.id;
    });
    return row;
  }

  addBar.addEventListener("click", () => {
    if (barList.children.length >= MAX_BARS) return;
    const row = createBar(barList.children.length + 1);
    barList.append(row);
    syncBars();
    invalidate();
    row.querySelector("input").focus();
  });

  removeBar.addEventListener("click", () => {
    if (barList.children.length <= 1) return;
    barList.lastElementChild.remove();
    syncBars();
    invalidate();
  });

  function readCase() {
    const rows = Array.from(barList.children);
    const entry = document.getElementById("challenge-entry-price");
    const decision = decisionDay.value;
    return validateCase({
      bars: rows.map((row) => {
        const [day, open, close] = row.querySelectorAll("input");
        return { date: day.value, Open: open.valueAsNumber, Close: close.valueAsNumber };
      }),
      decision_index: /^(0|[1-9]\d*)$/.test(decision) ? Number(decision) : NaN,
      position: document.getElementById("challenge-position").value,
      entry_price: entry.value.trim() ? entry.valueAsNumber : null,
      expected_action: document.getElementById("challenge-expected-action").value,
    });
  }

  function hasFields(value, fields) {
    return value !== null && typeof value === "object" && !Array.isArray(value)
      && Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
  }

  function validateCase(value) {
    if (!hasFields(value, ["bars", "decision_index", "position", "entry_price", "expected_action"])) {
      throw new Error("Invalid case fields.");
    }
    const { bars, decision_index: decision, position, entry_price: entryPrice, expected_action: expected } = value;
    if (!Array.isArray(bars) || bars.length < 1 || bars.length > MAX_BARS) {
      throw new Error(`Use 1 to ${MAX_BARS} synthetic bars.`);
    }
    bars.forEach((bar, index) => {
      const i = index + 1;
      if (!hasFields(bar, ["date", "Open", "Close"])) throw new Error(`Bar ${i} has invalid fields.`);
      const day = bar.date;
      const time = typeof day === "string" ? Date.parse(`${day}T00:00:00Z`) : NaN;
      if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith("0000")
          || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== day) {
        throw new Error(`Bar ${i} needs a valid date (YYYY-MM-DD).`);
      }
      if (![bar.Open, bar.Close].every((price) => Number.isFinite(price) && price > 0)) {
        throw new Error(`Bar ${i} Open and Close must be positive finite prices.`);
      }
    });
    if (bars.some((bar, i) => i > 0 && bar.date <= bars[i - 1].date)) {
      throw new Error("Bar dates must be unique and ordered from oldest to newest.");
    }
    if (!Number.isInteger(decision) || decision < 0 || decision >= bars.length) {
      throw new Error("Choose a decision day from the displayed bars.");
    }
    if (!["cash", "long"].includes(position)) throw new Error("Choose cash or long as the starting position.");
    if ((position === "cash" && entryPrice !== null)
        || (position === "long" && (!Number.isFinite(entryPrice) || entryPrice <= 0))) {
      throw new Error("Leave entry price blank in cash; enter a positive finite price when long.");
    }
    if (!(position === "cash" ? ["buy", "hold"] : ["sell", "hold"]).includes(expected)) {
      throw new Error("Expected action must be buy or hold in cash, or sell or hold when long.");
    }
    return value;
  }

  function currentIdea() {
    return document.getElementById("idea").value.trim();
  }

  function readSavedCases() {
    let raw;
    try {
      raw = localStorage.getItem(STORAGE_KEY);
    } catch {
      throw new Error("Browser storage is unavailable. Saved cases could not be read.");
    }
    if (raw === null) return { schema_version: 1, cases: [] };
    try {
      return validateSavedCases(JSON.parse(raw));
    } catch {
      throw new Error("Saved cases are malformed or use an unsupported schema. Existing storage was not changed.");
    }
  }

  function validateSavedCases(data) {
    if (!hasFields(data, ["schema_version", "cases"]) || !Array.isArray(data.cases)) {
      throw new Error("Case collection must contain only schema_version and a cases array.");
    }
    if (data.schema_version !== 1) throw new Error("Unsupported schema version. Use a version 1 case backup.");
    const names = new Set();
    for (const item of data.cases) {
      if (!hasFields(item, ["idea", "name", "case"])
          || typeof item.idea !== "string" || !item.idea.trim() || item.idea !== item.idea.trim()
          || typeof item.name !== "string" || !item.name.trim() || item.name !== item.name.trim() || item.name.length > 100) {
        throw new Error("Each saved case must contain only an idea, a name of 1–100 characters, and case data.");
      }
      validateCase(item.case);
      const key = JSON.stringify([item.idea, item.name]);
      if (names.has(key)) throw new Error("Duplicate idea-and-name pair. Case names must be unique within each idea.");
      names.add(key);
    }
    return data;
  }

  function writeSavedCases(data) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(data));
    } catch {
      throw new Error("Could not save cases. Browser storage may be full or unavailable.");
    }
    clearRetest();
  }

  function renderSavedCases(data, selected = savedCase.value) {
    const cases = data.cases.filter((item) => item.idea === currentIdea());
    savedCaseCount = cases.length;
    const placeholder = document.createElement("option");
    placeholder.value = "";
    placeholder.textContent = cases.length ? "Choose a saved case" : "No saved cases for this idea";
    savedCase.replaceChildren(placeholder, ...cases.map((item) => {
      const option = document.createElement("option");
      option.value = item.name;
      option.textContent = item.name;
      return option;
    }));
    savedCase.value = cases.some((item) => item.name === selected) ? selected : "";
    savedCase.disabled = !cases.length;
    loadCase.disabled = !savedCase.value;
    updateButton();
  }

  function refreshSavedCases() {
    saveCase.disabled = !currentIdea();
    exportCases.disabled = importing;
    importCases.disabled = importing;
    storageStatus.textContent = "";
    try {
      renderSavedCases(readSavedCases());
      storageError.textContent = "";
    } catch (invalid) {
      renderSavedCases({ cases: [] });
      storageError.textContent = invalid.message;
    }
  }

  savedCase.addEventListener("change", () => { loadCase.disabled = !savedCase.value; });

  saveCase.addEventListener("click", () => {
    storageStatus.textContent = "";
    storageError.textContent = "";
    try {
      const idea = currentIdea();
      const name = caseName.value.trim();
      if (!idea) throw new Error("Enter a trading idea before saving a case.");
      if (!name || name.length > 100) throw new Error("Enter a case name of 1 to 100 characters.");
      const validated = readCase();
      const data = readSavedCases();
      if (data.cases.some((item) => item.idea === idea && item.name === name)) {
        throw new Error("A case with this name already exists for this idea. Choose a different name.");
      }
      data.cases.push({ idea, name, case: validated });
      writeSavedCases(data);
      renderSavedCases(data, name);
      storageStatus.textContent = `Saved “${name}” for this idea in this browser.`;
    } catch (invalid) {
      storageError.textContent = invalid.message;
    }
  });

  loadCase.addEventListener("click", () => {
    invalidate();
    storageStatus.textContent = "";
    storageError.textContent = "";
    try {
      const data = readSavedCases();
      const item = data.cases.find((saved) => saved.idea === currentIdea() && saved.name === savedCase.value);
      if (!item) throw new Error("Choose a saved case for this idea.");
      const rows = item.case.bars.map((bar, i) => {
        const row = createBar(i + 1);
        row.querySelectorAll("input").forEach((input, j) => {
          input.value = String([bar.date, bar.Open, bar.Close][j]);
        });
        return row;
      });
      barList.replaceChildren(...rows);
      syncBars();
      decisionDay.value = String(item.case.decision_index);
      document.getElementById("challenge-position").value = item.case.position;
      document.getElementById("challenge-entry-price").value = item.case.entry_price === null ? "" : String(item.case.entry_price);
      document.getElementById("challenge-expected-action").value = item.case.expected_action;
      caseName.value = item.name;
      renderSavedCases(data, item.name);
      storageStatus.textContent = `Loaded “${item.name}” for this idea.`;
    } catch (invalid) {
      storageError.textContent = invalid.message;
    }
  });

  exportCases.addEventListener("click", () => {
    if (importing) return;
    storageStatus.textContent = "";
    storageError.textContent = "";
    try {
      const data = readSavedCases();
      const file = new Blob([JSON.stringify(data) + "\n"], { type: "application/json" });
      if (file.size > MAX_BACKUP_BYTES) throw new Error("Case backups support at most 5 MiB. No partial backup was created.");
      try {
        const url = URL.createObjectURL(file);
        const link = document.createElement("a");
        link.href = url;
        link.download = "replay-cases-v1.json";
        document.body.append(link);
        try {
          link.click();
        } finally {
          link.remove();
          setTimeout(() => URL.revokeObjectURL(url), 0);
        }
      } catch {
        throw new Error("Could not download the case backup. Please try again.");
      }
      storageStatus.textContent = "Case backup download started. It includes trading idea text.";
    } catch (invalid) {
      storageError.textContent = invalid.message;
    }
  });

  importCases.addEventListener("change", async () => {
    const file = importCases.files?.[0];
    if (!file || importing) return;
    importing = true;
    importCases.disabled = true;
    exportCases.disabled = true;
    storageStatus.textContent = "";
    storageError.textContent = "";
    try {
      if (file.size > MAX_BACKUP_BYTES) throw new Error("Case backups support at most 5 MiB.");
      let text;
      try {
        text = await file.text();
      } catch {
        throw new Error("Could not read the case backup. Please choose the file again.");
      }
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error("The case backup must contain valid JSON.");
      }
      const incoming = validateSavedCases(data);
      // Read after the asynchronous file load so intervening saves are retained.
      const existing = readSavedCases();
      const merged = validateSavedCases({ schema_version: 1, cases: [...existing.cases, ...incoming.cases] });
      writeSavedCases(merged);
      renderSavedCases(merged);
      storageStatus.textContent = `Imported ${incoming.cases.length} cases. Existing cases were kept.`;
    } catch (invalid) {
      storageError.textContent = invalid.message;
    } finally {
      importing = false;
      importCases.value = "";
      importCases.disabled = false;
      exportCases.disabled = false;
    }
  });

  function clearRetest() {
    retestRevision += 1;
    retestResults.textContent = "No saved cases retested yet.";
    retestMismatch.textContent = "";
    retestMismatch.hidden = true;
    retestError.textContent = "";
  }

  async function hashCode(text) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  function validateComparison(report, submittedCase, hash) {
    const allowed = submittedCase.position === "cash" ? ["buy", "hold"] : ["sell", "hold"];
    if (!report || report.expected_action !== submittedCase.expected_action
        || !allowed.includes(report.reported_action) || typeof report.match !== "boolean"
        || report.match !== (report.reported_action === report.expected_action)
        || report.decision_date !== submittedCase.bars[submittedCase.decision_index].date
        || report.code_sha256 !== hash) {
      throw new Error("Invalid challenge comparison.");
    }
  }

  retestButton.addEventListener("click", async () => {
    const submittedCode = readyCode();
    if (busy || !submittedCode) return;
    clearRetest();
    const idea = currentIdea();
    let cases;
    try {
      if (new TextEncoder().encode(submittedCode).length > 64 * 1024) {
        throw new Error("Rule code supports at most 64 KiB of UTF-8 text.");
      }
      cases = readSavedCases().cases.filter((item) => item.idea === idea);
      if (!cases.length) throw new Error("Save at least one case for this idea before retesting.");
    } catch (invalid) {
      retestError.textContent = invalid.message;
      return;
    }
    const submittedRevision = retestRevision;
    const current = () => retestRevision === submittedRevision && currentIdea() === idea && readyCode() === submittedCode;
    let checked = 0;
    let passed = 0;
    let mismatched = 0;
    let errors = 0;
    const progress = () => {
      retestResults.textContent = `${checked === cases.length ? "Retest complete" : "Retesting"}: `
        + `${checked} of ${cases.length} checked. ${passed} passed, ${mismatched} mismatched, `
        + `${errors} ${errors === 1 ? "error" : "errors"}.`;
    };
    busy = true;
    retesting = true;
    updateButton();
    progress();
    try {
      const hash = await hashCode(submittedCode);
      for (const item of cases) {
        if (!current()) return;
        try {
          const response = await fetch("/api/check-rule", {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ code: submittedCode, case: item.case }),
          });
          const report = await response.json();
          if (!current()) return;
          if (!response.ok) throw new Error("Saved case check failed.");
          validateComparison(report, item.case, hash);
          if (report.match) passed += 1;
          else {
            mismatched += 1;
            if (retestMismatch.hidden) {
              retestMismatch.textContent = `First mismatch: ${item.name}\nDecision date: ${report.decision_date} (bar ${item.case.decision_index + 1})\n`
                + `Expected action: ${report.expected_action}. Reported action: ${report.reported_action}.\n`
                + "Saved bars (later bars excluded from rule input):\n"
                + item.case.bars.map((bar, i) => `${i + 1}. ${bar.date} | Open ${bar.Open} | Close ${bar.Close}`).join("\n");
              retestMismatch.hidden = false;
            }
          }
        } catch {
          if (!current()) return;
          errors += 1;
        }
        checked += 1;
        progress();
      }
    } catch {
      if (current()) {
        clearRetest();
        retestError.textContent = "Could not start saved-case retesting. Please try again.";
      }
    } finally {
      busy = false;
      retesting = false;
      updateButton();
    }
  });

  button.addEventListener("click", async () => {
    const submittedCode = readyCode();
    if (busy || !submittedCode) return;
    result.textContent = "No challenge checked yet.";
    error.textContent = "";
    let submittedCase;
    try {
      if (new TextEncoder().encode(submittedCode).length > 64 * 1024) {
        throw new Error("Rule code supports at most 64 KiB of UTF-8 text.");
      }
      submittedCase = readCase();
    } catch (invalid) {
      error.textContent = invalid.message;
      return;
    }

    const submittedRevision = revision;
    const current = () => revision === submittedRevision && readyCode() === submittedCode;
    busy = true;
    updateButton();
    result.textContent = "Checking this case...";
    try {
      const response = await fetch("/api/check-rule", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: submittedCode, case: submittedCase }),
      });
      const report = await response.json();
      if (!current()) return;
      if (!response.ok) {
        result.textContent = "No challenge checked yet.";
        error.textContent = typeof report?.error === "string"
          ? report.error : "Could not check the generated rule. Please try again.";
        return;
      }
      const hash = await hashCode(submittedCode);
      if (!current()) return;
      validateComparison(report, submittedCase, hash);
      result.textContent = `${report.match ? "Match" : "Mismatch"} for this case only. `
        + `Expected action: ${report.expected_action}. Reported action: ${report.reported_action}. `
        + `Decision date: ${report.decision_date}. Code SHA-256: ${hash.slice(0, 12)}.`;
    } catch {
      if (!current()) return;
      result.textContent = "No challenge checked yet.";
      error.textContent = "Could not check the rule or read its comparison. Check that Replay and Docker are running, then try again.";
    } finally {
      busy = false;
      updateButton();
    }
  });
})();
