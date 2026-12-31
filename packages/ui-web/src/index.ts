// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/ui-web — zero-dependency WebUI package: static frontend, Node
 * http/SSE server over the shared runtime, sandbox host and headless protocol.
 */
export { UiWebError, isUiWebError, errorBody, routeNotFound, methodNotAllowed } from "./errors.js";
export type { UiWebErrorCode } from "./errors.js";
export { DEFAULT_SECURITY_HEADERS, defaultAssetsDir, resolveStaticPath, readStaticAsset } from "./static.js";
export { SseHub, formatSseEvent, type SseEvent } from "./sse.js";
export {
  createRuntimeEventLog,
  subscribeRuntimeEvents,
  summarizeMessage,
  messageText,
  type RuntimeEventLog,
  type RuntimeEventSubscription,
  type RuntimeEventSummary,
} from "./events.js";
export {
  MAX_BODY_BYTES,
  MAX_TEXT_LENGTH,
  MAX_ID_LENGTH,
  CHAT_MESSAGE_FIELDS,
  parseChatMessageBody,
  parseResetBody,
  deliverChatMessage,
  statusPayload,
  registryPayload,
  type ChatMessageInput,
} from "./api.js";
export {
  createUiWebServer,
  startUiWebServer,
  UiWebServerImpl,
  type UiWebServer,
  type UiWebServerMode,
  type UiWebServerOptions,
} from "./server.js";
export type { SandboxScenarioInfo, SandboxScenarioResultPayload, SandboxServerTools } from "./sandbox-tools.js";
export {
  SANDBOX_BASE_URL,
  SANDBOX_API_KEY,
  SANDBOX_MODEL,
  SANDBOX_TEMP_PREFIX,
  createFakeProviderFetch,
  createSandboxRuntime,
  createSandboxSession,
  type SandboxRuntimeHandle,
  type SandboxRuntimeOptions,
  type SandboxScript,
  type SandboxSession,
} from "./sandbox.js";
export { createSandboxHeadless, HEADLESS_MAX_LINE_BYTES, type SandboxHeadless, type SandboxHeadlessOptions } from "./headless.js";
export { uiWebModule } from "./module.js";
