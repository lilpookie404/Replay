
const idea = document.getElementById("idea");
const button = document.getElementById("generate-strategy");
const error = document.getElementById("generation-error");
const explanation = document.getElementById("explanation-output");
const code = document.getElementById("code-output");
const briefStatus = document.getElementById("brief-status");
const briefIdea = document.getElementById("brief-idea");
const briefSummary = document.getElementById("brief-summary");

function addInlineText(parent, text) {
  const markers = /(\*\*([^*]+)\*\*|`([^`]+)`)/g;
  let start = 0;
  for (const match of text.matchAll(markers)) {
    if (match.index > start) parent.append(document.createTextNode(text.slice(start, match.index)));
    const term = document.createElement(match[2] ? "strong" : "code");
    term.textContent = match[2] || match[3];
    parent.append(term);
    start = match.index + match[0].length;
  }
  if (start < text.length) parent.append(document.createTextNode(text.slice(start)));
}

function renderExplanation(text) {
  explanation.replaceChildren();
  let paragraph = [];
  let list = null;
  function flushParagraph() {
    if (!paragraph.length) return;
    const block = document.createElement("p");
    addInlineText(block, paragraph.join(" "));
    explanation.append(block);
    paragraph = [];
  }

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      flushParagraph();
      list = null;
      continue;
    }
    const heading = line.match(/^#{1,3}\s+(.+)$/);
    if (heading) {
      flushParagraph();
      list = null;
      const block = document.createElement("h4");
      addInlineText(block, heading[1]);
      explanation.append(block);
      continue;
    }
    const item = line.match(/^([-*]|\d+[.)])\s+(.+)$/);
    if (item) {
      flushParagraph();
      const type = /^\d/.test(item[1]) ? "ol" : "ul";
      if (!list || list.tagName.toLowerCase() !== type) {
        list = document.createElement(type);
        explanation.append(list);
      }
      const block = document.createElement("li");
      addInlineText(block, item[2]);
      list.append(block);
      continue;
    }
    list = null;
    paragraph.push(line);
  }
  flushParagraph();
}

button.addEventListener("click", async () => {
  if (button.disabled) return;
  error.textContent = "";
  if (!idea.value.trim()) {
    error.textContent = "Please enter a trading idea.";
    return;
  }
  const submittedIdea = idea.value;

  explanation.textContent = "";
  code.textContent = "";
  briefStatus.textContent = "Awaiting generation";
  briefIdea.textContent = "Your submitted idea will appear here.";
  briefSummary.textContent = "Generate a strategy to see a quick overview.";
  document.getElementById("explanation-placeholder").hidden = false;
  document.getElementById("code-note").textContent = "Awaiting your first idea.";
  button.disabled = true;
  button.textContent = "Generating...";
  button.setAttribute("aria-busy", "true");

  try {
    const response = await fetch("/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idea: submittedIdea }),
    });
    const data = await response.json();
    if (!response.ok) {
      error.textContent = typeof data.error === "string"
        ? data.error
        : "Could not generate a strategy. Please try again.";
      return;
    }
    if (typeof data.brief !== "string" || !data.brief.trim()
        || typeof data.explanation !== "string" || !data.explanation.trim()
        || typeof data.code !== "string" || !data.code.trim()) {
      throw new Error("Invalid strategy response.");
    }

    renderExplanation(data.explanation);
    code.textContent = data.code;
    briefStatus.textContent = "Generated";
    briefIdea.textContent = submittedIdea.trim();
    briefSummary.textContent = data.brief;
    document.getElementById("explanation-placeholder").hidden = true;
    document.getElementById("code-note").textContent = "Generated code is for inspection only.";
  } catch {
    error.textContent = "Could not generate a strategy. Check that Replay is running and try again.";
  } finally {
    button.disabled = false;
    button.textContent = "Generate strategy";
    button.removeAttribute("aria-busy");
  }
});

const exampleChoice = document.getElementById("example-strategy");
const exampleButton = document.getElementById("run-example-backtest");
const exampleError = document.getElementById("example-error");
const exampleErrorDialog = document.getElementById("example-error-dialog");
const resultsStatus = document.getElementById("results-status");
const totalReturn = document.getElementById("metric-total-return");
const finalEquity = document.getElementById("metric-final-equity");
const winRate = document.getElementById("metric-win-rate");
const trades = document.getElementById("metric-trades");
const maxDrawdown = document.getElementById("metric-max-drawdown");
const usd = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const exampleCharts = ["equity", "drawdown"].map((name) => ({
  name,
  svg: document.getElementById(`${name}-chart`),
  empty: document.getElementById(`${name}-chart-empty`),
  values: document.getElementById(`${name}-chart-values`),
  dates: document.getElementById(`${name}-chart-dates`),
  label: name === "equity" ? "Equity (USD)" : "Drawdown (%)",
}));
let exampleRunning = false;

function orderedCurve(points) {
  if (!Array.isArray(points) || !points.length) throw new Error("Missing chart points.");
  const ordered = points.map((point) => {
    if (typeof point?.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(point.date)
        || point.date.startsWith("0000") || !Number.isFinite(point.value)) {
      throw new Error("Invalid chart point.");
    }
    const time = Date.parse(`${point.date}T00:00:00Z`);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== point.date) {
      throw new Error("Invalid chart date.");
    }
    return { date: point.date, value: point.value, time };
  }).sort((a, b) => a.time - b.time);
  if (ordered.some((point, i) => i > 0 && point.time === ordered[i - 1].time)) {
    throw new Error("Duplicate chart date.");
  }
  return ordered;
}

function svgElement(tag, attributes) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, String(value));
  return node;
}

function plotCurve(chart, points) {
  const values = points.map((point) => point.value);
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  let low = minimum;
  let high = chart.name === "drawdown" ? 0 : maximum;
  if (low === high) {
    const padding = chart.name === "drawdown" ? 0.01 : Math.max(Math.abs(low) * 0.01, 1);
    low -= padding;
    if (chart.name === "equity") high += padding;
  }
  if (!Number.isFinite(high - low) || high <= low) throw new Error("Invalid chart range.");
  const first = points[0];
  const last = points[points.length - 1];
  const coordinates = points.map((point) => [
    12 + (last.time === first.time ? 0.5 : (point.time - first.time) / (last.time - first.time)) * 616,
    12 + (high - point.value) / (high - low) * 216,
  ]);
  if (!coordinates.flat().every(Number.isFinite)) throw new Error("Invalid chart coordinates.");
  const curve = svgElement("polyline", {
    class: "chart-line", points: coordinates.map(([x, y]) => `${x.toFixed(2)},${y.toFixed(2)}`).join(" "),
  });
  chart.svg.replaceChildren(svgElement("path", { class: "chart-axis", d: "M12 12V228H628" }), curve);
  if (points.length === 1) {
    chart.svg.append(svgElement("circle", { class: "chart-dot", cx: coordinates[0][0], cy: coordinates[0][1], r: 3 }));
  }
  const format = chart.name === "equity" ? (value) => usd.format(value) : (value) => `${(value * 100).toFixed(2)}%`;
  chart.values.textContent = `${chart.label}: ${format(low)} to ${format(high)}`;
  chart.dates.textContent = `${first.date} to ${last.date}`;
  chart.svg.setAttribute("aria-label", `Reviewed example ${chart.name}, ${chart.dates.textContent}. ${chart.values.textContent}`);
  chart.svg.removeAttribute("hidden");
  chart.empty.hidden = true;
}

function updateExampleButton() {
  exampleButton.disabled = !exampleChoice.checked || exampleRunning;
}

function clearExampleResults() {
  for (const field of [totalReturn, finalEquity, winRate, trades]) field.textContent = "—";
  maxDrawdown.textContent = "Unavailable";
  for (const chart of exampleCharts) {
    chart.svg.replaceChildren();
    chart.svg.setAttribute("hidden", "");
    chart.svg.setAttribute("aria-label", `Reviewed example ${chart.name}: no data yet`);
    chart.empty.hidden = false;
    chart.values.textContent = chart.label;
    chart.dates.textContent = "Trading dates";
  }
}

function showExampleError(message) {
  exampleError.textContent = message;
  if (!exampleErrorDialog.open) exampleErrorDialog.showModal();
}

exampleChoice.addEventListener("change", updateExampleButton);
updateExampleButton();

exampleButton.addEventListener("click", async () => {
  if (exampleRunning) return;
  clearExampleResults();
  resultsStatus.textContent = "No example run yet";
  exampleError.textContent = "";
  if (!exampleChoice.checked) {
    showExampleError("Choose the reviewed example before running it.");
    updateExampleButton();
    return;
  }
  const ticker = document.getElementById("ticker").value.trim();
  const startDate = document.getElementById("start-date").value.trim();
  const endDate = document.getElementById("end-date").value.trim();
  if (!ticker || !startDate || !endDate) {
    showExampleError("Enter a ticker and both dates.");
    return;
  }

  resultsStatus.textContent = "Running reviewed example...";
  exampleRunning = true;
  updateExampleButton();
  exampleButton.textContent = "Running example...";
  exampleButton.setAttribute("aria-busy", "true");

  try {
    const response = await fetch("/api/backtest-example", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        example_strategy: "reviewed_sma_5_20", ticker,
        start_date: startDate, end_date: endDate,
      }),
    });
    const report = await response.json();
    if (!response.ok) {
      showExampleError(typeof report?.error === "string"
        ? report.error
        : "Could not run the reviewed example. Please try again.");
      resultsStatus.textContent = "Example run failed";
      return;
    }

    const summary = report?.summary;
    const equity = summary?.initial_cash + summary?.total_pnl;
    if (!summary || ![
      summary.initial_cash, summary.total_pnl, summary.portfolio_return,
      summary.portfolio_return * 100, equity,
    ].every(Number.isFinite) || summary.initial_cash <= 0
        || (summary.win_rate !== null && (!Number.isFinite(summary.win_rate)
          || summary.win_rate < 0 || summary.win_rate > 1))
        || !Number.isInteger(report.trade_count) || report.trade_count < 0) {
      throw new Error("Invalid example summary.");
    }

    const equityPoints = orderedCurve(report.equity_curve);
    const drawdownPoints = orderedCurve(report.drawdown_curve);
    if (equityPoints.length !== drawdownPoints.length || equityPoints[0].value <= 0
        || !Number.isFinite(report.max_drawdown) || report.max_drawdown < 0) {
      throw new Error("Invalid chart data.");
    }
    let peak = equityPoints[0].value;
    let greatestLoss = 0;
    equityPoints.forEach((point, i) => {
      peak = Math.max(peak, point.value);
      const drawdown = drawdownPoints[i];
      const expected = point.value / peak - 1;
      if (drawdown.date !== point.date || drawdown.value > 0 || !Number.isFinite(expected)
          || Math.abs(drawdown.value - expected) > 1e-9) throw new Error("Inconsistent drawdown data.");
      greatestLoss = Math.max(greatestLoss, -drawdown.value);
    });
    if (Math.abs(greatestLoss - report.max_drawdown) > 1e-9) throw new Error("Inconsistent maximum drawdown.");

    plotCurve(exampleCharts[0], equityPoints);
    plotCurve(exampleCharts[1], drawdownPoints);
    totalReturn.textContent = `${(summary.portfolio_return * 100).toFixed(2)}%`;
    finalEquity.textContent = usd.format(equity);
    winRate.textContent = summary.win_rate === null ? "—" : `${(summary.win_rate * 100).toFixed(2)}%`;
    trades.textContent = String(report.trade_count);
    maxDrawdown.textContent = `${(report.max_drawdown * 100).toFixed(2)}%`;
    resultsStatus.textContent = `Example complete: ${ticker.toUpperCase()}`;
  } catch {
    clearExampleResults();
    showExampleError("Could not run the reviewed example or read its summary. Please try again.");
    resultsStatus.textContent = "Example run failed";
  } finally {
    exampleRunning = false;
    exampleButton.textContent = "Run example backtest";
    exampleButton.removeAttribute("aria-busy");
    updateExampleButton();
  }
});
