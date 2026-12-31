// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/qq-face — QQ official face semantics, outbound planning and shared
 * QQ media helpers.
 *
 * Inbound: structural `<faceType=…>` tag fields → normalized `face` segment
 * (`kind`/`name`/`display`) using faceType semantics (1 = system face, 4/6 =
 * sticker/super face) and the base64 `ext` payload as the authoritative name.
 * Outbound: canonical `【表情: 名称】` markup is NO LONGER encoded as `0x14`
 * (PC QQ renders that as tofu); `planFaceOutbound` turns text into ordered
 * text/face segments for the adapter's image outbound path, and the codec
 * itself strips face marks without emitting control characters. Stickers and
 * unknown names are dropped, never sent as literal text.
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
  QQ_FACE_IMAGE_ALLOWED_HOSTS,
  QQ_FACE_IMAGE_MAX_ID,
  faceImageFileName,
  faceImageUrl,
} from "./image.js";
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
  base64Encode,
  sha256Hex,
} from "./media-text.js";
export {
  validateImageBytes,
  type ImageMime,
  type ImageValidation,
} from "./image-validate.js";
export {
  createNodeMediaFs,
  type MediaFileEntry,
  type MediaFs,
} from "./media-fs.js";
export {
  QQ_OFFICIAL_CAPABILITIES,
  buildQQPartPayload,
  planQQOutboundFromText,
  planQQOutboundParts,
  toQQPayload,
  type QQOutboundOptions,
  type QQOutboundPart,
  type QQOutboundPartFace,
  type QQOutboundPartText,
  type QQOutboundPayload,
} from "./outbound.js";
