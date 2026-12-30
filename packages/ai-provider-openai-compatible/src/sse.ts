// SPDX-License-Identifier: MPL-2.0
/**
 * Incremental Server-Sent Events parser following the WHATWG HTML rules:
 * events end at a blank line, `data:` lines are joined with `\n`, comment
 * lines start with `:`, and `\r\n`, `\n` and `\r` are accepted line endings.
 */

export type SseEventSink = (data: string) => void;

export class SseParser {
  private buffer = "";
  private dataLines: string[] = [];
  private started = false;
  private readonly sink: SseEventSink;

  constructor(sink: SseEventSink) {
    this.sink = sink;
  }

  feed(chunk: string): void {
    if (chunk.length === 0) return;
    let input = chunk;
    if (!this.started) {
      this.started = true;
      if (input.charCodeAt(0) === 0xfeff) input = input.slice(1);
    }
    if (input.length === 0) return;
    this.buffer += input;
    this.drain(false);
  }

  end(): void {
    this.drain(true);
    this.dispatch();
  }

  private isLineBreak(index: number, final: boolean): boolean {
    const char = this.buffer[index];
    if (char === "\n") return true;
    if (char !== "\r") return false;
    return index + 1 < this.buffer.length || final;
  }

  private lineEnd(final: boolean): number {
    for (let index = 0; index < this.buffer.length; index += 1) {
      if (this.isLineBreak(index, final)) return index;
    }
    return -1;
  }

  private nextLine(final: boolean): string | undefined {
    const end = this.lineEnd(final);
    if (end < 0) return undefined;
    const line = this.buffer.slice(0, end);
    const width = this.buffer[end] === "\r" && this.buffer[end + 1] === "\n" ? 2 : 1;
    this.buffer = this.buffer.slice(end + width);
    return line;
  }

  private drain(final: boolean): void {
    let line = this.nextLine(final);
    while (line !== undefined) {
      this.processLine(line);
      line = this.nextLine(final);
    }
    if (!final || this.buffer.length === 0) return;
    const rest = this.buffer;
    this.buffer = "";
    this.processLine(rest);
  }

  private processLine(line: string): void {
    if (line.length === 0) {
      this.dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") this.dataLines.push(value);
  }

  private dispatch(): void {
    if (this.dataLines.length === 0) return;
    const data = this.dataLines.join("\n");
    this.dataLines = [];
    this.sink(data);
  }
}
