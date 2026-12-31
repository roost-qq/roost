// SPDX-License-Identifier: MPL-2.0
/**
 * Zero-dependency parser for the scenario YAML subset:
 * mappings, lists, scalars, `|` block scalars and `#` comments.
 */
export class ScenarioParseError extends Error {
  readonly line: number;
  readonly source: string | undefined;

  constructor(reason: string, line: number, source?: string) {
    super(`${source ? `${source}:` : ""}${line}: ${reason}`);
    this.name = "ScenarioParseError";
    this.line = line;
    this.source = source;
  }
}

export interface ScenarioModuleEntry {
  module?: string;
  name?: string;
  config?: unknown;
}

export interface ScenarioMessageEvent {
  event: string;
  type: string;
  id?: string;
  content?: string;
  sender?: string;
  channel?: string;
  groupId?: string;
  timestamp?: number;
}

export interface ScenarioExpectedReply {
  segments?: Array<Record<string, unknown>>;
  channel?: string | Record<string, unknown>;
  sender?: string | Record<string, unknown>;
  [key: string]: unknown;
}

export interface ScenarioExpectation {
  replies?: ScenarioExpectedReply[];
  silent?: boolean;
}

export interface ScenarioGiven {
  platform?: string;
  sessionType?: string;
  appId?: string;
  modules?: Array<string | ScenarioModuleEntry>;
  [key: string]: unknown;
}

export interface ScenarioDocument {
  id: string;
  module?: string;
  title?: string;
  given?: ScenarioGiven;
  when?: ScenarioMessageEvent[];
  expect?: ScenarioExpectation;
  [key: string]: unknown;
}

interface ParsedLine {
  index: number;
  number: number;
  raw: string;
  indent: number;
  content: string;
}

interface TokenInput {
  text: string;
  line: number;
  source?: string;
}

interface TextInput {
  text: string;
}

interface EscapeInput {
  text: string;
  index: number;
  line: number;
  source?: string;
}

interface RestInput {
  rest: string;
  line: number;
  source?: string;
}

interface IndentInput {
  raw: string;
  line: number;
  source?: string;
}

interface MappingEntryInput {
  target: Record<string, unknown>;
  indent: number;
  content: string;
  line: number;
}

interface ValueAfterKeyInput {
  rest: string;
  indent: number;
  line: number;
}

interface MappingInput {
  indent: number;
  initial?: { content: string; number: number };
}

interface SequenceItemInput {
  line: ParsedLine;
  indent: number;
}

interface BlockScalarInput {
  parentIndent: number;
  chomp: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object") return false;
  if (value === null) return false;
  return !Array.isArray(value);
}

function isListItem(input: TextInput): boolean {
  if (input.text === "-") return true;
  return input.text.startsWith("- ");
}

function leadingIndent(input: IndentInput): number {
  const match = /^[ \t]*/.exec(input.raw)?.[0] ?? "";
  if (match.includes("\t")) {
    throw new ScenarioParseError("tabs are not allowed for indentation", input.line, input.source);
  }
  return match.length;
}

function isSpaceChar(input: { ch: string }): boolean {
  if (input.ch === " ") return true;
  return input.ch === "\t";
}

function findCommentStart(input: TextInput): number {
  for (let i = 0; i < input.text.length; i += 1) {
    if (input.text[i] !== "#") continue;
    if (i === 0) return i;
    if (isSpaceChar({ ch: input.text[i - 1] ?? "" })) return i;
  }
  return -1;
}

function isQuoteChar(input: { ch: string }): boolean {
  if (input.ch === '"') return true;
  if (input.ch === "'") return true;
  return false;
}

function isColonSeparator(input: { text: string; index: number }): boolean {
  if (input.text[input.index] !== ":") return false;
  if (input.index === input.text.length - 1) return true;
  return isSpaceChar({ ch: input.text[input.index + 1] ?? "" });
}

function skipQuoted(input: { text: string; start: number }): number {
  const quote = input.text[input.start] ?? "";
  let i = input.start + 1;
  while (i < input.text.length) {
    const ch = input.text[i] ?? "";
    if (quote === '"') {
      if (ch === "\\") {
        i += 2;
        continue;
      }
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return input.text.length;
}

function findMappingColon(input: TextInput): number {
  let index = 0;
  while (index < input.text.length) {
    const ch = input.text[index] ?? "";
    if (isQuoteChar({ ch })) {
      index = skipQuoted({ text: input.text, start: index });
      continue;
    }
    if (isColonSeparator({ text: input.text, index })) return index;
    index += 1;
  }
  return -1;
}

function ensureOnlyComment(input: RestInput): void {
  const trimmed = input.rest.trim();
  if (trimmed === "") return;
  if (trimmed.startsWith("#")) return;
  throw new ScenarioParseError("unexpected characters after quoted string", input.line, input.source);
}

function decodeEscape(input: { next: string }): string {
  if (input.next === "n") return "\n";
  if (input.next === "r") return "\r";
  if (input.next === "t") return "\t";
  if (input.next === '"') return '"';
  if (input.next === "\\") return "\\";
  return input.next;
}

function readEscape(input: EscapeInput): { value: string; next: number } {
  const next = input.text[input.index + 1] ?? "";
  if (next !== "u") return { value: decodeEscape({ next }), next: input.index + 2 };
  const hex = input.text.slice(input.index + 2, input.index + 6);
  if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
    throw new ScenarioParseError("invalid unicode escape", input.line, input.source);
  }
  return { value: String.fromCharCode(parseInt(hex, 16)), next: input.index + 6 };
}

function parseDoubleQuoted(input: TokenInput): { value: string; rest: string } {
  let value = "";
  let i = 1;
  while (i < input.text.length) {
    const ch = input.text[i] ?? "";
    if (ch === '"') return { value, rest: input.text.slice(i + 1) };
    if (ch === "\\") {
      const escaped = readEscape({ text: input.text, index: i, line: input.line, source: input.source });
      value += escaped.value;
      i = escaped.next;
      continue;
    }
    value += ch;
    i += 1;
  }
  throw new ScenarioParseError("unterminated double-quoted string", input.line, input.source);
}

function parseSingleQuoted(input: TokenInput): { value: string; rest: string } {
  let value = "";
  let i = 1;
  while (i < input.text.length) {
    const ch = input.text[i] ?? "";
    if (ch === "'") {
      if (input.text[i + 1] === "'") {
        value += "'";
        i += 2;
        continue;
      }
      return { value, rest: input.text.slice(i + 1) };
    }
    value += ch;
    i += 1;
  }
  throw new ScenarioParseError("unterminated single-quoted string", input.line, input.source);
}

function parseQuotedScalar(input: TokenInput): string | undefined {
  if (input.text.startsWith('"')) {
    const parsed = parseDoubleQuoted(input);
    ensureOnlyComment({ rest: parsed.rest, line: input.line, source: input.source });
    return parsed.value;
  }
  if (input.text.startsWith("'")) {
    const parsed = parseSingleQuoted(input);
    ensureOnlyComment({ rest: parsed.rest, line: input.line, source: input.source });
    return parsed.value;
  }
  return undefined;
}

function isNullLiteral(input: TextInput): boolean {
  if (input.text === "null") return true;
  return input.text === "~";
}

function parsePlainScalar(input: TextInput): unknown {
  const commentAt = findCommentStart(input);
  const body = (commentAt === -1 ? input.text : input.text.slice(0, commentAt)).trim();
  if (body === "true") return true;
  if (body === "false") return false;
  if (body === "[]") return [];
  if (body === "{}") return {};
  if (isNullLiteral({ text: body })) return null;
  if (/^-?\d+(?:\.\d+)?$/.test(body)) return Number(body);
  return body;
}

function parseScalarToken(input: TokenInput): unknown {
  const trimmed = input.text.trim();
  const quoted = parseQuotedScalar({ text: trimmed, line: input.line, source: input.source });
  if (quoted !== undefined) return quoted;
  return parsePlainScalar({ text: trimmed });
}

function parseKey(input: TokenInput): string {
  const trimmed = input.text.trim();
  if (trimmed.startsWith('"')) {
    const parsed = parseDoubleQuoted({ text: trimmed, line: input.line, source: input.source });
    ensureOnlyComment({ rest: parsed.rest, line: input.line, source: input.source });
    return parsed.value;
  }
  if (trimmed.startsWith("'")) {
    const parsed = parseSingleQuoted({ text: trimmed, line: input.line, source: input.source });
    ensureOnlyComment({ rest: parsed.rest, line: input.line, source: input.source });
    return parsed.value;
  }
  if (trimmed.length === 0) {
    throw new ScenarioParseError("missing mapping key", input.line, input.source);
  }
  return trimmed;
}

function joinBlockLines(input: { lines: string[]; chomp: string }): string {
  if (input.chomp === "+") return `${input.lines.join("\n")}\n`;
  const trimmed = [...input.lines];
  while (trimmed.length > 0 && trimmed[trimmed.length - 1] === "") trimmed.pop();
  const text = trimmed.join("\n");
  if (input.chomp === "-") return text;
  return text.length > 0 ? `${text}\n` : "";
}

const MAX_YAML_DEPTH = 64;

class YamlParser {
  private index = 0;
  private depth = 0;
  private readonly lines: string[];
  private readonly source: string | undefined;

  constructor(input: { lines: string[]; source?: string }) {
    this.lines = input.lines;
    this.source = input.source;
  }

  parse(): unknown {
    const first = this.peek();
    if (!first) return {};
    const value = this.parseBlock({ indent: first.indent });
    const leftover = this.peek();
    if (leftover) throw this.error({ reason: "unexpected content", line: leftover.number });
    return value;
  }

  private error(input: { reason: string; line: number }): ScenarioParseError {
    return new ScenarioParseError(input.reason, input.line, this.source);
  }

  private peek(): ParsedLine | null {
    this.skipIgnorable();
    if (this.index >= this.lines.length) return null;
    return this.lineAt({ index: this.index });
  }

  private consume(): ParsedLine | null {
    const line = this.peek();
    if (line) this.index += 1;
    return line;
  }

  private isIgnorable(trimmed: string): boolean {
    if (trimmed === "") return true;
    return trimmed.startsWith("#");
  }

  private skipIgnorable(): void {
    while (this.index < this.lines.length) {
      const trimmed = (this.lines[this.index] ?? "").trim();
      if (!this.isIgnorable(trimmed)) break;
      this.index += 1;
    }
  }

  private lineAt(input: { index: number }): ParsedLine {
    const raw = this.lines[input.index] ?? "";
    const indent = leadingIndent({ raw, line: input.index + 1, source: this.source });
    return {
      index: input.index,
      number: input.index + 1,
      raw,
      indent,
      content: raw.slice(indent).trimEnd(),
    };
  }

  private parseBlock(input: { indent: number }): unknown {
    const line = this.peek();
    if (!line) return null;
    if (line.indent < input.indent) return null;
    if (line.indent > input.indent) throw this.error({ reason: "unexpected indentation", line: line.number });
    if (isListItem({ text: line.content })) return this.parseSequence({ indent: input.indent });
    return this.parseMapping({ indent: input.indent });
  }

  private currentLine(fallback: number): number {
    const line = this.peek();
    if (line) return line.number;
    return fallback;
  }

  private enterContainer(line: number): void {
    if (this.depth >= MAX_YAML_DEPTH) {
      throw this.error({ reason: `maximum nesting depth exceeded (${MAX_YAML_DEPTH})`, line });
    }
    this.depth += 1;
  }

  private leaveContainer(): void {
    this.depth -= 1;
  }

  private parseMapping(input: MappingInput): Record<string, unknown> {
    const startLine = input.initial ? input.initial.number : this.currentLine(1);
    this.enterContainer(startLine);
    try {
      return this.parseMappingBody(input);
    } finally {
      this.leaveContainer();
    }
  }

  private parseMappingBody(input: MappingInput): Record<string, unknown> {
    const result: Record<string, unknown> = {};
    if (input.initial) {
      this.parseMappingEntry({
        target: result,
        indent: input.indent,
        content: input.initial.content,
        line: input.initial.number,
      });
    }
    while (this.parseMappingLine({ target: result, indent: input.indent })) {
      /* keep consuming mapping entries at this indentation */
    }
    return result;
  }

  private parseMappingLine(input: { target: Record<string, unknown>; indent: number }): boolean {
    const line = this.peek();
    if (!line) return false;
    if (line.indent < input.indent) return false;
    if (line.indent > input.indent) throw this.error({ reason: "unexpected indentation", line: line.number });
    if (isListItem({ text: line.content })) throw this.error({ reason: "unexpected list item", line: line.number });
    this.consume();
    this.parseMappingEntry({
      target: input.target,
      indent: input.indent,
      content: line.content,
      line: line.number,
    });
    return true;
  }

  private parseMappingEntry(input: MappingEntryInput): void {
    const colon = findMappingColon({ text: input.content });
    if (colon === -1) throw this.error({ reason: "expected key: value", line: input.line });
    const key = parseKey({ text: input.content.slice(0, colon), line: input.line, source: this.source });
    if (key === "__proto__") {
      throw this.error({ reason: 'forbidden mapping key "__proto__"', line: input.line });
    }
    const rest = input.content.slice(colon + 1).trim();
    input.target[key] = this.parseValueAfterKey({ rest, indent: input.indent, line: input.line });
  }

  private parseValueAfterKey(input: ValueAfterKeyInput): unknown {
    if (input.rest === "") return this.parseNestedValue({ indent: input.indent });
    if (input.rest.startsWith("#")) return this.parseNestedValue({ indent: input.indent });
    const block = /^\|([+-]?)\s*(?:#.*)?$/.exec(input.rest);
    if (block) return this.parseBlockScalar({ parentIndent: input.indent, chomp: block[1] ?? "" });
    return parseScalarToken({ text: input.rest, line: input.line, source: this.source });
  }

  private parseNestedValue(input: { indent: number }): unknown {
    const next = this.peek();
    if (!next) return null;
    if (next.indent > input.indent) return this.parseBlock({ indent: next.indent });
    if (next.indent === input.indent) {
      if (isListItem({ text: next.content })) return this.parseSequence({ indent: input.indent });
    }
    return null;
  }

  private parseSequence(input: { indent: number }): unknown[] {
    this.enterContainer(this.currentLine(input.indent + 1));
    try {
      return this.parseSequenceItems(input.indent);
    } finally {
      this.leaveContainer();
    }
  }

  private parseSequenceItems(indent: number): unknown[] {
    const items: unknown[] = [];
    for (;;) {
      const line = this.peek();
      if (!line) break;
      if (line.indent < indent) break;
      if (line.indent > indent) throw this.error({ reason: "unexpected indentation", line: line.number });
      if (!isListItem({ text: line.content })) break;
      this.consume();
      items.push(this.parseSequenceItem({ line, indent }));
    }
    return items;
  }

  private parseSequenceItem(input: SequenceItemInput): unknown {
    const dashRest = input.line.content.slice(1);
    const itemText = dashRest.trimStart();
    if (itemText === "") return this.parseNestedValue({ indent: input.indent });
    if (itemText.startsWith("#")) return this.parseNestedValue({ indent: input.indent });
    const offset = 1 + (dashRest.length - itemText.length);
    const itemIndent = input.indent + offset;
    if (findMappingColon({ text: itemText }) !== -1) {
      return this.parseMapping({
        indent: itemIndent,
        initial: { content: itemText, number: input.line.number },
      });
    }
    const block = /^\|([+-]?)\s*(?:#.*)?$/.exec(itemText);
    if (block) return this.parseBlockScalar({ parentIndent: input.indent, chomp: block[1] ?? "" });
    return parseScalarToken({ text: itemText, line: input.line.number, source: this.source });
  }

  private parseBlockScalar(input: BlockScalarInput): string {
    const collected: Array<{ raw: string; number: number }> = [];
    let i = this.index;
    while (i < this.lines.length) {
      const raw = this.lines[i] ?? "";
      if (raw.trim() === "") {
        collected.push({ raw: "", number: i + 1 });
        i += 1;
        continue;
      }
      const indent = leadingIndent({ raw, line: i + 1, source: this.source });
      if (indent <= input.parentIndent) break;
      collected.push({ raw, number: i + 1 });
      i += 1;
    }
    this.index = i;
    const nonEmpty = collected.filter((line) => line.raw.trim() !== "");
    if (nonEmpty.length === 0) return "";
    const baseIndent = Math.min(
      ...nonEmpty.map((line) => leadingIndent({ raw: line.raw, line: line.number, source: this.source })),
    );
    const lines = collected.map((line) => (line.raw.trim() === "" ? "" : line.raw.slice(baseIndent)));
    return joinBlockLines({ lines, chomp: input.chomp });
  }
}

export function parseScenarioYaml(text: string, source?: string): ScenarioDocument {
  const normalized = text.replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r\n|\r|\n/);
  const parsed = new YamlParser({ lines, source }).parse();
  if (!isPlainRecord(parsed)) {
    throw new ScenarioParseError("scenario root must be a mapping", 1, source);
  }
  const document = parsed as unknown as ScenarioDocument;
  if (typeof document.id === "string" && document.id.length > 0) {
    validateScenarioExpect(document.id, document.expect);
  }
  return document;
}

function assertRepliesList(expect: Record<string, unknown>, id: string): void {
  if (expect.replies !== undefined && !Array.isArray(expect.replies)) {
    throw new Error(`scenario ${id}: expect.replies must be a list`);
  }
}

function assertSilentFlag(expect: Record<string, unknown>, id: string): void {
  if (expect.silent !== undefined && typeof expect.silent !== "boolean") {
    throw new Error(`scenario ${id}: expect.silent must be a boolean`);
  }
}

function hasAssertion(expect: Record<string, unknown>): boolean {
  if (expect.silent === true) return true;
  return Array.isArray(expect.replies) && expect.replies.length > 0;
}

function emptyExpectError(id: string): Error {
  return new Error(`scenario ${id}: expect must contain at least one assertion`);
}

/**
 * Fail-closed scenario assertion validation: an `expect` block must declare at
 * least one real assertion (non-empty `replies` or `silent: true`).
 */
export function validateScenarioExpect(id: string, expect: unknown): Record<string, unknown> {
  if (expect === undefined) throw emptyExpectError(id);
  if (!isPlainRecord(expect)) throw new Error(`scenario ${id}: expect must be an object`);
  assertSilentFlag(expect, id);
  assertRepliesList(expect, id);
  if (!hasAssertion(expect)) throw emptyExpectError(id);
  return expect;
}
