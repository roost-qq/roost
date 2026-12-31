// SPDX-License-Identifier: MPL-2.0
/**
 * QQ official WebSocket gateway client: identify, heartbeat, dispatch and reconnect backoff.
 */
export interface QQGatewaySocket {
  send(data: string): void;
  close(): void;
  addEventListener?(type: "open" | "message" | "close" | "error", handler: (event: unknown) => void): void;
  removeEventListener?(type: "open" | "message" | "close" | "error", handler: (event: unknown) => void): void;
}
export interface QQGatewayTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}
export interface QQGatewayOptions {
  url: string;
  token: () => Promise<string> | string;
  intents: number;
  socketFactory?: (url: string) => QQGatewaySocket;
  timers?: QQGatewayTimers;
  /** Milliseconds to wait for a heartbeat ACK (or any legal payload) before reconnecting. */
  heartbeatTimeoutMs?: number;
  log?: (...args: unknown[]) => void;
  onDispatch?: (event: string, data: Record<string, unknown>) => void;
  onReady?: () => void;
}
export const QQ_OP = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const;
const DEFAULT_HEARTBEAT_MS = 30_000;
/** Default heartbeat ACK timeout: longer than the documented 45s heartbeat interval slack, bounded. */
export const DEFAULT_HEARTBEAT_TIMEOUT_MS = 45_000;
const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const DEFAULT_TIMERS: QQGatewayTimers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};
function defaultSocketFactory(url: string): QQGatewaySocket {
  const ctor = (globalThis as { WebSocket?: new (target: string) => unknown }).WebSocket;
  if (typeof ctor !== "function") throw new Error("QQ gateway requires global WebSocket or a socketFactory");
  return new ctor(url) as QQGatewaySocket;
}
function eventData(event: unknown): string {
  if (typeof event === "string") return event;
  const data = (event as { data?: unknown } | null)?.data;
  return typeof data === "string" ? data : "";
}
function isPromiseLike(value: unknown): value is PromiseLike<string> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
interface GatewayPayload {
  op: number;
  s?: number;
  t?: string;
  d?: Record<string, unknown>;
}
function parsePayload(raw: string): GatewayPayload | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || typeof value.op !== "number") return null;
  const payload: GatewayPayload = { op: value.op };
  if (typeof value.s === "number") payload.s = value.s;
  if (typeof value.t === "string") payload.t = value.t;
  if (isRecord(value.d)) payload.d = value.d;
  return payload;
}
export class QQGateway {
  private readonly options: QQGatewayOptions;
  private readonly timers: QQGatewayTimers;
  private socket: QQGatewaySocket | null = null;
  private heartbeatTimer: unknown = undefined;
  private ackTimer: unknown = undefined;
  private reconnectTimer: unknown = undefined;
  private readonly heartbeatTimeoutMs: number;
  private seq: number | null = null;
  private retries = 0;
  private isClosed = false;
  private isConnected = false;
  private isReady = false;
  constructor(options: QQGatewayOptions) {
    this.options = options;
    this.timers = options.timers ?? DEFAULT_TIMERS;
    const timeout = options.heartbeatTimeoutMs;
    const valid = typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0;
    this.heartbeatTimeoutMs = valid ? (timeout as number) : DEFAULT_HEARTBEAT_TIMEOUT_MS;
  }
  get connected(): boolean {
    return this.isConnected;
  }
  get ready(): boolean {
    return this.isReady;
  }
  connect(): Promise<void> {
    if (this.isClosed) return Promise.reject(new Error("QQ gateway is closed"));
    this.open();
    return Promise.resolve();
  }
  close(): void {
    this.isClosed = true;
    this.clearTimers();
    this.dropSocket();
    this.isConnected = false;
    this.isReady = false;
  }
  private log(...args: unknown[]): void {
    this.options.log?.(...args);
  }
  private clearTimers(): void {
    if (this.heartbeatTimer !== undefined) this.timers.clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    this.clearAckTimer();
    if (this.reconnectTimer !== undefined) this.timers.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
  }
  private clearAckTimer(): void {
    if (this.ackTimer !== undefined) this.timers.clearTimeout(this.ackTimer);
    this.ackTimer = undefined;
  }
  private open(): void {
    if (this.isClosed) return;
    let socket: QQGatewaySocket;
    try {
      socket = this.createSocket();
    } catch (error) {
      this.log("QQ gateway socket creation failed", error);
      this.scheduleReconnect();
      return;
    }
    this.attachSocket(socket);
  }
  private createSocket(): QQGatewaySocket {
    const factory = this.options.socketFactory ?? defaultSocketFactory;
    return factory(this.options.url);
  }
  private isActive(socket: QQGatewaySocket): boolean {
    return this.socket === socket && !this.isClosed;
  }
  private attachSocket(socket: QQGatewaySocket): void {
    this.socket = socket;
    this.isConnected = true;
    this.isReady = false;
    socket.addEventListener?.("message", (event) => {
      if (this.isActive(socket)) this.handleMessage(event);
    });
    socket.addEventListener?.("close", () => {
      if (this.isActive(socket)) this.scheduleReconnect();
    });
    socket.addEventListener?.("error", (event) => {
      this.log("QQ gateway socket error", event);
    });
  }
  private dropSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.close();
      } catch (error) {
        this.log("QQ gateway socket close failed", error);
      }
    }
  }
  private handleMessage(event: unknown): void {
    const payload = parsePayload(eventData(event));
    if (!payload) {
      this.log("QQ gateway ignored malformed payload");
      return;
    }
    this.clearAckTimer();
    if (payload.op === QQ_OP.HELLO) {
      this.handleHello(payload.d ?? {});
      return;
    }
    if (payload.op === QQ_OP.HEARTBEAT_ACK) return;
    if (payload.op === QQ_OP.HEARTBEAT) {
      this.sendHeartbeat();
      return;
    }
    if (payload.op === QQ_OP.RECONNECT) {
      this.scheduleReconnect();
      return;
    }
    if (payload.op === QQ_OP.INVALID_SESSION) {
      this.seq = null;
      this.scheduleReconnect();
      return;
    }
    if (payload.op === QQ_OP.DISPATCH) this.handleDispatch(payload);
  }
  private handleHello(data: Record<string, unknown>): void {
    const interval = Number(data.heartbeat_interval);
    const heartbeatMs = Number.isFinite(interval) && interval > 0 ? interval : DEFAULT_HEARTBEAT_MS;
    this.startHeartbeat(heartbeatMs);
    this.sendIdentify();
  }
  private handleDispatch(payload: GatewayPayload): void {
    if (typeof payload.s === "number") this.seq = payload.s;
    const event = payload.t ?? "";
    const data = payload.d ?? {};
    if (event === "READY") {
      this.isReady = true;
      this.retries = 0;
      this.options.onReady?.();
    }
    this.options.onDispatch?.(event, data);
  }
  private sendJson(socket: QQGatewaySocket, payload: Record<string, unknown>): void {
    try {
      socket.send(JSON.stringify(payload));
    } catch (error) {
      this.log("QQ gateway send failed", error);
      this.scheduleReconnect();
    }
  }
  private sendIdentify(): void {
    const socket = this.socket;
    if (!socket) return;
    const tokenResult = this.options.token();
    if (isPromiseLike(tokenResult)) {
      void Promise.resolve(tokenResult).then(
        (token) => {
          if (this.socket === socket && !this.isClosed) this.writeIdentify(socket, token);
        },
        (error) => {
          this.log("QQ gateway token failed", error);
          if (this.socket === socket && !this.isClosed) this.scheduleReconnect();
        },
      );
      return;
    }
    this.writeIdentify(socket, tokenResult);
  }
  private writeIdentify(socket: QQGatewaySocket, token: string): void {
    this.sendJson(socket, {
      op: QQ_OP.IDENTIFY,
      d: { token: `QQBot ${token}`, intents: this.options.intents, shard: [0, 1] },
    });
  }
  private startHeartbeat(intervalMs: number): void {
    if (this.heartbeatTimer !== undefined) this.timers.clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = this.timers.setTimeout(() => this.heartbeatTick(intervalMs), intervalMs);
  }
  private heartbeatTick(intervalMs: number): void {
    this.heartbeatTimer = undefined;
    if (this.isClosed || !this.socket) return;
    this.sendHeartbeat();
    this.startHeartbeat(intervalMs);
  }
  private sendHeartbeat(): void {
    const socket = this.socket;
    if (!socket) return;
    this.sendJson(socket, { op: QQ_OP.HEARTBEAT, d: this.seq ?? null });
    if (this.isClosed || this.socket !== socket) return;
    if (this.ackTimer === undefined) this.armAckTimer(socket);
  }
  private armAckTimer(socket: QQGatewaySocket): void {
    this.ackTimer = this.timers.setTimeout(() => {
      this.ackTimer = undefined;
      if (this.isClosed || this.socket !== socket) return;
      this.log("QQ gateway heartbeat ACK timeout");
      this.scheduleReconnect();
    }, this.heartbeatTimeoutMs);
  }
  private scheduleReconnect(): void {
    if (this.isClosed) return;
    if (this.reconnectTimer !== undefined) return;
    if (this.heartbeatTimer !== undefined) {
      this.timers.clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    this.clearAckTimer();
    this.dropSocket();
    this.isConnected = false;
    this.isReady = false;
    const delay = Math.min(MAX_BACKOFF_MS, INITIAL_BACKOFF_MS * 2 ** Math.min(this.retries, 5));
    this.retries += 1;
    this.log(`QQ gateway reconnecting in ${delay}ms`);
    this.reconnectTimer = this.timers.setTimeout(() => {
      this.reconnectTimer = undefined;
      if (!this.isClosed) this.open();
    }, delay);
  }
}
