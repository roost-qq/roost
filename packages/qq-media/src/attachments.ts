// SPDX-License-Identifier: MPL-2.0
/**
 * Task 044 (moved from adapter-qq-official): official QQ event `attachments[]`
 * normalization into `MessageAttachment` metadata (image/voice/video/file/other)
 * with security-validated https URLs only, bounded filenames/sizes/dimensions
 * and bounded readable placeholders. Pure helpers over SDK types only
 * (R-006 fail-closed); downloads happen lazily via `attachments.resolve@1`.
 */
import type { MessageAttachment } from "@roost/sdk";

/** Default hosts the official QQ backend serves inbound media from. */
export const DEFAULT_ATTACHMENT_HOSTS: readonly string[] = ["multimedia.nt.qq.com.cn"];
export const ATTACHMENT_MAX_COUNT = 8;
const ATTACHMENT_URL_MAX_LENGTH = 2048;
const ATTACHMENT_FIELD_MAX_LENGTH = 64;

/** Non-negative bounded integer from untrusted event data (0 when invalid). */
function isBoundedCount(value: unknown): value is number {
  if (typeof value !== "number") return false;
  return Number.isSafeInteger(value) && value > 0;
}

function attachmentDimension(value: unknown): number | undefined {
  if (!isBoundedCount(value)) return undefined;
  return Math.min(value, 1_000_000);
}

/**
 * Bounded, path-free, control-free display filename: separators and
 * whitespace are collapsed so a filename can never smuggle markup, line
 * breaks or traversal shape into placeholders or logs (untrusted data).
 */
export function sanitizeAttachmentFilename(value: unknown): string {
  if (typeof value !== "string") return "";
  const cleaned = value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\uFEFF]/g, "")
    .replace(/[\\/\s]+/g, " ")
    .trim();
  return [...cleaned].slice(0, ATTACHMENT_FIELD_MAX_LENGTH).join("");
}

function attachmentKindOf(contentType: string): MessageAttachment["kind"] {
  if (contentType === "voice") return "voice";
  if (contentType.startsWith("image/")) return "image";
  if (contentType.startsWith("video/")) return "video";
  if (contentType === "file") return "file";
  return "other";
}

function hostAllowed(input: { host: string; allowlist: readonly string[] }): boolean {
  return input.allowlist.some((allowed) => input.host === allowed || input.host.endsWith(`.${allowed}`));
}

function isPlausibleUrlString(url: unknown): url is string {
  if (typeof url !== "string") return false;
  if (url.length === 0) return false;
  return url.length <= ATTACHMENT_URL_MAX_LENGTH;
}

function urlShapeAllowed(parsed: URL): boolean {
  if (parsed.protocol !== "https:") return false;
  if (parsed.username.length > 0 || parsed.password.length > 0) return false;
  if (parsed.port.length > 0) return false;
  return true;
}

/**
 * Security-validated https download URL for an attachment: https only, no
 * credentials, no non-default port and host on the merged allowlist. Every
 * other shape (http, file:, data:, userinfo, exotic ports, foreign hosts)
 * yields `undefined` — the raw URL is never kept (R-006 fail-closed).
 */
export function validateAttachmentUrl(input: { url: unknown; allowlist: readonly string[] }): string | undefined {
  if (!isPlausibleUrlString(input.url)) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(input.url);
  } catch {
    return undefined;
  }
  if (!urlShapeAllowed(parsed)) return undefined;
  const host = parsed.hostname.toLowerCase();
  if (host.length === 0) return undefined;
  if (!hostAllowed({ host, allowlist: input.allowlist })) return undefined;
  return parsed.toString();
}

export interface ParseAttachmentsInput {
  list: unknown;
  /** Extra allowlist hosts on top of `DEFAULT_ATTACHMENT_HOSTS`. */
  extraHosts?: readonly string[];
}

function mergedAttachmentAllowlist(extraHosts?: readonly string[]): string[] {
  const extras = Array.isArray(extraHosts) ? extraHosts : [];
  return [...DEFAULT_ATTACHMENT_HOSTS, ...extras].map((host) => String(host).toLowerCase()).filter((host) => host.length > 0);
}

function attachmentFromEntry(record: Record<string, unknown>, allowlist: readonly string[]): MessageAttachment | undefined {
  const contentType = typeof record.content_type === "string" ? record.content_type.toLowerCase().trim() : "";
  if (contentType.length === 0) return undefined;
  if (contentType.length > 128) return undefined;
  const attachment: MessageAttachment = {
    kind: attachmentKindOf(contentType),
    contentType,
    filename: sanitizeAttachmentFilename(record.filename),
    size: attachmentDimension(record.size) ?? 0,
  };
  const width = attachmentDimension(record.width);
  const height = attachmentDimension(record.height);
  if (width !== undefined) attachment.width = width;
  if (height !== undefined) attachment.height = height;
  const url = validateAttachmentUrl({ url: record.url, allowlist });
  if (url !== undefined) attachment.url = url;
  return attachment;
}

/**
 * Normalize official event `attachments[]` (field shapes verified against
 * the legacy line `parseAttachments`): kind from `content_type`, bounded
 * filename/size/dimensions and only security-validated URLs. Malformed
 * entries are skipped; the list is capped at `ATTACHMENT_MAX_COUNT` with a
 * bounded sanitized marker logged by the caller.
 */
export function parseAttachments(input: ParseAttachmentsInput): MessageAttachment[] {
  const allowlist = mergedAttachmentAllowlist(input.extraHosts);
  const out: MessageAttachment[] = [];
  const list = Array.isArray(input.list) ? input.list : [];
  for (const raw of list) {
    if (out.length >= ATTACHMENT_MAX_COUNT) break;
    if (typeof raw !== "object" || raw === null) continue;
    const attachment = attachmentFromEntry(raw as Record<string, unknown>, allowlist);
    if (attachment !== undefined) out.push(attachment);
  }
  return out;
}

const KIND_PLACEHOLDER_LABELS: Record<MessageAttachment["kind"], (filename: string) => string> = {
  image: (filename) => (filename.length > 0 ? `[图片: ${filename}]` : "[图片]"),
  file: (filename) => (filename.length > 0 ? `[文件: ${filename}]` : "[文件]"),
  voice: () => "[语音]",
  video: () => "[视频]",
  other: (filename) => (filename.length > 0 ? `[附件: ${filename}]` : "[附件]"),
};

/** Bounded model/history-visible placeholder for one normalized attachment. */
export function attachmentPlaceholder(attachment: MessageAttachment): string {
  return KIND_PLACEHOLDER_LABELS[attachment.kind](attachment.filename);
}
