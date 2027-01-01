// SPDX-License-Identifier: MPL-2.0
/**
 * Configuration shape, defaults and validation for the OpenAI-compatible provider.
 */
import { ERROR_PREFIX, OpenAiCompatibleError, isRecord } from "./errors.js";

export const DEFAULT_TIMEOUT_MS = 60000;
export const DEFAULT_MAX_RETRIES = 2;
export const DEFAULT_RETRY_BASE_DELAY_MS = 500;
export const DEFAULT_RETRY_MAX_DELAY_MS = 8000;

/** Vision capability negotiation for multimodal message parts (task 044). */
export type VisionMode = "auto" | "off";

export interface OpenAiCompatibleConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  temperature?: number;
  maxTokens?: number;
  /** "auto" (default) sends image parts; "off" replaces every image part with its alt text. */
  vision?: VisionMode;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  now?: () => number;
}

export interface ResolvedOpenAiCompatibleConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
  maxRetries: number;
  retryBaseDelayMs: number;
  retryMaxDelayMs: number;
  temperature?: number;
  maxTokens?: number;
  vision: VisionMode;
  headers: Record<string, string>;
  fetchImpl: typeof fetch;
  sleepImpl: (ms: number) => Promise<void>;
  now: () => number;
}

interface NumberRule {
  name: string;
  hint: string;
  min?: number;
  exclusiveMin?: boolean;
  integer?: boolean;
}

const TIMEOUT_RULE: NumberRule = {
  name: "timeoutMs",
  hint: "must be a finite number greater than 0",
  min: 0,
  exclusiveMin: true,
};
const MAX_RETRIES_RULE: NumberRule = { name: "maxRetries", hint: "must be a non-negative integer", min: 0, integer: true };
const BASE_DELAY_RULE: NumberRule = {
  name: "retryBaseDelayMs",
  hint: "must be a finite number greater than or equal to 0",
  min: 0,
};
const MAX_DELAY_RULE: NumberRule = {
  name: "retryMaxDelayMs",
  hint: "must be a finite number greater than or equal to 0",
  min: 0,
};
const TEMPERATURE_RULE: NumberRule = { name: "temperature", hint: "must be a finite number" };
const MAX_TOKENS_RULE: NumberRule = { name: "maxTokens", hint: "must be a positive integer", min: 1, integer: true };

const VISION_VALUES: readonly string[] = ["auto", "off"];

function resolveVision(value: unknown): VisionMode {
  if (value === undefined) return "auto";
  if (typeof value === "string" && VISION_VALUES.includes(value.trim().toLowerCase())) {
    return value.trim().toLowerCase() as VisionMode;
  }
  throw configError('vision must be "auto" or "off"');
}

const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);

function configError(detail: string): OpenAiCompatibleError {
  return new OpenAiCompatibleError(`${ERROR_PREFIX}: invalid config: ${detail}`, { code: "config", retryable: false });
}

function requireNonEmptyString(value: unknown, name: string): string {
  if (typeof value !== "string") throw configError(`${name} must be a non-empty string`);
  const trimmed = value.trim();
  if (trimmed.length === 0) throw configError(`${name} must be a non-empty string`);
  return trimmed;
}

function parseBaseUrl(value: string): URL {
  try {
    return new URL(value);
  } catch {
    throw configError("baseUrl must be a valid http(s) URL");
  }
}

function assertProtocol(parsed: URL): void {
  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) throw configError("baseUrl must use http:// or https://");
}

function assertHost(parsed: URL): void {
  if (parsed.hostname.length === 0) throw configError("baseUrl must include a host");
}

function assertNoQueryOrFragment(parsed: URL): void {
  if (parsed.search.length > 0) throw configError("baseUrl must not contain a query string or fragment");
  if (parsed.hash.length > 0) throw configError("baseUrl must not contain a query string or fragment");
}

function validateBaseUrl(parsed: URL): void {
  assertProtocol(parsed);
  assertHost(parsed);
  assertNoQueryOrFragment(parsed);
}

function normalizeBaseUrl(value: unknown): string {
  if (typeof value !== "string") throw configError("baseUrl is required");
  const trimmed = value.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) throw configError("baseUrl is required");
  if (trimmed.includes("?") || trimmed.includes("#")) {
    throw configError("baseUrl must not contain a query string or fragment");
  }
  validateBaseUrl(parseBaseUrl(trimmed));
  return trimmed;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function checkMin(value: number, rule: NumberRule): boolean {
  if (rule.min === undefined) return true;
  if (rule.exclusiveMin) return value > rule.min;
  return value >= rule.min;
}

function isValidNumberOption(value: number, rule: NumberRule): boolean {
  if (rule.integer && !Number.isInteger(value)) return false;
  return checkMin(value, rule);
}

function checkNumber(value: unknown, rule: NumberRule): number | undefined {
  if (value === undefined) return undefined;
  if (!isFiniteNumber(value)) throw configError(`${rule.name} ${rule.hint}`);
  if (!isValidNumberOption(value, rule)) throw configError(`${rule.name} ${rule.hint}`);
  return value;
}

function numberOrDefault(value: unknown, rule: NumberRule, fallback: number): number {
  const checked = checkNumber(value, rule);
  return checked === undefined ? fallback : checked;
}

function readHeaderValue(key: string, value: unknown): string {
  if (key.trim().length === 0) throw configError("headers keys must be non-empty strings");
  if (typeof value !== "string") throw configError(`headers["${key}"] must be a string`);
  return value;
}

function readHeaders(value: unknown): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw configError("headers must be an object of string values");
  const headers: Record<string, string> = {};
  for (const [key, raw] of Object.entries(value)) headers[key] = readHeaderValue(key, raw);
  return headers;
}

function readFunction<T>(value: T | undefined, fallback: T, name: string): T {
  const resolved = value ?? fallback;
  if (typeof resolved !== "function") throw configError(`${name} must be a function`);
  return resolved;
}

const SLEEP_CANCEL = Symbol("roost.sleepCancel");

interface SleepPromise extends Promise<void> {
  readonly [SLEEP_CANCEL]?: () => void;
}

/**
 * Attach a cancel hook to a sleep promise so a pending backoff timer can be
 * cleared synchronously when the wait is aborted (R-009: bounded cleanup).
 */
export function withSleepCancel(promise: Promise<void>, cancel: () => void): Promise<void> {
  try {
    Object.defineProperty(promise, SLEEP_CANCEL, { value: cancel, enumerable: false, configurable: true });
  } catch {
    /* frozen/non-extensible promise: the timer then simply runs to completion */
  }
  return promise;
}

/** Clear the pending sleep timer behind `promise` if it has not settled yet. */
export function cancelSleep(promise: Promise<void> | undefined): void {
  if (promise === undefined) return;
  const cancel = (promise as SleepPromise)[SLEEP_CANCEL];
  if (typeof cancel === "function") cancel();
}

function defaultSleep(ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  let resolvePromise!: () => void;
  const promise = new Promise<void>((resolve) => {
    resolvePromise = resolve;
    timer = setTimeout(() => {
      settled = true;
      resolve();
    }, ms);
  });
  return withSleepCancel(promise, () => {
    if (settled) return;
    settled = true;
    if (timer !== undefined) clearTimeout(timer);
    resolvePromise();
  });
}

/** Validate raw configuration and apply defaults; throws `OpenAiCompatibleError("config")`. */
export function normalizeConfig(config: OpenAiCompatibleConfig): ResolvedOpenAiCompatibleConfig {
  if (!isRecord(config)) throw configError("config must be an object");
  const baseUrl = normalizeBaseUrl(config.baseUrl);
  const apiKey = requireNonEmptyString(config.apiKey, "apiKey");
  const model = requireNonEmptyString(config.model, "model");
  const timeoutMs = numberOrDefault(config.timeoutMs, TIMEOUT_RULE, DEFAULT_TIMEOUT_MS);
  const maxRetries = numberOrDefault(config.maxRetries, MAX_RETRIES_RULE, DEFAULT_MAX_RETRIES);
  const retryBaseDelayMs = numberOrDefault(config.retryBaseDelayMs, BASE_DELAY_RULE, DEFAULT_RETRY_BASE_DELAY_MS);
  const retryMaxDelayMs = numberOrDefault(config.retryMaxDelayMs, MAX_DELAY_RULE, DEFAULT_RETRY_MAX_DELAY_MS);
  const temperature = checkNumber(config.temperature, TEMPERATURE_RULE);
  const maxTokens = checkNumber(config.maxTokens, MAX_TOKENS_RULE);
  const vision = resolveVision(config.vision);
  const headers = readHeaders(config.headers);
  const fetchImpl = readFunction(config.fetchImpl, globalThis.fetch, "fetchImpl");
  const sleepImpl = readFunction(config.sleepImpl, defaultSleep, "sleepImpl");
  const now = readFunction(config.now, Date.now, "now");

  const resolved: ResolvedOpenAiCompatibleConfig = {
    baseUrl,
    apiKey,
    model,
    timeoutMs,
    maxRetries,
    retryBaseDelayMs,
    retryMaxDelayMs,
    vision,
    headers,
    fetchImpl,
    sleepImpl,
    now,
  };
  if (temperature !== undefined) resolved.temperature = temperature;
  if (maxTokens !== undefined) resolved.maxTokens = maxTokens;
  return resolved;
}
