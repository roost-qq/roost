// SPDX-License-Identifier: MPL-2.0
/**
 * `createUiWebServer` — local HTTP server (fixed `127.0.0.1`) serving the
 * static WebUI, a redacted JSON API under `/api/v1/*` and an SSE event stream.
 * Security posture: JSON-only POST bodies, same-origin Origin enforcement,
 * strict CSP, 64KB body bound, no CORS, no secrets in any surface.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { RoostRuntime } from "@roost/runtime";
import { deliverChatMessage, parseChatMessageBody, parseResetBody, registryPayload, statusPayload, MAX_BODY_BYTES } from "./api.js";
import { errorBody, methodNotAllowed, routeNotFound, UiWebError } from "./errors.js";
import { assertLoopbackHost } from "./host.js";
import { subscribeRuntimeEvents, type RuntimeEventSubscription } from "./events.js";
import type { SandboxServerTools, SandboxScenarioInfo, SandboxScenarioResultPayload } from "./sandbox-tools.js";
import { DEFAULT_SECURITY_HEADERS, defaultAssetsDir, readStaticAsset } from "./static.js";
import { SseHub } from "./sse.js";

export type UiWebServerMode = "web" | "sandbox";
export type { SandboxScenarioInfo, SandboxScenarioResultPayload, SandboxServerTools };

export interface UiWebServerOptions {
  runtime: RoostRuntime;
  port?: number;
  assetsDir?: string;
  mode?: UiWebServerMode;
  logger?: (line: string) => void;
  heartbeatMs?: number;
  sandbox?: SandboxServerTools;
}

export interface UiWebServer {
  readonly url: string;
  readonly port: number;
  readonly mode: UiWebServerMode;
  /** Live SSE client count (0 after clients disconnect or the server closes). */
  readonly clientCount: number;
  close(): Promise<void>;
}

const API_PREFIX = "/api/v1/";
const SANDBOX_PREFIX = "/api/v1/sandbox/";
const LOCAL_HOST = "127.0.0.1";
const DEFAULT_PORT = 8787;

interface RequestContext {
  req: IncomingMessage;
  res: ServerResponse;
  pathname: string;
  method: string;
}

interface ApiRoute {
  path: string;
  methods: string[];
  run(context: RequestContext): number | Promise<number>;
}

/** URL-space mapping: `/assets/<name>` serves `<assetsDir>/<name>`, `/sandbox` is the sandbox page alias. */
function staticAssetPath(pathname: string): string {
  if (pathname === "/sandbox") return "/sandbox.html";
  if (pathname.startsWith("/assets/")) return pathname.slice("/assets".length);
  return pathname;
}

function scenarioRefFrom(body: Record<string, unknown> | undefined): { id?: string; path?: string } {
  const id = typeof body?.id === "string" ? body.id : undefined;
  if (id !== undefined) return { id };
  const path = typeof body?.path === "string" ? body.path : undefined;
  if (path !== undefined) return { path };
  throw new UiWebError("ROOST-E-SANDBOX-002", "scenario run requires id or path");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, rejectBody) => {
    let size = 0;
    let exceeded = false;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      if (exceeded) return; // keep consuming so the 413 response can be delivered
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        exceeded = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (exceeded) {
        rejectBody(new UiWebError("ROOST-E-WEB-005", `request body exceeds ${MAX_BODY_BYTES} bytes`));
        return;
      }
      resolveBody(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", () => rejectBody(new UiWebError("ROOST-E-WEB-003", "request body could not be read")));
  });
}

function parseJsonBody(raw: string): unknown {
  if (raw.trim().length === 0) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    throw new UiWebError("ROOST-E-WEB-003", "request body must be valid JSON");
  }
}

function requireJsonObject(raw: string): Record<string, unknown> | undefined {
  const parsed = parseJsonBody(raw);
  if (parsed === undefined) return undefined;
  if (!isRecord(parsed)) throw new UiWebError("ROOST-E-WEB-003", "request body must be a JSON object");
  return parsed;
}

function assertJsonContentType(req: IncomingMessage): void {
  const contentType = req.headers["content-type"];
  if (typeof contentType !== "string") {
    throw new UiWebError("ROOST-E-WEB-004", "Content-Type must be application/json");
  }
  assertJsonMediaType(contentType);
}

/** RFC 7230 token characters (RFC 7230 §3.2.6); used for media type parameters. */
const MEDIA_TOKEN = /^[!#$%&'*+\-.^_`|~0-9a-zA-Z]+$/;
/** RFC 7230 quoted-string body without escapes: no quotes, controls or CR/LF inside. */
const MEDIA_QUOTED_VALUE = /^"[^"\0\r\n]*"$/;
const JSON_MEDIA_TYPE = "application/json";

/** One `key=value` media type parameter; token names, token or quoted-string values. */
function isValidMediaParameter(part: string): boolean {
  const eq = part.indexOf("=");
  if (eq === -1) return false;
  const name = part.slice(0, eq).trim();
  const parameter = part.slice(eq + 1).trim();
  if (!MEDIA_TOKEN.test(name)) return false;
  if (parameter.startsWith('"')) return MEDIA_QUOTED_VALUE.test(parameter);
  return MEDIA_TOKEN.test(parameter);
}

/**
 * Exact-match `application/json` (case-insensitive, optional parameters).
 * `+json` structured syntax subtypes and malformed parameters are rejected:
 * the parser must never coerce a different media type into JSON handling.
 */
export function assertJsonMediaType(value: string): void {
  const parts = value.trim().split(";");
  const type = parts[0]?.trim().toLowerCase();
  if (type !== JSON_MEDIA_TYPE) {
    throw new UiWebError("ROOST-E-WEB-004", "Content-Type must be application/json");
  }
  if (!parts.slice(1).every(isValidMediaParameter)) {
    throw new UiWebError("ROOST-E-WEB-004", "Content-Type has a malformed parameter");
  }
}

/** Decodes the pathname once; malformed escapes and control characters fail closed. */
function decodePathname(pathname: string): string {
  try {
    const decoded = decodeURIComponent(pathname);
    // eslint-disable-next-line no-control-regex
    if (/[\0\r\n]/.test(decoded)) throw new UiWebError("ROOST-E-WEB-007", "invalid request path");
    return decoded;
  } catch (error) {
    if (error instanceof UiWebError) throw error;
    throw new UiWebError("ROOST-E-WEB-007", "invalid request path encoding");
  }
}

export class UiWebServerImpl implements UiWebServer {
  url = "";
  port = 0;
  readonly mode: UiWebServerMode;
  private readonly runtime: RoostRuntime;
  private readonly server: Server;
  private readonly assetsDir: string;
  private readonly logger: (line: string) => void;
  private readonly hub: SseHub;
  private readonly events: RuntimeEventSubscription;
  private readonly sandboxTools: SandboxServerTools | undefined;
  private closed = false;

  get clientCount(): number {
    return this.hub.clientCount();
  }

  constructor(
    runtime: RoostRuntime,
    options: UiWebServerOptions,
  ) {
    this.runtime = runtime;
    this.mode = options.mode ?? "web";
    this.assetsDir = options.assetsDir ?? defaultAssetsDir();
    this.logger = options.logger ?? (() => {});
    this.sandboxTools = options.sandbox;
    this.hub = new SseHub({ heartbeatMs: options.heartbeatMs ?? 15_000, logger: this.logger });
    this.events = subscribeRuntimeEvents(runtime, {
      onEvent: (event) => {
        this.hub.broadcast("message", {
          id: event.id,
          direction: event.kind === "outbound" ? "out" : "in",
          text: event.text,
          channelId: event.channelId,
          seq: event.seq,
          timestamp: event.timestamp,
        });
      },
    });
    this.server = createServer((req, res) => {
      void this.handle(req, res);
    });
    // clientError must close the socket or the connection hangs (node:http docs).
    this.server.on("clientError", (error, socket) => {
      if ((error as NodeJS.ErrnoException).code === "ECONNRESET" || !socket.writable) return;
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    });
  }

  async listen(port: number): Promise<void> {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (error: Error): void => {
        this.server.off("listening", onListening);
        rejectListen(error);
      };
      const onListening = (): void => {
        this.server.off("error", onError);
        const address = this.server.address();
        if (address === null || typeof address === "string") {
          rejectListen(new UiWebError("ROOST-E-WEB-009", "server address unavailable"));
          return;
        }
        this.port = address.port;
        this.url = `http://${LOCAL_HOST}:${this.port}`;
        resolveListen();
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(port, LOCAL_HOST);
    });
  }

  /** Idempotent: stops the heartbeat, ends SSE clients and destroys connections. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.hub.close();
    this.events.close();
    await new Promise<void>((resolveClose) => {
      this.server.close(() => resolveClose());
      this.server.closeAllConnections();
    });
  }

  private respondJson(res: ServerResponse, statusCode: number, payload: unknown): void {
    if (res.headersSent || res.destroyed) return;
    res.writeHead(statusCode, { ...DEFAULT_SECURITY_HEADERS, "Content-Type": "application/json; charset=utf-8" });
    res.end(`${JSON.stringify(payload)}\n`);
  }

  private respondError(res: ServerResponse, error: unknown): void {
    const statusCode = error instanceof UiWebError ? error.statusCode : 500;
    this.respondJson(res, statusCode, errorBody(error));
  }

  private checkOrigin(req: IncomingMessage): void {
    const origin = req.headers.origin;
    if (origin === undefined) return;
    if (origin !== `http://${LOCAL_HOST}:${this.port}`) {
      throw new UiWebError("ROOST-E-WEB-006", "cross-origin requests are not allowed");
    }
  }

  /** Host allow-list runs before API and static dispatch alike (incl. SSE). */
  private checkHost(req: IncomingMessage): void {
    assertLoopbackHost({ header: req.headers.host, listenPort: this.port });
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const started = Date.now();
    let statusCode = 500;
    let pathname = String(req.url ?? "/");
    try {
      this.checkHost(req);
      const url = new URL(req.url ?? "/", `http://${LOCAL_HOST}`);
      pathname = decodePathname(url.pathname);
      const method = (req.method ?? "GET").toUpperCase();
      const context: RequestContext = { req, res, pathname, method };
      statusCode = pathname.startsWith(API_PREFIX) ? await this.handleApi(context) : await this.handleStatic(context);
    } catch (error) {
      statusCode = error instanceof UiWebError ? error.statusCode : 500;
      this.respondError(res, error);
    } finally {
      this.logger(`[ui-web] ${req.method ?? "-"} ${pathname} ${statusCode} ${Date.now() - started}ms`);
    }
  }

  private async handleApi(context: RequestContext): Promise<number> {
    const { req, pathname, method } = context;
    if (pathname.startsWith(SANDBOX_PREFIX) && this.mode !== "sandbox") throw routeNotFound(pathname);
    this.checkOrigin(req);
    const route = this.apiRoutes.find((entry) => entry.path === pathname);
    if (route === undefined) throw routeNotFound(pathname);
    if (!route.methods.includes(method)) throw methodNotAllowed(method, pathname);
    return route.run(context);
  }

  private readonly apiRoutes: ApiRoute[] = [
    { path: "/api/v1/status", methods: ["GET"], run: (context) => this.respondJsonRoute(context, statusPayload(this.runtime, this.mode)) },
    { path: "/api/v1/ui/registry", methods: ["GET"], run: (context) => this.respondJsonRoute(context, registryPayload()) },
    { path: "/api/v1/events", methods: ["GET"], run: (context) => this.openEventStreamRoute(context) },
    { path: "/api/v1/chat/messages", methods: ["POST"], run: (context) => this.handleChatMessage(context) },
    { path: "/api/v1/chat/reset", methods: ["POST"], run: (context) => this.handleChatReset(context) },
    { path: "/api/v1/sandbox/events", methods: ["GET"], run: (context) => this.respondJsonRoute(context, { ok: true, events: this.events.log.list(200) }) },
    { path: "/api/v1/sandbox/scenarios", methods: ["GET"], run: (context) => this.handleScenarioList(context) },
    { path: "/api/v1/sandbox/scenarios/run", methods: ["POST"], run: (context) => this.handleScenarioRun(context) },
  ];

  private async respondJsonRoute(context: RequestContext, payload: unknown): Promise<number> {
    this.respondJson(context.res, 200, payload);
    return 200;
  }

  private async openEventStreamRoute(context: RequestContext): Promise<number> {
    this.openEventStream(context.res);
    return 200;
  }

  private async handleChatMessage(context: RequestContext): Promise<number> {
    assertJsonContentType(context.req);
    const body = requireJsonObject(await readBody(context.req));
    const delivery = deliverChatMessage(this.runtime, parseChatMessageBody(body));
    return this.respondJsonRoute(context, { ok: true, id: delivery.id, channelId: delivery.channelId });
  }

  private async handleChatReset(context: RequestContext): Promise<number> {
    assertJsonContentType(context.req);
    parseResetBody(requireJsonObject(await readBody(context.req)));
    const delivery = deliverChatMessage(this.runtime, { text: "/reset" });
    return this.respondJsonRoute(context, { ok: true, id: delivery.id, channelId: delivery.channelId });
  }

  private handleScenarioList(context: RequestContext): number {
    const scenarios: SandboxScenarioInfo[] = this.sandboxTools?.listScenarios?.() ?? [];
    this.respondJson(context.res, 200, { ok: true, scenarios });
    return 200;
  }

  private async handleScenarioRun(context: RequestContext): Promise<number> {
    assertJsonContentType(context.req);
    const body = requireJsonObject(await readBody(context.req));
    const ref = scenarioRefFrom(body);
    const run = this.sandboxTools?.runScenario;
    if (run === undefined) throw new UiWebError("ROOST-E-SANDBOX-001", "scenario runner is not available");
    const result: SandboxScenarioResultPayload = await run(ref);
    return this.respondJsonRoute(context, { ok: true, result });
  }

  private async handleStatic(context: RequestContext): Promise<number> {
    const { req, res, pathname, method } = context;
    if (method !== "GET") {
      if (method !== "HEAD") throw methodNotAllowed(method, pathname);
      const headAsset = await readStaticAsset(staticAssetPath(pathname), this.assetsDir);
      res.writeHead(200, { ...DEFAULT_SECURITY_HEADERS, "Content-Type": headAsset.contentType });
      res.end();
      return 200;
    }
    const asset = await readStaticAsset(staticAssetPath(pathname), this.assetsDir);
    res.writeHead(200, { ...DEFAULT_SECURITY_HEADERS, "Content-Type": asset.contentType });
    res.end(asset.body);
    return 200;
  }

  private openEventStream(res: ServerResponse): void {
    res.writeHead(200, {
      ...DEFAULT_SECURITY_HEADERS,
      "Content-Type": "text/event-stream; charset=utf-8",
      Connection: "keep-alive",
    });
    res.flushHeaders();
    this.hub.add(res);
    this.hub.emit(res, "status", statusPayload(this.runtime, this.mode));
  }
}

export async function createUiWebServer(options: UiWebServerOptions): Promise<UiWebServerImpl> {
  const server = new UiWebServerImpl(options.runtime, options);
  await server.listen(options.port ?? DEFAULT_PORT);
  return server;
}

export async function startUiWebServer(options: UiWebServerOptions): Promise<UiWebServerImpl> {
  return createUiWebServer(options);
}
