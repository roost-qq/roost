// SPDX-License-Identifier: MPL-2.0
/**
 * Minimal QQ Open Platform REST client: gateway URL and text/markdown message
 * endpoints. Error details are truncated and redacted (access token, bearer
 * headers, long base64 blobs) and request bodies are never echoed, so tokens
 * cannot leak into logs. No rich-media upload endpoints exist here: the 043
 * face outbound path is a single `msg_type:2` markdown message with public
 * image URLs, and there is no `/files` upload, no media cache and no
 * degradation.
 */
import { sanitizeSummary, truncateWellFormed } from "@roost/qq-face";

export interface QQOpenApiOptions {
  token: () => Promise<string> | string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

/** Send-message payload: text (`msg_type:0` + `content`) or markdown
 * (`msg_type:2` + `markdown.content`, outer `content` must stay empty). */
export interface QQMessagePayload {
  msg_type: number;
  content?: string;
  markdown?: { content: string };
  msg_id?: string;
  msg_seq?: number;
}

export interface QQMessageReceipt {
  id?: string;
  [key: string]: unknown;
}

const DEFAULT_BASE_URL = "https://api.sgroup.qq.com";
const SUMMARY_LIMIT = 300;

function parseBody(input: { text: string }): unknown {
  if (input.text.length === 0) return {};
  try {
    return JSON.parse(input.text);
  } catch {
    return { raw: truncateWellFormed(input.text, SUMMARY_LIMIT) };
  }
}

function pickRaw(input: { text: string; parsed: unknown }): string {
  if (typeof input.text !== "string") return JSON.stringify(input.parsed);
  if (input.text.length === 0) return JSON.stringify(input.parsed);
  return input.text;
}

function errorDetail(input: { text: string; parsed: unknown; token: string }): string {
  const raw = pickRaw({ text: input.text, parsed: input.parsed });
  return sanitizeSummary({ text: raw, secrets: [input.token], limit: SUMMARY_LIMIT });
}

function buildHeaders(input: { token: string }): Record<string, string> {
  return {
    Authorization: `QQBot ${input.token}`,
    "Content-Type": "application/json",
  };
}

function buildInit(input: { token: string; method: string; body: unknown }): RequestInit {
  return {
    method: input.method,
    headers: buildHeaders({ token: input.token }),
    body: input.body === undefined ? undefined : JSON.stringify(input.body),
  };
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function sendRequest(input: {
  fetchImpl: typeof fetch;
  url: string;
  init: RequestInit;
  token: string;
  method: string;
  path: string;
}): Promise<Response> {
  try {
    return await input.fetchImpl(input.url, input.init);
  } catch (error) {
    const detail = sanitizeSummary({ text: errorMessageOf(error), secrets: [input.token], limit: SUMMARY_LIMIT });
    throw new Error(`QQ API ${input.method} ${input.path} failed: ${detail}`);
  }
}

export class QQOpenApi {
  private readonly options: QQOpenApiOptions;
  constructor(options: QQOpenApiOptions) {
    this.options = options;
  }

  private baseUrl(): string {
    return (this.options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  }

  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const token = await this.options.token();
    const response = await sendRequest({
      fetchImpl,
      url: `${this.baseUrl()}${path}`,
      init: buildInit({ token, method, body }),
      token,
      method,
      path,
    });
    if (response.status === 204) return {} as T;
    const text = await response.text();
    const parsed = parseBody({ text });
    if (response.ok) return parsed as T;
    const detail = errorDetail({ text, parsed, token });
    throw new Error(`QQ API ${method} ${path} failed: HTTP ${response.status} ${detail}`);
  }

  async getGatewayUrl(): Promise<string> {
    const result = await this.request<{ url?: unknown }>("GET", "/gateway");
    if (typeof result.url !== "string") throw new Error("QQ API GET /gateway failed: response has no url");
    if (result.url.length === 0) throw new Error("QQ API GET /gateway failed: response has no url");
    return result.url;
  }

  sendGroupMessage(groupOpenid: string, payload: QQMessagePayload): Promise<QQMessageReceipt> {
    const path = `/v2/groups/${encodeURIComponent(groupOpenid)}/messages`;
    return this.request<QQMessageReceipt>("POST", path, payload);
  }

  sendPrivateMessage(openid: string, payload: QQMessagePayload): Promise<QQMessageReceipt> {
    const path = `/v2/users/${encodeURIComponent(openid)}/messages`;
    return this.request<QQMessageReceipt>("POST", path, payload);
  }
}
