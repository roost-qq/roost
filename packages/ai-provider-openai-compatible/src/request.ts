// SPDX-License-Identifier: MPL-2.0
/**
 * Request construction for OpenAI-compatible chat completions.
 * Task 044: multimodal message content — a message's `content` stays a
 * string while structured `parts` (augmented on `ChatMessage` by
 * `@roost/sdk` attachment contracts) are serialized into the OpenAI wire
 * format (`content` array of `{type:"text"}` / `{type:"image_url"}`).
 * Image parts accept self-contained `data:image/*` URLs only; when vision
 * is "off" every image part is replaced with its `alt` fallback text so an
 * image is never silently dropped (R-006 fail-closed).
 */
import type { ChatRequest, ChatTextPart } from "@roost/sdk";
import { DEFAULT_IMAGE_PART_PLACEHOLDER } from "@roost/sdk";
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

/** Self-contained image data URL only: remote URLs are refused outright. */
const IMAGE_DATA_URL_PATTERN = /^data:image\/(png|jpeg|jpg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
/** Per-part bounds keep a malformed multimodal payload from exploding the request body. */
const MAX_IMAGE_PART_URL_LENGTH = 8 * 1024 * 1024;
const MAX_TEXT_PART_LENGTH = 200_000;
const MAX_PARTS_PER_MESSAGE = 12;
const MAX_ALT_LENGTH = 500;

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

interface ValidatedParts {
  textParts: ChatTextPart[];
  imageParts: Array<{ alt: string; url: string }>;
  hasImages: boolean;
}

function validateTextPart(part: Record<string, unknown>): ChatTextPart {
  if (typeof part.text !== "string") throw invalidRequest({ detail: "text part must carry string text" });
  if (part.text.length > MAX_TEXT_PART_LENGTH) throw invalidRequest({ detail: "text part exceeds the length limit" });
  return { type: "text", text: part.text };
}

function imageAltText(part: Record<string, unknown>): string {
  if (typeof part.alt !== "string") return DEFAULT_IMAGE_PART_PLACEHOLDER;
  if (part.alt.length <= MAX_ALT_LENGTH) return part.alt;
  return part.alt.slice(0, MAX_ALT_LENGTH);
}

function imageDataUrl(part: Record<string, unknown>): string {
  const imageUrl = isRecord(part.imageUrl) ? part.imageUrl : undefined;
  const url = imageUrl?.url;
  if (typeof url !== "string" || !IMAGE_DATA_URL_PATTERN.test(url)) {
    throw invalidRequest({ detail: "image part must carry a self-contained data:image/*;base64 URL" });
  }
  if (url.length > MAX_IMAGE_PART_URL_LENGTH) throw invalidRequest({ detail: "image part exceeds the size limit" });
  return url;
}

/** Strict multimodal parts validation (fail-closed, bounded, URL-free errors). */
function collectPart(part: Record<string, unknown>, out: ValidatedParts): void {
  if (part.type === "text") {
    out.textParts.push(validateTextPart(part));
    return;
  }
  if (part.type === "image_url") {
    out.imageParts.push({ alt: imageAltText(part), url: imageDataUrl(part) });
    return;
  }
  throw invalidRequest({ detail: "unsupported part type" });
}

function validateParts(value: unknown): ValidatedParts {
  if (!Array.isArray(value)) throw invalidRequest({ detail: "message parts must be an array" });
  if (value.length > MAX_PARTS_PER_MESSAGE) throw invalidRequest({ detail: "message parts exceed the per-message limit" });
  const out: ValidatedParts = { textParts: [], imageParts: [], hasImages: false };
  for (const part of value) {
    if (!isRecord(part)) throw invalidRequest({ detail: "each part must be an object" });
    collectPart(part, out);
  }
  out.hasImages = out.imageParts.length > 0;
  return out;
}

function messageBodyText(message: Record<string, unknown>): string | undefined {
  if (typeof message.content !== "string") return undefined;
  if (message.content.length === 0) return undefined;
  return message.content;
}

/** Text-only collapse: string content + text parts joined in order. */
function collapsedTextContent(message: Record<string, unknown>, parts: ValidatedParts): string {
  const segments = parts.textParts.map((part) => part.text);
  const body = messageBodyText(message);
  if (body === undefined) return segments.join("\n");
  return [body, ...segments].join("\n");
}

function contentArrayWithVision(message: Record<string, unknown>, parts: ValidatedParts, vision: "auto" | "off"): Array<Record<string, unknown>> {
  const content: Array<Record<string, unknown>> = [];
  const body = messageBodyText(message);
  if (body !== undefined) content.push({ type: "text", text: body });
  const images = vision === "off"
    ? parts.imageParts.map((part) => ({ type: "text", text: part.alt }))
    : parts.imageParts.map((part) => ({ type: "image_url", image_url: { url: part.url } }));
  for (const part of images) content.push(part);
  for (const part of parts.textParts) content.push({ type: "text", text: part.text });
  return content;
}

/**
 * Serialize one message for the wire: string content passes through
 * unchanged; `parts` become an OpenAI-compatible content array. With
 * `vision: "off"`, image parts are replaced by their alt placeholder text
 * (never silently dropped); with "auto" the data URLs are sent as-is.
 */
function serializeMessage(message: Record<string, unknown>, vision: "auto" | "off"): Record<string, unknown> {
  const out: Record<string, unknown> = { role: message.role, content: message.content };
  if (typeof message.name === "string") out.name = message.name;
  if (message.parts === undefined) return out;
  const parts = validateParts(message.parts);
  if (!parts.hasImages) {
    out.content = collapsedTextContent(message, parts);
    return out;
  }
  out.content = contentArrayWithVision(message, parts, vision);
  return out;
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
    const messages = (this.request.messages as unknown as Record<string, unknown>[]).map((message) =>
      serializeMessage(message, this.config.vision),
    );
    const body: Record<string, unknown> = { model, messages, stream: this.stream };
    if (temperature !== undefined) body.temperature = temperature;
    if (maxTokens !== undefined) body.max_tokens = maxTokens;
    if (extra !== undefined) Object.assign(body, extra);
    return body;
  }
}

export function prepareRequest(input: PrepareRequestInput): PreparedRequest {
  return new RequestPreparer(input).prepare();
}
