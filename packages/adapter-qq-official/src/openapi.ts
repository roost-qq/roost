// SPDX-License-Identifier: MPL-2.0
/**
 * Minimal QQ Open Platform REST client (gateway URL and text message endpoints).
 */

import { truncateWellFormed } from "./outbound.js";

export interface QQOpenApiOptions {
  token: () => Promise<string> | string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export interface QQMessagePayload {
  content: string;
  msg_type: number;
  msg_id?: string;
  msg_seq?: number;
}

export interface QQMessageReceipt {
  id?: string;
  [key: string]: unknown;
}

const DEFAULT_BASE_URL = "https://api.sgroup.qq.com";
const SUMMARY_LIMIT = 300;

function summarize(text: string): string {
  if (text.length === 0) return "(empty body)";
  const safe = truncateWellFormed(text, SUMMARY_LIMIT);
  return text.length > SUMMARY_LIMIT ? `${safe}...` : safe;
}

function parseBody(text: string): unknown {
  if (text.length === 0) return {};
  try {
    return JSON.parse(text);
  } catch {
    return { raw: truncateWellFormed(text, SUMMARY_LIMIT) };
  }
}

export class QQOpenApi {
  private readonly options: QQOpenApiOptions;

  constructor(options: QQOpenApiOptions) {
    this.options = options;
  }

  async request<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const token = await this.options.token();
    const baseUrl = (this.options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    const response = await fetchImpl(`${baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `QQBot ${token}`,
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (response.status === 204) return {} as T;
    const text = await response.text();
    const parsed = parseBody(text);
    if (!response.ok) {
      const detail = typeof text === "string" && text.length > 0 ? summarize(text) : summarize(JSON.stringify(parsed));
      throw new Error(`QQ API ${method} ${path} failed: HTTP ${response.status} ${detail}`);
    }
    return parsed as T;
  }

  async getGatewayUrl(): Promise<string> {
    const result = await this.request<{ url?: unknown }>("GET", "/gateway");
    if (typeof result.url !== "string" || result.url.length === 0) {
      throw new Error("QQ API GET /gateway failed: response has no url");
    }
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
