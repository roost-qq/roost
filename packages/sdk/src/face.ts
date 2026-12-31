// SPDX-License-Identifier: MPL-2.0
/**
 * Platform-neutral face (emoji) contracts: normalized face segments, the
 * canonical model-visible markup and the codec contract each platform
 * adapter may implement. No platform code table or wire encoding lives here.
 */
import type { ProviderData } from "./modality.js";

/** Semantic class of an inbound face segment (id spaces differ per kind). */
export type FaceKind = "system" | "sticker" | "unknown";

/**
 * Normalized `face` segment fields. Segment stays index-signature compatible
 * with `Segment`; existing Message/Segment signatures are unchanged.
 */
export interface NormalizedFaceSegment {
  type: "face";
  /** Semantic class resolved by the platform adapter (never guessed by core). */
  kind?: FaceKind;
  /** Authoritative display name from the platform (ext payload or code table). */
  name?: string;
  /** Canonical model-visible text for this segment, ready for extraction. */
  display?: string;
  /** Raw platform fields preserved for traceability; never interpreted by core. */
  faceType?: string | number;
  faceId?: string;
  ext?: string;
  /** Opaque provider extension payload (transcripts, capability hints); core ignores it. */
  providerData?: ProviderData;
  [key: string]: unknown;
}

/**
 * Canonical model-visible markup (platform-neutral). System faces can be
 * learned and echoed back by the model; sticker marks are context-only.
 */
export const CANONICAL_FACE_MARKS = {
  systemOpen: "【表情: ",
  systemClose: "】",
  systemBare: "【表情】",
  stickerOpen: "[表情包: ",
  stickerClose: "]",
  stickerBare: "[表情包]",
  unknownFace: "[表情]",
} as const;

/**
 * Platform face codec contract. Adapters implement (or inject) one per
 * platform; the core never references platform code tables or wire encodings.
 * All members are pure functions; no global registry exists.
 *
 * Evolution note (033): this contract is the face-specific instance of a
 * future generic content codec (`ContentCodec`) with capability negotiation —
 * adapters emit structured segments, the core never hard-codes pure-text
 * assembly, and unknown segment types are safely ignored rather than fatal.
 * The interface shape (not the name) is the stable part.
 */
export interface FaceCodec {
  /** Platform identifier the codec belongs to (informational). */
  readonly platform: string;
  /** Whether the platform renders native face codes in plain-text messages. */
  readonly supportsNativeFaces: boolean;
  /** Whether markdown/native-face output survives a markdown channel. */
  readonly markdownSafe: boolean;
  /** Canonical markup text -> platform payload text (encode or drop). */
  renderOutbound(text: string): string;
  /** Remove all canonical face markup without encoding anything. */
  stripFaceMarks(text: string): string;
}
