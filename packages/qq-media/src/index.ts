// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/qq-media — QQ official message support for Roost: OpenAPI client
 * (text/markdown message endpoints) and the face-inline markdown outbound
 * sender with the shared passive-reply quota. There is no rich-media upload,
 * no face image download/cache and no automatic degradation (043).
 */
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
