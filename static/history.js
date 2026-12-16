(() => {
  const button = document.getElementById("run-rule-history");
  const code = document.getElementById("code-output");
  const inputs = ["ticker", "start-date", "end-date"].map((id) => document.getElementById(id));
  const status = document.getElementById("history-status");
  const error = document.getElementById("history-error");
  const summary = document.getElementById("history-summary");
  const codeHash = document.getElementById("history-code-hash");
  const chart = {
    name: "equity", label: "Equity (USD)",
    svg: document.getElementById("history-equity-chart"),
    empty: document.getElementById("history-equity-empty"),
    values: document.getElementById("history-equity-values"),
    dates: document.getElementById("history-equity-dates"),
  };
  const startingCash = 100000;
  let revision = 0;
  let busy = false;

  function readyCode() {
    return code.dataset.ready === "true" && code.textContent.trim() ? code.textContent : null;
  }

  function updateButton() {
    button.disabled = busy || !readyCode();
    button.textContent = busy ? "Running generated rule..." : "Run generated rule";
    if (busy) button.setAttribute("aria-busy", "true");
    else button.removeAttribute("aria-busy");
  }

  function clear() {
    status.textContent = "No generated rule run yet";
    error.textContent = "";
    summary.textContent = "";
    codeHash.textContent = "";
    chart.svg.replaceChildren();
    chart.svg.setAttribute("hidden", "");
    chart.svg.setAttribute("aria-label", "Generated rule equity: no data yet");
    chart.empty.hidden = false;
    chart.values.textContent = chart.label;
    chart.dates.textContent = "Trading dates";
  }

  function invalidate() {
    revision += 1;
    clear();
    updateButton();
  }

  document.addEventListener("replay:code-changed", invalidate);
  for (const input of inputs) {
    input.addEventListener("input", invalidate);
    input.addEventListener("change", invalidate);
  }
  updateButton();

  button.addEventListener("click", async () => {
    const submittedCode = readyCode();
    if (busy || !submittedCode) return;
    clear();
    const [ticker, startDate, endDate] = inputs.map((input) => input.value.trim());
    if (!ticker || !startDate || !endDate || startDate >= endDate) {
      error.textContent = "Enter a ticker and both dates, with start before end.";
      return;
    }
    if (new TextEncoder().encode(submittedCode).length > 64 * 1024) {
      error.textContent = "Rule code supports at most 64 KiB of UTF-8 text.";
      return;
    }
    const submittedRevision = revision;
    const current = () => revision === submittedRevision && readyCode() === submittedCode;
    busy = true;
    updateButton();
    status.textContent = "Running generated rule...";
    try {
      const response = await fetch("/api/run-rule-history", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: submittedCode, ticker, start_date: startDate, end_date: endDate,
          starting_cash: startingCash,
        }),
      });
      const report = await response.json();
      if (!current()) return;
      if (!response.ok) {
        status.textContent = "Generated rule run failed";
        error.textContent = typeof report?.error === "string"
          ? report.error : "Could not run generated rule history. Please try again.";
        return;
      }
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(submittedCode));
      const hash = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      if (!current()) return;
      if (report?.code_sha256 !== hash || report.ticker !== ticker.toUpperCase()
          || report.start_date !== startDate || report.end_date !== endDate
          || !Array.isArray(report.daily) || report.daily.length > 365
          || !Array.isArray(report.trades) || report.trades.length >= report.daily.length) {
        throw new Error("Invalid history report.");
      }
      const points = orderedCurve(report.daily.map((day) => ({ date: day.date, value: day.equity })));
      if (points.some((point, index) => point.value < 0 || point.date < startDate
          || point.date >= endDate || point.date !== report.daily[index].date)) {
        throw new Error("Invalid historical equity.");
      }
      const equity = points[points.length - 1].value;
      const totalReturn = (equity / startingCash - 1) * 100;
      if (!Number.isFinite(totalReturn)) throw new Error("Invalid history return.");
      plotCurve(chart, points, `Generated rule ${ticker.toUpperCase()}, code SHA-256 ${hash}`);
      summary.textContent = `Final equity: ${usd.format(equity)}. Return: ${totalReturn.toFixed(2)}%. `
        + `Fills: ${report.trades.length}. Daily bars: ${points.length}. Open positions are valued at the final close.`;
      codeHash.textContent = `Code SHA-256: ${hash}`;
      status.textContent = `Generated rule complete: ${ticker.toUpperCase()}`;
    } catch {
      if (!current()) return;
      clear();
      status.textContent = "Generated rule run failed";
      error.textContent = "Could not run generated rule history or read its report. Check that Replay and Docker are running, then try again.";
    } finally {
      busy = false;
      updateButton();
    }
  });
})();
