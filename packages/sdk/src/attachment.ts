// SPDX-License-Identifier: MPL-2.0
/**
 * Task 044 contracts: multimodal `ChatMessage.parts` (augmented on `./ai.js`; string
 * `content` behavior unchanged, providers never silently drop images) and inbound
 * attachments (`MessageAttachment` + `attachments.resolve@1`; in-memory only,
 * history/logs keep text placeholders, R-006 fail-closed; see README).
 */
export interface ChatTextPart { type: "text"; text: string }
export interface ChatImagePart { type: "image_url"; imageUrl: { url: string }; alt?: string }
export type ChatContentPart = ChatTextPart | ChatImagePart;
/** Vision-off fallback placeholder (never silent drop, R-006). */
export const DEFAULT_IMAGE_PART_PLACEHOLDER = "[图片]（当前模型不具备视觉能力，未显示该图片）";
declare module "./ai.js" { interface ChatMessage { parts?: readonly ChatContentPart[] } }
export type AttachmentKind = "image" | "voice" | "video" | "file" | "other";
/** Normalized inbound attachment; `url` present only after URL security validation. */
export interface MessageAttachment { kind: AttachmentKind; contentType: string; filename: string; size: number; width?: number; height?: number; url?: string }
/** One attachment resolution outcome (in-memory; never the filesystem). */
export type AttachmentContent =
  | { status: "ok"; kind: "image"; mimeType: string; dataUrl: string; bytes: number; ref?: string }
  | { status: "ok"; kind: "file-text"; text: string; truncated: boolean; mimeType: string; ref?: string }
  | { status: "unsupported"; kind: AttachmentKind; reason: string };
/** `attachments.resolve@1`: platform-provided bounded resolver; expected failures return `undefined`, never throw. */
export interface AttachmentResolveService { resolve(input: { attachment: MessageAttachment; messageId: string; signal?: AbortSignal }): Promise<AttachmentContent | undefined> }
