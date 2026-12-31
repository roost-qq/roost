// SPDX-License-Identifier: MPL-2.0
/**
 * Roost WebUI chat view (ES module, no third-party libraries, no external
 * requests). All untrusted text is rendered with textContent only — unsafe
 * HTML sinks are never used for message or model content (OWASP XSS prevention).
 */

const SSE_URL = "/api/v1/events";
const SEND_URL = "/api/v1/chat/messages";
const RESET_URL = "/api/v1/chat/reset";
const STATUS_URL = "/api/v1/status";

const MAX_TEXT_LENGTH = 4000;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showError(message) {
  const target = document.getElementById("chat-error");
  if (!target) return;
  target.textContent = message;
  target.hidden = false;
}

function clearError() {
  const target = document.getElementById("chat-error");
  if (!target) return;
  target.textContent = "";
  target.hidden = true;
}

function failedText(status) {
  return `请求失败（HTTP ${status}）`;
}

function checkPayload(response, payload) {
  if (payload === null) throw new Error(failedText(response.status));
  if (!response.ok) throw new Error(failedText(response.status));
  if (payload.ok !== true) {
    const message = payload.error ? payload.error.message : failedText(response.status);
    throw new Error(message);
  }
  return payload;
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const payload = await response.json().catch(() => null);
  return checkPayload(response, payload);
}

function postJson(url, body) {
  return fetchJson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function appendMessage(role, text) {
  const list = document.getElementById("messages");
  if (!list) return;
  const item = element("li", `message message-${role}`);
  item.appendChild(element("span", "message-role", role === "user" ? "我" : "Roost"));
  item.appendChild(element("p", "message-text", text));
  list.appendChild(item);
  list.scrollTop = list.scrollHeight;
}

function setConnection(state) {
  const target = document.getElementById("connection");
  if (!target) return;
  target.textContent = state;
  target.dataset.state = state;
}

function renderStatus(payload) {
  const list = document.getElementById("status-list");
  if (!list) return;
  list.replaceChildren();
  const rows = [
    ["模式", payload.serverMode === "sandbox" ? "沙箱（隔离，不触网）" : payload.mode],
    ["状态", payload.state],
    ["模型", payload.model],
    ["数据目录", payload.dataDir],
    ["适配器", (payload.adapters || []).join(", ")],
    ["模块", (payload.modules || []).join(", ")],
    ["Owners", String(payload.owners)],
  ];
  for (const [name, value] of rows) {
    list.appendChild(element("dt", undefined, name));
    list.appendChild(element("dd", undefined, String(value)));
  }
}

function requireChatElements() {
  const form = document.getElementById("chat-form");
  const input = document.getElementById("chat-input");
  const sendButton = document.getElementById("send-button");
  const resetButton = document.getElementById("reset-button");
  if (!form) return null;
  if (!input) return null;
  if (!sendButton) return null;
  if (!resetButton) return null;
  return { form, input, sendButton, resetButton };
}

function createChatView(options) {
  const chat = requireChatElements();
  if (chat === null) return;
  const { form, input, sendButton, resetButton } = chat;

  let pending = false;
  const setBusy = (busy) => {
    pending = busy;
    sendButton.disabled = busy;
    resetButton.disabled = busy;
  };

  const send = async () => {
    const text = input.value.trim();
    if (pending) return;
    if (text.length === 0) return;
    if (text.length > MAX_TEXT_LENGTH) return;
    clearError();
    setBusy(true);
    appendMessage("user", text);
    input.value = "";
    try {
      await postJson(SEND_URL, { text });
    } catch (error) {
      showError(error instanceof Error ? error.message : "发送失败");
    } finally {
      setBusy(false);
      input.focus();
    }
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void send();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void send();
    }
  });
  resetButton.addEventListener("click", () => {
    if (pending) return;
    clearError();
    postJson(RESET_URL, {})
      .then(() => appendMessage("system", "会话已重置。"))
      .catch((error) => showError(error instanceof Error ? error.message : "重置失败"));
  });

  const source = new EventSource(SSE_URL);
  source.addEventListener("ready", () => setConnection("已连接"));
  source.addEventListener("status", (event) => {
    setConnection("已连接");
    try {
      renderStatus(JSON.parse(event.data));
    } catch {
      /* ignore malformed status payloads */
    }
  });
  source.addEventListener("message", (event) => {
    try {
      const payload = JSON.parse(event.data);
      if (payload.direction === "out" && typeof payload.text === "string") {
        appendMessage("bot", payload.text);
      }
      if (options && typeof options.onMessage === "function") options.onMessage(payload);
    } catch {
      /* ignore malformed message payloads */
    }
  });
  source.addEventListener("error", () => setConnection("重连中…"));

  fetchJson(STATUS_URL)
    .then((payload) => renderStatus(payload))
    .catch((error) => showError(error instanceof Error ? error.message : "状态获取失败"));
}

export { createChatView, element, fetchJson, postJson, appendMessage, setConnection, showError, clearError, renderStatus };

function isPlainChatPage() {
  if (!document.getElementById("chat-page")) return false;
  return document.getElementById("event-log") === null;
}

if (isPlainChatPage()) createChatView();
