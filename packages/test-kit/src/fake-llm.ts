// SPDX-License-Identifier: MPL-2.0
/**
 * Minimal scripted LLM double: no HTTP server, deterministic responses.
 */
export interface FakeLlmRequest {
  prompt?: string;
  messages?: unknown[];
  [key: string]: unknown;
}

export interface FakeLlmResponse {
  content: string;
  finishReason: "stop";
}

export type FakeLlmScript = string[] | ((request: FakeLlmRequest) => string);

export interface FakeLlm {
  (request?: FakeLlmRequest): Promise<FakeLlmResponse>;
  complete(request?: FakeLlmRequest): Promise<FakeLlmResponse>;
  readonly calls: FakeLlmRequest[];
}

interface ScriptState {
  handler: ((request: FakeLlmRequest) => string) | undefined;
  queue: string[] | undefined;
}

function nextScripted(queue: string[] | undefined): string {
  const next = queue?.shift();
  if (next === undefined) throw new Error("fake-llm: scripted responses exhausted");
  return next;
}

function resolveContent(state: ScriptState, request: FakeLlmRequest): string {
  if (state.handler) return state.handler(request);
  return nextScripted(state.queue);
}

function assertContent(content: string): string {
  if (typeof content !== "string") throw new Error("fake-llm: scripted response must be a string");
  return content;
}

export function createFakeLlm(script: FakeLlmScript): FakeLlm {
  const calls: FakeLlmRequest[] = [];
  const state: ScriptState = {
    handler: typeof script === "function" ? script : undefined,
    queue: Array.isArray(script) ? [...script] : undefined,
  };

  const complete = async (request: FakeLlmRequest = {}): Promise<FakeLlmResponse> => {
    calls.push(request);
    const content = assertContent(resolveContent(state, request));
    return { content, finishReason: "stop" };
  };

  const llm = ((request?: FakeLlmRequest) => complete(request)) as FakeLlm;
  Object.defineProperties(llm, {
    complete: { value: complete },
    calls: { get: () => calls },
  });
  return llm;
}
