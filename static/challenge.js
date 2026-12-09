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
  const MAX_BARS = 365;
  let revision = 0;
  let busy = false;

  function readyCode() {
    return code.dataset.ready === "true" && code.textContent.trim() ? code.textContent : null;
  }

  function updateButton() {
    button.disabled = busy || !readyCode();
    button.textContent = busy ? "Checking..." : "Check generated rule";
    availability.textContent = busy ? "Wait for the current check to finish."
      : readyCode() ? "Ready to check one synthetic case."
      : "Generate a strategy before checking this synthetic case.";
    if (busy) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
  }

  function invalidate() {
    revision += 1;
    result.textContent = "No challenge checked yet.";
    error.textContent = "";
    updateButton();
  }

  form.addEventListener("input", invalidate);
  form.addEventListener("change", invalidate);
  document.addEventListener("replay:code-changed", invalidate);
  syncBars();
  updateButton();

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

  addBar.addEventListener("click", () => {
    if (barList.children.length >= MAX_BARS) return;
    const number = barList.children.length + 1;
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
    if (rows.length < 1 || rows.length > MAX_BARS) throw new Error(`Use 1 to ${MAX_BARS} synthetic bars.`);
    const bars = rows.map((row, index) => {
      const i = index + 1;
      const [dateInput, openInput, closeInput] = row.querySelectorAll("input");
      const day = dateInput.value;
      const time = Date.parse(`${day}T00:00:00Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith("0000")
          || !Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== day) {
        throw new Error(`Bar ${i} needs a valid date (YYYY-MM-DD).`);
      }
      const Open = openInput.valueAsNumber;
      const Close = closeInput.valueAsNumber;
      if (![Open, Close].every((price) => Number.isFinite(price) && price > 0)) {
        throw new Error(`Bar ${i} Open and Close must be positive finite prices.`);
      }
      return { date: day, Open, Close };
    });
    if (bars.some((bar, i) => i > 0 && bar.date <= bars[i - 1].date)) {
      throw new Error("Bar dates must be unique and ordered from oldest to newest.");
    }
    const decision = decisionDay.value;
    if (!/^(0|[1-9]\d*)$/.test(decision) || Number(decision) >= bars.length) {
      throw new Error("Choose a decision day from the displayed bars.");
    }
    const position = document.getElementById("challenge-position").value;
    if (!["cash", "long"].includes(position)) throw new Error("Choose cash or long as the starting position.");
    const entry = document.getElementById("challenge-entry-price");
    const entryPrice = position === "long" ? entry.valueAsNumber : null;
    if ((position === "cash" && entry.value.trim())
        || (position === "long" && (!Number.isFinite(entryPrice) || entryPrice <= 0))) {
      throw new Error("Leave entry price blank in cash; enter a positive finite price when long.");
    }
    const expected = document.getElementById("challenge-expected-action").value;
    if (!(position === "cash" ? ["buy", "hold"] : ["sell", "hold"]).includes(expected)) {
      throw new Error("Expected action must be buy or hold in cash, or sell or hold when long.");
    }
    return { bars, decision_index: Number(decision), position, entry_price: entryPrice, expected_action: expected };
  }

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
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(submittedCode));
      if (!current()) return;
      const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      const allowed = submittedCase.position === "cash" ? ["buy", "hold"] : ["sell", "hold"];
      if (!report || report.expected_action !== submittedCase.expected_action
          || !allowed.includes(report.reported_action) || typeof report.match !== "boolean"
          || report.match !== (report.reported_action === report.expected_action)
          || report.decision_date !== submittedCase.bars[submittedCase.decision_index].date
          || report.code_sha256 !== hash) {
        throw new Error("Invalid challenge comparison.");
      }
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
