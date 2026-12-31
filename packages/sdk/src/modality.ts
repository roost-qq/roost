// SPDX-License-Identifier: MPL-2.0
/**
 * Reserved input/output extension surface (task §1.9): 0.1 only carries text
 * chat, but contracts must not assume text-only chat. This is a type-level
 * reservation only — no multimodal behavior is implemented here. Future
 * inputs (ASR transcripts, structured readings, events) attach through these
 * optional, index-signature-compatible fields without changing core types;
 * the core reads them defensively and treats them as opaque.
 */

/** Input modality of a unified message; "text" is the current default. */
export type MessageModality = "text" | "audio" | "image" | "file" | "sensor" | "event" | (string & {});

/** Finer input classification inside a modality; "text" is the current default. */
export type MessageInputKind =
  | "text"
  | "asr-transcript"
  | "ocr-text"
  | "face-markup"
  | "command"
  | "sensor-reading"
  | "platform-event"
  | (string & {});

/** Reserved modality values (open set; unknown values must degrade safely). */
export const MESSAGE_MODALITIES: readonly string[] = ["text", "audio", "image", "file", "sensor", "event"];
/** 0.1 default modality for every unified message. */
export const DEFAULT_MESSAGE_MODALITY: MessageModality = "text";
/** 0.1 default input classification. */
export const DEFAULT_MESSAGE_INPUT_KIND: MessageInputKind = "text";

/**
 * Provider-specific extension payload for messages/segments (opaque to the
 * core): adapters/modules may attach transcripts, structured readings,
 * trust levels, capability hints etc. Core code must never require it and
 * must ignore unknown entries.
 */
export interface ProviderData {
  [key: string]: unknown;
}

/**
 * Reserved source-description shape for future inputs: adapters may attach
 * these optional fields to unified messages (index-signature compatible) so
 * the model-facing source context and future routing can distinguish
 * modalities without another core-type change.
 */
export interface MessageSourceDescription {
  modality?: MessageModality;
  inputKind?: MessageInputKind;
  providerData?: ProviderData;
  [key: string]: unknown;
}
