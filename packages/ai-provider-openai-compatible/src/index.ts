// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/ai-provider-openai-compatible — public entry for the OpenAI-compatible
 * `ai.chat@1` provider.
 */
export {
  OpenAiCompatibleError,
  isRetryableStatus,
  parseRetryAfterMs,
  redactText,
  truncateSummary,
  type OpenAiCompatibleErrorCode,
  type OpenAiCompatibleErrorOptions,
} from "./errors.js";
export { SseParser, type SseEventSink } from "./sse.js";
export {
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  DEFAULT_TIMEOUT_MS,
  normalizeConfig,
  type OpenAiCompatibleConfig,
  type ResolvedOpenAiCompatibleConfig,
} from "./config.js";
export { OpenAiCompatibleClient, createOpenAiCompatibleService } from "./client.js";
export { SERVICE_NAME, openAiCompatibleModule } from "./plugin.js";
