// SPDX-License-Identifier: MPL-2.0
/**
 * Server-Sent Events hub (WHATWG text/event-stream).
 * Each client gets an independent subscription; slow clients above the write
 * buffer bound are dropped, disconnects remove listeners, close() is idempotent
 * and stops the heartbeat timer.
 */
import type { ServerResponse } from "node:http";

export interface SseEvent {
  id?: number;
  event: string;
  data: unknown;
}

const MAX_CLIENT_BUFFER_BYTES = 1_000_000;

export function formatSseEvent(payload: SseEvent): string {
  let text = "";
  if (payload.id !== undefined) text += `id: ${payload.id}\n`;
  text += `event: ${payload.event}\n`;
  text += `data: ${JSON.stringify(payload.data)}\n\n`;
  return text;
}

interface SseClient {
  id: number;
  res: ServerResponse;
}

export class SseHub {
  private readonly clients = new Map<number, SseClient>();
  private readonly options: { heartbeatMs?: number; logger?: (line: string) => void };
  private nextClientId = 1;
  private nextEventId = 1;
  private heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(options: { heartbeatMs?: number; logger?: (line: string) => void } = {}) {
    this.options = options;
    const heartbeatMs = options.heartbeatMs;
    if (heartbeatMs !== undefined && heartbeatMs > 0) {
      this.heartbeatTimer = setInterval(() => this.ping(), heartbeatMs);
      this.heartbeatTimer.unref?.();
    }
  }

  /** Opens the stream for a connected response and registers cleanup hooks. */
  add(res: ServerResponse): void {
    if (this.closed) {
      res.end();
      return;
    }
    const id = this.nextClientId;
    this.nextClientId += 1;
    this.clients.set(id, { id, res });
    res.on("close", () => {
      this.clients.delete(id);
    });
    this.write(res, formatSseEvent({ event: "ready", data: { ok: true } }));
  }

  /** Broadcasts one named event with a monotonic id to every live client. */
  broadcast(event: string, data: unknown): void {
    const eventId = this.nextEventId;
    this.nextEventId += 1;
    const text = formatSseEvent({ id: eventId, event, data });
    for (const client of [...this.clients.values()]) {
      if (!this.write(client.res, text)) this.clients.delete(client.id);
    }
  }

  /** Writes one named event to a single client (e.g. its initial `status`). */
  emit(res: ServerResponse, event: string, data: unknown): void {
    const eventId = this.nextEventId;
    this.nextEventId += 1;
    if (!this.write(res, formatSseEvent({ id: eventId, event, data }))) {
      for (const [id, client] of this.clients) {
        if (client.res === res) this.clients.delete(id);
      }
    }
  }

  clientCount(): number {
    return this.clients.size;
  }

  /** Ends every stream, removes clients and stops the heartbeat. Idempotent. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    for (const client of [...this.clients.values()]) {
      this.clients.delete(client.id);
      try {
        client.res.end();
      } catch {
        this.options.logger?.(`[ui-web] sse client ${client.id} already destroyed`);
      }
    }
  }

  private ping(): void {
    for (const client of [...this.clients.values()]) {
      if (!this.write(client.res, ": ping\n\n")) this.clients.delete(client.id);
    }
  }

  /** Returns false when the client is gone or its buffer exceeds the bound. */
  private write(res: ServerResponse, text: string): boolean {
    if (res.destroyed || res.writableEnded) return false;
    if (res.writableLength > MAX_CLIENT_BUFFER_BYTES) {
      this.options.logger?.("[ui-web] sse client dropped: backpressure bound exceeded");
      res.destroy();
      return false;
    }
    try {
      res.write(text);
      return true;
    } catch {
      res.destroy();
      return false;
    }
  }
}
