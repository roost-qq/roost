// SPDX-License-Identifier: MPL-2.0
/**
 * QQ `FaceCodec` implementation and legacy 0x14 helpers.
 *
 * The 032 native `0x14+faceId` outbound encoding is retired (PC QQ renders it
 * as tofu): `renderOutbound`/`stripFaceMarks` strip marks and never emit
 * control characters. `encodeFaceMarks` remains as a strip-only compatibility
 * alias; `decodeFaceChars` is only for reading historical logs.
 */
import type { FaceCodec } from "@roost/sdk";
import { renderSystemFaceMark, stripFaceMarks } from "@roost/face-markup";
import { faceNameById } from "./table.js";

/**
 * Legacy wire prefix of the retired native face encoding (`0x14 + faceId`).
 * Kept only so tests/integrations can assert it never appears on outbound.
 */
export const QQ_FACE_ENCODE_PREFIX = 0x14;

const ENCODED_FACE_RE = /\u0014([\s\S])/g;

/** Remove all canonical face markup (system, sticker, bare, tails) without encoding. */
export function stripAllFaceMarks(input: { text: string }): string {
  const stripped = stripFaceMarks(input);
  if (typeof stripped !== "string" || stripped.length === 0) return "";
  return stripped.replace(/【表情[^】]*】?/g, "");
}

/**
 * Legacy alias for `stripAllFaceMarks`: canonical marks are stripped and NO
 * `0x14` pair is ever produced (the 032 native encoding is retired).
 */
export function encodeFaceMarks(input: { text: string }): string {
  return stripAllFaceMarks(input);
}

/**
 * Decode legacy `0x14 + faceId` wire pairs back into canonical markup (for
 * reading old logs/tests only — outbound never emits them). Unknown ids keep
 * the original pair (never lose body text).
 */
export function decodeFaceChars(input: { text: string }): string {
  if (typeof input.text !== "string" || !input.text.includes("\u0014")) {
    return typeof input.text === "string" ? input.text : "";
  }
  return input.text.replace(ENCODED_FACE_RE, (whole, ch: string) => {
    const name = faceNameById({ id: ch.charCodeAt(0) });
    return name === undefined ? whole : renderSystemFaceMark({ name });
  });
}

/**
 * QQ face codec: plain-text outbound strips face marks (no native control
 * characters). Face images are an adapter capability (`@roost/qq-media`), not
 * a codec encoding.
 */
export const qqFaceCodec: FaceCodec = {
  platform: "qq-official",
  supportsNativeFaces: false,
  markdownSafe: false,
  renderOutbound: (text: string): string => stripAllFaceMarks({ text }),
  stripFaceMarks: (text: string): string => stripAllFaceMarks({ text }),
};
