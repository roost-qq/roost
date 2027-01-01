// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/qq-face — QQ official face semantics and outbound planning.
 *
 * Inbound: structural `<faceType=…>` tag fields → normalized `face` segment
 * (`kind`/`name`/`display`) using faceType semantics (1 = system face, 4/6 =
 * sticker/super face) and the base64 `ext` payload as the authoritative name.
 * Outbound (043): canonical `【表情: 名称】` markup is rendered by code into a
 * single `msg_type:2` markdown message with inline QFace images
 * (`![<name> #<N>px #<N>px](<fixed URL>)`); model text is markdown-escaped
 * and never produces image/link/HTML syntax. Stickers, unknown names and
 * legacy placeholders are dropped, never sent as literal text, and there is
 * no local face asset, download, upload or degradation path.
 * Only this package and the adapter that injects it know about `faceType`
 * spaces or QQ face ids; the agent core stays platform-neutral.
 * Text/ext-taking helpers use structured input objects, matching the
 * repository's boundary conventions.
 */
export {
  QQ_FACE_ALIASES,
  QQ_FACE_NAME_MAX,
  QQ_FACE_TABLE,
  faceIdByName,
  faceNameById,
} from "./table.js";
export {
  QQ_FACE_TYPES_STICKER,
  QQ_FACE_TYPE_SYSTEM,
  normalizeFaceTag,
  parseContentSegments,
  replaceFaceMarkers,
  stickerFaceNameFromExt,
  systemFaceNameFromExt,
  type FaceSegment,
} from "./tags.js";
export {
  planFaceOutbound,
  sanitizeOutboundText,
  type FaceOutboundSegment,
  type FaceOutboundSegmentFace,
  type FaceOutboundSegmentText,
} from "./planner.js";
export {
  DEFAULT_QQ_FACE_IMAGE_SIZE,
  QQ_FACE_IMAGE_MAX_ID,
  QQ_FACE_IMAGE_SIZE_MAX,
  QQ_FACE_IMAGE_SIZE_MIN,
  faceImageUrl,
  normalizeFaceImageSize,
} from "./image.js";
export {
  escapeQQMarkdownText,
  renderFaceInlineImage,
  renderQQMarkdownContent,
  renderQQMarkdownContentDetailed,
  type QQMarkdownRenderInput,
  type QQMarkdownRenderResult,
} from "./markdown.js";
export {
  QQ_FACE_ENCODE_PREFIX,
  decodeFaceChars,
  encodeFaceMarks,
  qqFaceCodec,
  stripAllFaceMarks,
} from "./codec.js";
export {
  replaceLoneSurrogates,
  sanitizeSummary,
  truncateWellFormed,
} from "./media-text.js";
export {
  QQ_OFFICIAL_CAPABILITIES,
  buildQQMarkdownPayload,
  buildQQMarkdownPayloadDetailed,
  toQQPayload,
  type QQMarkdownPayload,
  type QQMarkdownPayloadDetailed,
  type QQMarkdownPayloadInput,
  type QQOutboundOptions,
  type QQOutboundPayload,
} from "./outbound.js";
