// SPDX-License-Identifier: MPL-2.0
/**
 * Output pipeline helpers: Markdown -> plain text downgrade, length-bounded
 * splitting that preserves every character, truncation and secret redaction.
 */
import type { Message } from "@roost/sdk";
import { scanFaceMarkRanges } from "@roost/face-markup";
const PLACEHOLDER_START = "\uE000";
const PLACEHOLDER_END = "\uE001";
const TRUNCATE_MARKER = "\n…（内容过长，已截断）";
const SENTENCE_END = "。！？.!?;；";
const CLOSING_CHARS = "”’」』）)]}\"'";
function formatImage(input: { alt: string; url: string }): string {
  if (input.alt.length > 0) return `${input.alt} (${input.url})`;
  return `(${input.url})`;
}
function formatLink(input: { label: string; url: string }): string {
  return `${input.label} (${input.url})`;
}
class InlineConverter {
  private stash: string[] = [];
  private text = "";
  convert(input: { line: string }): string {
    this.stash = [];
    this.text = input.line;
    this.protectCodeSpans();
    this.protectEscapes();
    this.replaceSimple({ pattern: /<((?:https?|mailto):[^>\s]+)>/gi, replacement: "$1" });
    this.replaceImages();
    this.replaceLinks();
    this.stripHtml();
    this.replaceEmphasis();
    return this.restore();
  }
  private keep(input: { value: string }): string {
    this.stash.push(input.value);
    return `${PLACEHOLDER_START}${this.stash.length - 1}${PLACEHOLDER_END}`;
  }
  private stripCodePadding(input: { code: string }): string {
    const code = input.code;
    if (code.length < 2) return code;
    if (!code.startsWith(" ") || !code.endsWith(" ")) return code;
    if (code.trim().length === 0) return code;
    return code.slice(1, -1);
  }
  private replaceMatches(input: { pattern: RegExp; produce: (match: RegExpExecArray) => string }): void {
    const pattern = input.pattern;
    let result = "";
    let last = 0;
    let match = pattern.exec(this.text);
    while (match) {
      result += this.text.slice(last, match.index);
      result += input.produce(match);
      last = match.index + match[0].length;
      match = pattern.exec(this.text);
    }
    this.text = result + this.text.slice(last);
  }
  private replaceSimple(input: { pattern: RegExp; replacement: string }): void {
    this.text = this.text.replace(input.pattern, input.replacement);
  }
  private protectCodeSpans(): void {
    this.replaceMatches({
      pattern: /(`+)([^`\n]*?)\1/g,
      produce: (match) => this.keep({ value: this.stripCodePadding({ code: match[2] ?? "" }) }),
    });
  }
  private protectEscapes(): void {
    this.replaceMatches({
      pattern: /\\([\\`*_{}\[\]()#+\-.!>~|])/g,
      produce: (match) => this.keep({ value: match[1] ?? "" }),
    });
  }
  private replaceImages(): void {
    this.replaceMatches({
      pattern: /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
      produce: (match) => formatImage({ alt: match[1] ?? "", url: match[2] ?? "" }),
    });
  }
  private replaceLinks(): void {
    this.replaceMatches({
      pattern: /\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g,
      produce: (match) => formatLink({ label: match[1] ?? "", url: match[2] ?? "" }),
    });
  }
  private stripHtml(): void {
    this.replaceSimple({ pattern: /<!--[\s\S]*?-->/g, replacement: "" });
    this.replaceSimple({ pattern: /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s[^<>]*)?\/?>/g, replacement: "" });
  }
  private replaceEmphasis(): void {
    this.replaceSimple({ pattern: /\*\*\*([^*\n]+)\*\*\*/g, replacement: "$1" });
    this.replaceSimple({ pattern: /\*\*([^*\n]+)\*\*/g, replacement: "$1" });
    this.replaceSimple({ pattern: /__((?:(?!__).)+?)__/g, replacement: "$1" });
    this.replaceSimple({ pattern: /\*([^\s*](?:[^*\n]*[^\s*])?)\*/g, replacement: "$1" });
    this.replaceSimple({ pattern: /(?<![\w])_([^\s_](?:[^_\n]*[^\s_])?)_(?![\w])/g, replacement: "$1" });
    this.replaceSimple({ pattern: /~~([^\n~]+)~~/g, replacement: "$1" });
  }
  private restore(): string {
    const pattern = new RegExp(`${PLACEHOLDER_START}(\\d+)${PLACEHOLDER_END}`, "g");
    let result = "";
    let last = 0;
    let match = pattern.exec(this.text);
    while (match) {
      result += this.text.slice(last, match.index);
      result += this.stash[Number(match[1])] ?? "";
      last = match.index + match[0].length;
      match = pattern.exec(this.text);
    }
    return result + this.text.slice(last);
  }
}
function isTableDelimiter(input: { line: string }): boolean {
  const trimmed = input.line.trim();
  if (!trimmed.includes("|")) return false;
  if (!trimmed.includes("-")) return false;
  return /^\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?$/.test(trimmed);
}
function splitTableCells(input: { line: string }): string[] {
  let trimmed = input.line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  const parts = trimmed.split(/(?<!\\)\|/);
  const cells: string[] = [];
  for (const part of parts) cells.push(part.trim().replace(/\\\|/g, "|"));
  return cells;
}
function stripQuotePrefixes(input: { line: string }): string {
  let content = input.line;
  while (/^\s{0,3}>\s?/.test(content)) content = content.replace(/^\s{0,3}>\s?/, "");
  return content;
}
function isThematicBreak(input: { line: string }): boolean {
  return /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(input.line);
}
function isIndentedCode(input: { line: string }): boolean {
  return /^(?: {4}|\t)/.test(input.line);
}
function matchHeading(input: { line: string }): string | undefined {
  const heading = /^\s{0,3}(#{1,6})(?:\s+|$)(.*)$/.exec(input.line);
  if (!heading) return undefined;
  return heading[2]!.replace(/\s+#+\s*$/, "").trim();
}
function isSetextStart(input: { content: string; nextLine: string | undefined }): boolean {
  if (input.nextLine === undefined) return false;
  if (input.content.trim().length === 0) return false;
  if (!/^\s{0,3}(?:=+|-+)\s*$/.test(input.nextLine)) return false;
  const candidate = input.content.trim();
  return !/^(\s{0,3}(?:#{1,6}\s|>|[-+*]\s|\d+[.)]\s)|```|~~~)/.test(candidate);
}
class PlainTextDocument {
  private readonly lines: string[];
  private readonly out: string[] = [];
  private readonly inline = new InlineConverter();
  private fence: { char: string; length: number } | undefined;
  constructor(input: { markdown: string }) {
    this.lines = input.markdown.split("\n");
  }
  run(): string {
    let index = 0;
    while (index < this.lines.length) index = this.processLine({ index });
    return this.out.join("\n");
  }
  private processLine(input: { index: number }): number {
    const line = this.lines[input.index]!;
    if (this.fence) {
      this.handleFencedLine({ line });
      return input.index + 1;
    }
    if (this.tryOpenFence({ line })) return input.index + 1;
    if (this.isTableStart({ line, index: input.index })) return this.consumeTable({ index: input.index });
    return this.processBlockLine({ index: input.index, content: stripQuotePrefixes({ line }) });
  }
  private handleFencedLine(input: { line: string }): void {
    if (this.isClosingFence({ line: input.line })) {
      this.fence = undefined;
      return;
    }
    this.out.push(input.line);
  }
  private isClosingFence(input: { line: string }): boolean {
    if (!this.fence) return false;
    const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(input.line);
    if (!close) return false;
    if (close[1]![0] !== this.fence.char) return false;
    return close[1]!.length >= this.fence.length;
  }
  private tryOpenFence(input: { line: string }): boolean {
    const open = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(input.line);
    if (!open) return false;
    if (open[1]![0] === "`" && open[2]!.includes("`")) return false;
    this.fence = { char: open[1]![0]!, length: open[1]!.length };
    return true;
  }
  private isTableStart(input: { line: string; index: number }): boolean {
    if (!input.line.includes("|")) return false;
    if (input.index + 1 >= this.lines.length) return false;
    return isTableDelimiter({ line: this.lines[input.index + 1]! });
  }
  private isTableRow(input: { index: number }): boolean {
    if (input.index >= this.lines.length) return false;
    const line = this.lines[input.index]!;
    if (!line.includes("|")) return false;
    return line.trim().length > 0;
  }
  private consumeTable(input: { index: number }): number {
    this.out.push(this.convertTableRow({ line: this.lines[input.index]! }));
    let cursor = input.index + 2;
    while (this.isTableRow({ index: cursor })) {
      this.out.push(this.convertTableRow({ line: this.lines[cursor]! }));
      cursor += 1;
    }
    return cursor;
  }
  private convertTableRow(input: { line: string }): string {
    const cells = splitTableCells({ line: input.line });
    const converted: string[] = [];
    for (const cell of cells) converted.push(this.inline.convert({ line: cell }));
    return converted.join(" | ");
  }
  private processBlockLine(input: { index: number; content: string }): number {
    const block = this.convertBlock({ content: input.content, nextLine: this.lines[input.index + 1] });
    if (block.output !== undefined) this.out.push(block.output);
    return block.skipNext ? input.index + 2 : input.index + 1;
  }
  private convertBlock(input: {
    content: string;
    nextLine: string | undefined;
  }): { output?: string; skipNext?: boolean } {
    if (isSetextStart({ content: input.content, nextLine: input.nextLine })) {
      return { output: this.inline.convert({ line: input.content.trim() }), skipNext: true };
    }
    if (isThematicBreak({ line: input.content })) return {};
    const heading = matchHeading({ line: input.content });
    if (heading !== undefined) return { output: this.inline.convert({ line: heading }) };
    if (isIndentedCode({ line: input.content })) return { output: input.content };
    const list = this.convertListLine({ content: input.content });
    if (list !== undefined) return { output: list };
    return { output: this.inline.convert({ line: input.content }) };
  }
  private convertListLine(input: { content: string }): string | undefined {
    const unordered = /^(\s*)([-+*])\s+(.*)$/.exec(input.content);
    if (unordered) return `${unordered[1]!}- ${this.inline.convert({ line: unordered[3]! })}`;
    const ordered = /^(\s*)(\d{1,9})[.)]\s+(.*)$/.exec(input.content);
    if (ordered) return `${ordered[1]!}${ordered[2]!}. ${this.inline.convert({ line: ordered[3]! })}`;
    return undefined;
  }
}
/**
 * Downgrade Markdown to readable plain text. Fenced code blocks are emitted
 * verbatim without fence lines; inline constructs outside code are converted
 * without regexes that could corrupt code contents. Plain text is unchanged.
 */
export function toPlainText(markdown: string): string {
  if (typeof markdown !== "string") return "";
  if (markdown.length === 0) return "";
  return new PlainTextDocument({ markdown }).run();
}
class FenceScanner {
  private readonly text: string;
  private readonly ranges: Array<[number, number]> = [];
  private open: { char: string; length: number; start: number } | undefined;
  private offset = 0;
  constructor(input: { text: string }) {
    this.text = input.text;
  }
  scan(): Array<[number, number]> {
    while (this.offset < this.text.length) this.readLine();
    if (this.open) this.ranges.push([this.open.start, this.text.length]);
    return this.ranges;
  }
  private readLine(): void {
    const newline = this.text.indexOf("\n", this.offset);
    const end = newline === -1 ? this.text.length : newline;
    const next = newline === -1 ? this.text.length : newline + 1;
    const line = this.text.slice(this.offset, end);
    if (this.open) this.maybeClose({ line, next });
    else this.maybeOpen({ line });
    this.offset = next;
  }
  private maybeOpen(input: { line: string }): void {
    const match = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(input.line);
    if (!match) return;
    if (match[1]![0] === "`" && match[2]!.includes("`")) return;
    this.open = { char: match[1]![0]!, length: match[1]!.length, start: this.offset };
  }
  private maybeClose(input: { line: string; next: number }): void {
    if (!this.open) return;
    const close = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(input.line);
    if (!close) return;
    if (close[1]![0] !== this.open.char) return;
    if (close[1]!.length < this.open.length) return;
    this.ranges.push([this.open.start, input.next]);
    this.open = undefined;
  }
}
function isProtected(input: { cut: number; ranges: ReadonlyArray<[number, number]> }): boolean {
  return input.ranges.some((range) => input.cut > range[0] && input.cut < range[1]);
}
function isHighSurrogate(input: { code: number }): boolean {
  return input.code >= 0xd800 && input.code <= 0xdbff;
}
function isLowSurrogate(input: { code: number }): boolean {
  return input.code >= 0xdc00 && input.code <= 0xdfff;
}
function splitsSurrogate(input: { text: string; index: number }): boolean {
  const before = input.text.charCodeAt(input.index - 1);
  const after = input.text.charCodeAt(input.index);
  return isHighSurrogate({ code: before }) && isLowSurrogate({ code: after });
}
function splitsCrlf(input: { text: string; index: number }): boolean {
  return input.text[input.index - 1] === "\r" && input.text[input.index] === "\n";
}
function normalizeLimit(input: { value: number; fallback: number }): number {
  if (!Number.isFinite(input.value)) return input.fallback;
  const normalized = Math.floor(input.value);
  return normalized >= 1 ? normalized : input.fallback;
}
class ReplySplitter {
  private readonly limit: number;
  private readonly chunks: string[] = [];
  private rest = "";
  private ranges: Array<[number, number]> = [];
  private faceRanges: Array<[number, number]> = [];
  constructor(input: { limit: number }) {
    this.limit = input.limit;
  }
  split(input: { text: string }): string[] {
    if (input.text.length <= this.limit) return [input.text];
    this.rest = input.text;
    while (this.rest.length > this.limit) this.takeChunk();
    if (this.rest.length > 0) this.chunks.push(this.rest);
    return this.chunks;
  }
  private takeChunk(): void {
    this.ranges = new FenceScanner({ text: this.rest }).scan();
    this.faceRanges = scanFaceMarkRanges({ text: this.rest });
    let cut = this.chooseCut();
    if (cut <= 0) cut = this.hardCut();
    if (cut <= 0 || cut > this.rest.length) cut = Math.min(this.rest.length, this.limit);
    this.chunks.push(this.rest.slice(0, cut));
    this.rest = this.rest.slice(cut);
  }
  private splitsFaceMark(input: { cut: number }): boolean {
    return this.faceRanges.some((range) => input.cut > range[0] && input.cut < range[1]);
  }
  private adjustCut(input: { cut: number }): number {
    if (input.cut <= 0 || input.cut >= this.rest.length) return 0;
    let result = input.cut;
    if (splitsSurrogate({ text: this.rest, index: result })) result -= 1;
    if (splitsCrlf({ text: this.rest, index: result })) result -= 1;
    return result > 0 ? result : 0;
  }
  private candidate(input: { cut: number }): number {
    if (input.cut <= 0) return 0;
    if (input.cut > this.limit) return 0;
    const adjusted = this.adjustCut({ cut: input.cut });
    if (adjusted <= 0) return 0;
    if (adjusted > this.limit) return 0;
    if (isProtected({ cut: adjusted, ranges: this.ranges })) return 0;
    if (this.splitsFaceMark({ cut: adjusted })) return 0;
    return adjusted;
  }
  private paragraphCut(): number {
    const prefix = this.rest.slice(0, this.limit);
    const pattern = /\r?\n[ \t]*\r?\n/g;
    let best = 0;
    for (const match of prefix.matchAll(pattern)) {
      const cut = this.candidate({ cut: (match.index ?? 0) + match[0].length });
      if (cut > best) best = cut;
    }
    return best;
  }
  private newlineCut(): number {
    const index = this.rest.slice(0, this.limit).lastIndexOf("\n");
    if (index < 0) return 0;
    return this.candidate({ cut: index + 1 });
  }
  private sentenceCut(): number {
    const prefix = this.rest.slice(0, this.limit);
    let found = -1;
    for (let index = prefix.length - 1; index >= 0; index -= 1) {
      if (SENTENCE_END.includes(prefix[index]!)) {
        found = index;
        break;
      }
    }
    if (found < 0) return 0;
    let cut = found + 1;
    while (cut < this.limit && CLOSING_CHARS.includes(this.rest[cut]!)) cut += 1;
    return this.candidate({ cut });
  }
  private spaceCut(): number {
    const prefix = this.rest.slice(0, this.limit);
    let found = -1;
    for (let index = prefix.length - 1; index >= 0; index -= 1) {
      const char = prefix[index]!;
      if (char === " " || char === "\t") {
        found = index;
        break;
      }
    }
    if (found < 0) return 0;
    return this.candidate({ cut: found + 1 });
  }
  private chooseCut(): number {
    const paragraph = this.paragraphCut();
    if (paragraph > 0) return paragraph;
    const newline = this.newlineCut();
    if (newline > 0) return newline;
    const sentence = this.sentenceCut();
    if (sentence > 0) return sentence;
    const space = this.spaceCut();
    if (space > 0) return space;
    return 0;
  }
  private adjustHardSurrogate(input: { cut: number }): number {
    if (input.cut >= this.rest.length) return input.cut;
    if (!splitsSurrogate({ text: this.rest, index: input.cut })) return input.cut;
    if (input.cut > 1) return input.cut - 1;
    return Math.min(this.rest.length, input.cut + 1);
  }
  private adjustHardFaceMark(input: { cut: number }): number {
    const range = this.faceRanges.find((r) => input.cut > r[0] && input.cut < r[1]);
    if (range === undefined) return input.cut;
    if (range[0] > 0) return range[0];
    return Math.min(range[1], this.rest.length);
  }
  private hardCut(): number {
    let cut = Math.min(this.limit, this.rest.length);
    if (cut <= 0) return 1;
    cut = this.adjustHardSurrogate({ cut });
    if (splitsCrlf({ text: this.rest, index: cut }) && cut > 1) cut -= 1;
    return this.adjustHardFaceMark({ cut });
  }
}
/**
 * Split a reply into chunks of at most `maxLen` code units. Boundaries prefer
 * paragraph breaks, newlines, sentence punctuation and spaces (never inside a
 * fenced code block when a valid boundary exists); overlong segments are hard
 * split without splitting surrogate pairs. `chunks.join("") === text`.
 */
export function splitReply(text: string, maxLen: number): string[] {
  if (typeof text !== "string") return [];
  if (text.length === 0) return [];
  return new ReplySplitter({ limit: normalizeLimit({ value: maxLen, fallback: 1 }) }).split({ text });
}
function safeSlice(input: { text: string; limit: number }): string {
  let cut = input.limit;
  if (cut <= 0) return "";
  if (splitsSurrogate({ text: input.text, index: cut })) cut -= 1;
  if (cut <= 0) return "";
  const faceRange = scanFaceMarkRanges({ text: input.text }).find((range) => cut > range[0] && cut < range[1]);
  if (faceRange !== undefined) cut = faceRange[0];
  if (cut <= 0) return "";
  return input.text.slice(0, cut);
}
/** Truncate to at most `maxChars` code units and append a marker when cut. */
export function truncateReply(text: string, maxChars: number): string {
  const limit = normalizeLimit({ value: maxChars, fallback: 10000 });
  if (text.length <= limit) return text;
  if (limit <= TRUNCATE_MARKER.length) return safeSlice({ text, limit });
  return `${safeSlice({ text, limit: limit - TRUNCATE_MARKER.length })}${TRUNCATE_MARKER}`;
}
/** Replace lone UTF-16 surrogate code units with U+FFFD without touching valid pairs. */
export function replaceLoneSurrogates(text: string): string {
  if (typeof text !== "string" || text.length === 0) return "";
  let out = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (isHighSurrogate({ code })) {
      const next = text.charCodeAt(index + 1);
      if (isLowSurrogate({ code: next })) {
        out += text.slice(index, index + 2);
        index += 1;
      } else {
        out += "\uFFFD";
      }
    } else if (isLowSurrogate({ code })) {
      out += "\uFFFD";
    } else {
      out += text[index];
    }
  }
  return out;
}
/** Truncate to at most `maxChars` Unicode code points; never splits surrogate pairs. */
export function truncateCodePoints(text: string, maxChars: number): string {
  const limit = normalizeLimit({ value: maxChars, fallback: 1 });
  const safe = replaceLoneSurrogates(text);
  if (safe.length <= limit) return safe;
  let count = 0;
  let index = 0;
  while (index < safe.length && count < limit) {
    const code = safe.codePointAt(index) ?? 0;
    index += code > 0xffff ? 2 : 1;
    count += 1;
  }
  return safe.slice(0, index);
}
/** Redact configured secrets and common credential shapes from text. */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length === 0) continue;
    out = out.split(secret).join("***");
  }
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer ***");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "sk-***");
  out = out.replace(/\b(api[_-]?key|apikey|token|secret|password|authorization)\s*[:=]\s*[^\s,;]+/gi, "$1=***");
  return out;
}
export interface ReplyMessageInput {
  source: Message;
  botId: string;
  text: string;
  quote: boolean;
  id: string;
  timestamp: number;
}
export function buildReplyMessage(input: ReplyMessageInput): Message {
  const segments: Message["segments"] = [];
  if (input.quote && input.source.id) segments.push({ type: "reply", messageId: input.source.id });
  segments.push({ type: "text", text: input.text });
  return {
    id: input.id,
    platform: input.source.platform,
    botId: input.botId,
    channel: { ...input.source.channel },
    sender: { id: input.botId || "bot", role: "owner" },
    segments,
    timestamp: input.timestamp,
  };
}
