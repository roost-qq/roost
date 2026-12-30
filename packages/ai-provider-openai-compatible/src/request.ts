// SPDX-License-Identifier: MPL-2.0
/**
 * Request construction for OpenAI-compatible chat completions.
 */
import type { ChatRequest } from "@roost/sdk";
import type { ResolvedOpenAiCompatibleConfig } from "./config.js";
import { ERROR_PREFIX, OpenAiCompatibleError, isRecord } from "./errors.js";

export interface PreparedRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

export interface PrepareRequestInput {
  config: ResolvedOpenAiCompatibleConfig;
  request: ChatRequest;
  stream: boolean;
}

const RESERVED_EXTRA_FIELDS = new Set(["model", "messages", "stream", "temperature", "max_tokens"]);

function invalidRequest(input: { detail: string }): OpenAiCompatibleError {
  return new OpenAiCompatibleError(`${ERROR_PREFIX}: invalid request: ${input.detail}`, {
    code: "config",
    retryable: false,
  });
}

function isChatMessage(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (typeof value.role !== "string") return false;
  return typeof value.content === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveInteger(value: unknown): value is number {
  if (typeof value !== "number") return false;
  if (!Number.isInteger(value)) return false;
  return value >= 1;
}

class RequestPreparer {
  private readonly config: ResolvedOpenAiCompatibleConfig;
  private readonly request: ChatRequest;
  private readonly stream: boolean;

  constructor(input: PrepareRequestInput) {
    this.config = input.config;
    this.request = input.request;
    this.stream = input.stream;
  }

  prepare(): PreparedRequest {
    if (!isRecord(this.request)) throw invalidRequest({ detail: "request must be an object" });
    this.validateMessages();
    return {
      url: `${this.config.baseUrl}/chat/completions`,
      headers: this.buildHeaders(),
      body: JSON.stringify(this.buildBody()),
    };
  }

  private validateMessages(): void {
    const messages = this.request.messages;
    if (!Array.isArray(messages) || messages.length === 0) {
      throw invalidRequest({ detail: "messages must be a non-empty array" });
    }
    for (const message of messages) {
      if (!isChatMessage(message)) throw invalidRequest({ detail: "each message must have string role and content" });
    }
  }

  private resolveModel(): string {
    const value = this.request.model;
    if (value === undefined) return this.config.model;
    if (typeof value !== "string") throw invalidRequest({ detail: "model must be a non-empty string" });
    const trimmed = value.trim();
    if (trimmed.length === 0) throw invalidRequest({ detail: "model must be a non-empty string" });
    return trimmed;
  }

  private resolveTemperature(): number | undefined {
    const value = this.request.temperature === undefined ? this.config.temperature : this.request.temperature;
    if (value === undefined) return undefined;
    if (!isFiniteNumber(value)) throw invalidRequest({ detail: "temperature must be a finite number" });
    return value;
  }

  private resolveMaxTokens(): number | undefined {
    const value = this.request.maxTokens === undefined ? this.config.maxTokens : this.request.maxTokens;
    if (value === undefined) return undefined;
    if (!isPositiveInteger(value)) throw invalidRequest({ detail: "maxTokens must be a positive integer" });
    return value;
  }

  private resolveExtra(): Record<string, unknown> | undefined {
    const value = this.request.extra;
    if (value === undefined) return undefined;
    if (!isRecord(value)) throw invalidRequest({ detail: "extra must be an object" });
    const reserved = Object.keys(value).filter((key) => RESERVED_EXTRA_FIELDS.has(key));
    if (reserved.length > 0) {
      throw invalidRequest({ detail: `extra must not contain reserved fields: ${reserved.join(", ")}` });
    }
    return value;
  }

  private defaultHeaders(): Map<string, [string, string]> {
    const headers = new Map<string, [string, string]>();
    headers.set("content-type", ["content-type", "application/json"]);
    headers.set("authorization", ["authorization", `Bearer ${this.config.apiKey}`]);
    headers.set("accept", ["accept", this.stream ? "text/event-stream" : "application/json"]);
    return headers;
  }

  private buildHeaders(): Record<string, string> {
    const merged = this.defaultHeaders();
    for (const [key, value] of Object.entries(this.config.headers)) merged.set(key.toLowerCase(), [key, value]);
    const headers: Record<string, string> = {};
    for (const [key, value] of merged.values()) headers[key] = value;
    return headers;
  }

  private buildBody(): Record<string, unknown> {
    const model = this.resolveModel();
    const temperature = this.resolveTemperature();
    const maxTokens = this.resolveMaxTokens();
    const extra = this.resolveExtra();
    const body: Record<string, unknown> = { model, messages: this.request.messages, stream: this.stream };
    if (temperature !== undefined) body.temperature = temperature;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    if (extra !== undefined) Object.assign(body, extra);
    return body;
  }
}

export function prepareRequest(input: PrepareRequestInput): PreparedRequest {
  return new RequestPreparer(input).prepare();
}
