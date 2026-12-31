// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/face-markup — platform-neutral canonical face markup helpers.
 */
export {
  FACE_MARK_NAME_MAX,
  createTextFaceCodec,
  isCleanupOnlyText,
  parseFaceMarks,
  renderFaceSegmentText,
  renderStickerFaceMark,
  renderSystemFaceMark,
  replaceFaceMarks,
  scanFaceMarkRanges,
  stripFaceMarks,
  stripLegacyFacePlaceholders,
  type FaceMarkToken,
} from "./face-markup.js";
