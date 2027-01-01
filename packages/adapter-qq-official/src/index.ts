// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/adapter-qq-official — public entry for the official QQ bot adapter.
 */
export { AccessTokenProvider, type AccessTokenOptions } from "./access-token.js";
export {
  DEFAULT_ATTACHMENT_TIMEOUT_MS,
  MAX_FILE_TEXT_CHARS,
  bytesToBase64,
  createAttachmentResolver,
  downloadAttachment,
  inboundAttachmentAllowlist,
  looksLikeMarkup,
  resolveAttachmentOptions,
  sanitizeFileText,
  sniffImageMime,
  truncateFileText,
  type AttachmentResolver,
  type AttachmentResolverOptions,
  type ResolvedAttachmentOptions,
} from "@roost/qq-media";
export {
  DEFAULT_HEARTBEAT_TIMEOUT_MS,
  QQGateway,
  QQ_OP,
  type QQGatewayOptions,
  type QQGatewaySocket,
  type QQGatewayTimers,
} from "./gateway.js";
export {
  ATTACHMENT_MAX_COUNT,
  DEFAULT_ATTACHMENT_HOSTS,
  attachmentPlaceholder,
  normalizeDispatch,
  parseAttachments,
  sanitizeAttachmentFilename,
  validateAttachmentUrl,
  type InboundContext,
} from "./inbound.js";
export {
  QQOpenApi,
  type QQMessagePayload,
  type QQMessageReceipt,
  type QQOpenApiOptions,
} from "./openapi.js";
export {
  QQ_OFFICIAL_CAPABILITIES,
  buildQQMarkdownPayload,
  toQQPayload,
  type QQMarkdownPayload,
  type QQOutboundOptions,
  type QQOutboundPayload,
} from "./outbound.js";
export { DEFAULT_INTENTS, PLATFORM, createQQOfficialSpec, type QQOfficialOptions } from "./spec.js";
export { CAPABILITIES_SERVICE_NAME, MESSAGE_RECEIVED_EVENT, SERVICE_NAME, qqOfficialModule } from "./plugin.js";
