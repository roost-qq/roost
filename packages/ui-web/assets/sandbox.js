// SPDX-License-Identifier: MPL-2.0
/**
 * Roost sandbox WebUI view: chat on the left, events log and scenario runner
 * on the right. Same security posture as app.js — textContent only, no
 * external requests, no inline scripts (CSP-compatible).
 */
import {
  createChatView,
  element,
  fetchJson,
  showError,
} from "./app.js";

function renderEventLog(list, events) {
  list.replaceChildren();
  for (const event of events.slice(-100)) {
    const item = element("li", `event event-${event.kind}`);
    const label = event.kind === "inbound" ? "入站" : "出站";
    item.appendChild(element("span", "event-kind", `${event.seq} ${label} #${event.id}`));
    item.appendChild(element("span", "event-text", String(event.text)));
    list.appendChild(item);
  }
  list.scrollTop = list.scrollHeight;
}

async function refreshEvents() {
  const payload = await fetchJson("/api/v1/sandbox/events").catch(() => null);
  const list = document.getElementById("event-log");
  if (payload === null) return;
  if (list === null) return;
  if (!Array.isArray(payload.events)) return;
  renderEventLog(list, payload.events);
}

function fillScenarioSelect(select, scenarios) {
  select.replaceChildren();
  if (scenarios.length === 0) {
    const empty = element("option");
    empty.textContent = "（未发现场景）";
    empty.disabled = true;
    empty.selected = true;
    select.appendChild(empty);
    return;
  }
  for (const scenario of scenarios) {
    const option = element("option");
    option.value = scenario.path;
    option.textContent = scenario.title ? `${scenario.id} · ${scenario.title}` : scenario.id;
    select.appendChild(option);
  }
}

async function loadScenarios() {
  const payload = await fetchJson("/api/v1/sandbox/scenarios").catch(() => null);
  const select = document.getElementById("scenario-select");
  if (payload === null) {
    showError("场景列表获取失败");
    return;
  }
  if (select === null) return;
  if (!Array.isArray(payload.scenarios)) return;
  fillScenarioSelect(select, payload.scenarios);
}

function scenarioLines(result) {
  const lines = [`${result.ok ? "PASS" : "FAIL"} ${result.id}${result.title ? ` · ${result.title}` : ""}`];
  const diff = Array.isArray(result.diff) ? result.diff : [];
  if (diff.length === 0) {
    lines.push("无差异。");
    return lines;
  }
  for (const entry of diff) {
    lines.push(`${entry.path}: ${entry.kind}`);
    lines.push(`  expected: ${JSON.stringify(entry.expected)}`);
    lines.push(`  actual:   ${JSON.stringify(entry.actual)}`);
  }
  return lines;
}

async function requestScenarioRun(path) {
  const response = await fetch("/api/v1/sandbox/scenarios/run", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  return response.json().catch(() => null);
}

function scenarioTargets() {
  const select = document.getElementById("scenario-select");
  if (select === null) return null;
  const button = document.getElementById("scenario-run");
  if (button === null) return null;
  const output = document.getElementById("scenario-result");
  if (output === null) return null;
  return { select, button, output };
}

function isSelectable(option) {
  if (option === undefined) return false;
  return !option.disabled;
}

async function deliverScenarioResult(target, path) {
  const payload = await requestScenarioRun(path);
  if (payload === null) {
    target.output.textContent = "场景运行失败";
    return;
  }
  if (payload.ok !== true) {
    target.output.textContent = payload.error ? payload.error.message : "场景运行失败";
    return;
  }
  target.output.textContent = scenarioLines(payload.result || {}).join("\n");
}

async function runSelectedScenario() {
  const target = scenarioTargets();
  if (target === null) return;
  const path = target.select.value;
  if (path.length === 0) return;
  if (!isSelectable(target.select.selectedOptions[0])) return;
  target.button.disabled = true;
  target.output.textContent = "运行中…";
  try {
    await deliverScenarioResult(target, path);
  } catch (error) {
    target.output.textContent = error instanceof Error ? error.message : "场景运行失败";
  } finally {
    target.button.disabled = false;
  }
}

function initSandboxPage() {
  createChatView({
    onMessage: () => {
      window.setTimeout(refreshEvents, 50);
    },
  });
  refreshEvents();
  loadScenarios();
  const runButton = document.getElementById("scenario-run");
  if (runButton) runButton.addEventListener("click", runSelectedScenario);
  window.setInterval(refreshEvents, 3000);
}

initSandboxPage();
