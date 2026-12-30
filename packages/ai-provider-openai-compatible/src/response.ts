// SPDX-License-Identifier: MPL-2.0
/**
 * Non-streaming response parsing and usage mapping.
 */
import type { ChatResponse, ChatUsage } from "@roost/sdk";
import { OpenAiCompatibleError, isRecord, parseError, redactText, truncateSummary } from "./errors.js";

export interface ParseResponseInput {
  text: string;
  secrets: readonly string[];
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function invalidResponse(input: { reason: string; text: string; secrets: readonly string[] }): OpenAiCompatibleError {
  const detail = truncateSummary(redactText(input.text.trim(), input.secrets));
  return parseError(`${input.reason}: ${detail}`);
}

function readTokenCount(raw: Record<string, unknown>, key: string): number | undefined {
  const value = raw[key];
  if (!isFiniteNumber(value)) return undefined;
  return value;
}

export function mapUsage(raw: Record<string, unknown>): ChatUsage {
  const usage: ChatUsage = {};
  const prompt = readTokenCount(raw, "prompt_tokens");
  if (prompt !== undefined) usage.promptTokens = prompt;
  const completion = readTokenCount(raw, "completion_tokens");
  if (completion !== undefined) usage.completionTokens = completion;
  const total = readTokenCount(raw, "total_tokens");
  if (total !== undefined) usage.totalTokens = total;
  return usage;
}

class ResponseReader {
  private readonly secrets: readonly string[];

  constructor(secrets: readonly string[]) {
    this.secrets = secrets;
  }

  parse(text: string): ChatResponse {
    const parsed = this.parseJson(text);
    if (!isRecord(parsed)) throw invalidResponse({ reason: "missing choices array", text, secrets: this.secrets });
    if (!Array.isArray(parsed.choices)) {
      throw invalidResponse({ reason: "missing choices array", text, secrets: this.secrets });
    }
    return this.buildResponse(parsed, this.readFirstChoice(parsed.choices));
  }

  private parseJson(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      throw invalidResponse({ reason: "body is not valid JSON", text, secrets: this.secrets });
    }
  }

  private readFirstChoice(choices: unknown[]): Record<string, unknown> | undefined {
    const first = choices[0];
    return isRecord(first) ? first : undefined;
  }

  private readContent(choice: Record<string, unknown> | undefined): string {
    if (!choice) return "";
    if (!isRecord(choice.message)) return "";
    if (typeof choice.message.content !== "string") return "";
    return choice.message.content;
  }

  private readFinishReason(choice: Record<string, unknown> | undefined): string | undefined {
    if (!choice) return undefined;
    if (typeof choice.finish_reason !== "string") return undefined;
    return choice.finish_reason;
  }

  private buildResponse(parsed: Record<string, unknown>, choice: Record<string, unknown> | undefined): ChatResponse {
    const response: ChatResponse = { content: this.readContent(choice) };
    const finishReason = this.readFinishReason(choice);
    if (finishReason !== undefined) response.finishReason = finishReason;
    if (typeof parsed.model === "string") response.model = parsed.model;
    if (isRecord(parsed.usage)) response.usage = mapUsage(parsed.usage);
    return response;
  }
}

export function parseChatResponse(input: ParseResponseInput): ChatResponse {
  return new ResponseReader(input.secrets).parse(input.text);
}
