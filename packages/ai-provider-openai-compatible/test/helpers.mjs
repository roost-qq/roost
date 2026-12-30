// SPDX-License-Identifier: MPL-2.0
export const API_KEY = "sk-test-not-real";

export function baseConfig(overrides = {}) {
  return {
    baseUrl: "https://llm.example.test/v1",
    apiKey: API_KEY,
    model: "gpt-test",
    sleepImpl: async () => {},
    ...overrides,
  };
}

export function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

export function textResponse(body, status = 200, headers = {}) {
  return new Response(body, { status, headers });
}

export function sseResponse(chunks, options = {}) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, {
    status: options.status ?? 200,
    headers: { "content-type": "text/event-stream", ...(options.headers ?? {}) },
  });
}

export function controllableStream() {
  const encoder = new TextEncoder();
  let controllerRef;
  const state = { canceled: false };
  const stream = new ReadableStream({
    start(controller) {
      controllerRef = controller;
    },
    cancel() {
      state.canceled = true;
    },
  });
  return {
    stream,
    state,
    enqueue(text) {
      controllerRef.enqueue(encoder.encode(text));
    },
    close() {
      controllerRef.close();
    },
    error(error) {
      controllerRef.error(error);
    },
  };
}

export function sseData(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}
