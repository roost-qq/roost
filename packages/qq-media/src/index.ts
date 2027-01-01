// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/qq-media — QQ official message support for Roost: OpenAPI client
 * (text/markdown message endpoints), the face-inline markdown outbound
 * sender with the shared passive-reply quota (043), and the inbound
 * attachment chain (044): official `attachments[]` normalization with
 * security-validated URLs plus the secure in-memory downloader /
 * `attachments.resolve@1` resolver. No rich-media upload, no face image
 * download/cache and no automatic degradation.
 */
export {
  ATTACHMENT_MAX_COUNT,
  DEFAULT_ATTACHMENT_HOSTS,
  attachmentPlaceholder,
  parseAttachments,
  sanitizeAttachmentFilename,
  validateAttachmentUrl,
  type ParseAttachmentsInput,
} from "./attachments.js";
export {
  DEFAULT_ATTACHMENT_MAX_FILE_BYTES,
  DEFAULT_ATTACHMENT_MAX_IMAGE_BYTES,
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
  type AttachmentMode,
  type AttachmentOptionsInput,
  type AttachmentResolver,
  type AttachmentResolverOptions,
  type ImageMime,
  type ResolvedAttachmentOptions,
} from "./attachment-resolver.js";
export {
  QQOpenApi,
  type QQMessagePayload,
  type QQMessageReceipt,
  type QQOpenApiOptions,
} from "./openapi.js";
export {
  DEFAULT_QQ_FACE_IMAGE_SIZE,
  QQ_OFFICIAL_CAPABILITIES,
  buildQQMarkdownPayload,
  faceImageUrl,
  normalizeFaceImageSize,
  replaceLoneSurrogates,
  toQQPayload,
  truncateWellFormed,
  type QQMarkdownPayload,
  type QQOutboundOptions,
  type QQOutboundPayload,
} from "@roost/qq-face";
export {
  createQQOutboundSender,
  type QQMessageApiLike,
  type QQOutboundSender,
  type QQOutboundSenderOptions,
  type QQPassiveReservation,
  type QQReplyTrackerLike,
} from "./sender.js";
