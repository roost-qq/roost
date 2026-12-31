// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/qq-media — QQ official rich-media support for Roost: OpenAPI client
 * (including `/files` upload), face image resolution/cache (on-demand,
 * whitelisted, bounded), upload cache and ordered text/image outbound sending
 * with passive-reply quota and fail-closed degradation.
 */
export {
  QQOpenApi,
  type QQFileUploadPayload,
  type QQFileUploadResult,
  type QQMessagePayload,
  type QQMessageReceipt,
  type QQOpenApiOptions,
} from "./openapi.js";
export {
  QQMediaError,
  QQMediaUploader,
  type QQMediaUploadInput,
  type QQMediaUploadResult,
  type QQMediaUploaderOptions,
} from "./upload.js";
export {
  createFaceImageService,
  type FaceImageResolveResult,
  type FaceImageService,
  type FaceImageServiceOptions,
  type FaceImageServiceTimers,
  type QQFaceImageMode,
} from "./face-image.js";
export {
  createNodeMediaFs,
  QQ_OFFICIAL_CAPABILITIES,
  buildQQPartPayload,
  planQQOutboundFromText,
  planQQOutboundParts,
  replaceLoneSurrogates,
  toQQPayload,
  truncateWellFormed,
  type MediaFileEntry,
  type MediaFs,
  type QQOutboundOptions,
  type QQOutboundPart,
  type QQOutboundPartFace,
  type QQOutboundPartText,
  type QQOutboundPayload,
} from "@roost/qq-face";
export {
  createQQOutboundSender,
  type QQFaceImageResolverLike,
  type QQMediaUploaderLike,
  type QQMessageApiLike,
  type QQOutboundSender,
  type QQOutboundSenderOptions,
  type QQPassiveReservation,
  type QQReplyTrackerLike,
} from "./sender.js";
