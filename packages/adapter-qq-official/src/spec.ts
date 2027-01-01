// SPDX-License-Identifier: MPL-2.0
/**
 * AdapterSpec factory for the official QQ bot platform. Outbound is delegated
 * to `@roost/qq-media`: one `msg_type:2` markdown message inlines system
 * faces as direct-link QFace images (043); no media upload, no local face
 * assets, no degradation.
 */
import type { AdapterBot, AdapterRuntime, AdapterSpec, HostApi } from "@roost/sdk";
import {
  QQOpenApi,
  QQ_OFFICIAL_CAPABILITIES,
  createQQOutboundSender,
  normalizeFaceImageSize,
  type QQOutboundSender,
} from "@roost/qq-media";
import { inboundAttachmentAllowlist } from "@roost/qq-media";
import { AccessTokenProvider } from "./access-token.js";
import { QQGateway, type QQGatewaySocket } from "./gateway.js";
import { normalizeDispatch } from "./inbound.js";
import { createGroupReplyTracker, type GroupReplyTracker } from "./reply-tracker.js";

export interface QQOfficialOptions {
  appId: string;
  clientSecret: string;
  intents?: number;
  wsUrl?: string;
  apiBase?: string;
  tokenEndpoint?: string;
  fetchImpl?: typeof fetch;
  socketFactory?: (url: string) => QQGatewaySocket;
  now?: () => number;
  heartbeatTimeoutMs?: number;
  /** Face outbound mode: "auto" (default, markdown inline images) or "off" (strip only). */
  faceImages?: "auto" | "off";
  /** Inline face image size in px (integer 8–32; default 20). */
  faceImageSize?: number;
  /**
   * Inbound attachment handling (task 044): "auto" (default) resolves
   * attachments lazily through `attachments.resolve@1`; "off" keeps
   * metadata placeholders only. Extra hosts extend the default download
   * allowlist (defaults are always enforced).
   */
  attachments?: { mode?: "auto" | "off"; hostAllowlist?: string[] };
  /** Host API supplied by the module plugin (dataDir/fetch/clock). */
  host?: HostApi;
}

/** AdapterBot with an optional readiness signal resolved on gateway READY. */
interface QQOfficialBot extends AdapterBot {
  readonly ready: Promise<void>;
}

export const PLATFORM = "qq-official";
export const DEFAULT_INTENTS = 1 << 25;

const MERGE_KEYS = [
  "intents",
  "wsUrl",
  "apiBase",
  "tokenEndpoint",
  "fetchImpl",
  "socketFactory",
  "now",
  "heartbeatTimeoutMs",
  "faceImages",
  "faceImageSize",
  "attachments",
  "host",
] as const;

function mergeOptions(defaults: Partial<QQOfficialOptions>, config: QQOfficialOptions): QQOfficialOptions {
  const merged: QQOfficialOptions = {
    appId: config.appId ?? defaults.appId ?? "",
    clientSecret: config.clientSecret ?? defaults.clientSecret ?? "",
  };
  const target = merged as unknown as Record<string, unknown>;
  for (const key of MERGE_KEYS) {
    const value = config[key] ?? defaults[key];
    if (value !== undefined) target[key] = value;
  }
  return merged;
}

function rejectInvalidFaceImageSize(size: number | undefined): void {
  if (size === undefined) return;
  if (typeof size !== "number" || normalizeFaceImageSize(size) === undefined) {
    throw new Error("adapter-qq-official: faceImageSize must be an integer between 8 and 32");
  }
}

function validateConfig(config: QQOfficialOptions): void {
  if (!config.appId) throw new Error("adapter-qq-official: appId is required");
  if (!config.clientSecret) throw new Error("adapter-qq-official: clientSecret is required");
  rejectInvalidFaceImageSize(config.faceImageSize);
  // Fail-closed validation of the attachment surface (R-006): invalid
  // attachment config must reject module startup, never silently degrade.
  inboundAttachmentAllowlist(config.attachments?.hostAllowlist);
}

async function resolveGatewayUrl(config: QQOfficialOptions, api: QQOpenApi): Promise<string> {
  const url = config.wsUrl ?? (await api.getGatewayUrl());
  if (!/^wss:\/\//i.test(url)) {
    throw new Error(`adapter-qq-official: gateway url must use wss:// (got ${url})`);
  }
  return url;
}

function createSender(input: {
  config: QQOfficialOptions;
  api: QQOpenApi;
  tracker: GroupReplyTracker;
  log: (...args: unknown[]) => void;
}): QQOutboundSender {
  return createQQOutboundSender({
    api: input.api,
    tracker: input.tracker,
    faceImagesEnabled: input.config.faceImages !== "off",
    ...(input.config.faceImageSize === undefined ? {} : { faceImageSize: input.config.faceImageSize }),
    maxTextLen: QQ_OFFICIAL_CAPABILITIES.maxTextLen ?? 2000,
    log: input.log,
  });
}

function createGateway(input: {
  config: QQOfficialOptions;
  runtime: AdapterRuntime;
  tracker: GroupReplyTracker;
  tokens: AccessTokenProvider;
  gatewayUrl: string;
  now: () => number;
  ready: ReadySignal;
}): QQGateway {
  return new QQGateway({
    url: input.gatewayUrl,
    token: () => input.tokens.get(),
    intents: input.config.intents ?? DEFAULT_INTENTS,
    socketFactory: input.config.socketFactory,
    timers: input.runtime.timers,
    heartbeatTimeoutMs: input.config.heartbeatTimeoutMs,
    log: input.runtime.log,
    onReady: () => input.ready.resolve(),
    onDispatch: (event, data) => {
      const message = normalizeDispatch(event, data, {
        appId: input.config.appId,
        now: input.now,
        attachmentHostAllowlist: inboundAttachmentAllowlist(input.config.attachments?.hostAllowlist),
      });
      if (!message) return;
      if (message.channel.type === "group") {
        input.tracker.recordInbound({ groupId: message.channel.id, msgId: message.id });
      }
      void Promise.resolve(input.runtime.emitMessage(message)).catch((error) => {
        input.runtime.log("adapter-qq-official: emitMessage failed", error);
      });
    },
  });
}

function createBot(input: {
  config: QQOfficialOptions;
  gateway: QQGateway;
  ready: ReadySignal;
  tracker: GroupReplyTracker;
  sender: QQOutboundSender;
}): QQOfficialBot {
  let closed = false;
  return {
    id: input.config.appId,
    send: (message) => input.sender.send(message),
    close: async () => {
      if (closed) return;
      closed = true;
      input.ready.reject(new Error("adapter-qq-official: gateway closed before READY"));
      input.gateway.close();
      input.tracker.clear();
      input.sender.dispose();
    },
    ready: input.ready.promise,
  };
}

export function createQQOfficialSpec(defaults: Partial<QQOfficialOptions> = {}): AdapterSpec<QQOfficialOptions> {
  return {
    platform: PLATFORM,
    name: "adapter-qq-official",
    events: ["message.received"],
    async connect(rawConfig: QQOfficialOptions, runtime: AdapterRuntime): Promise<AdapterBot> {
      const config = mergeOptions(defaults, rawConfig);
      validateConfig(config);
      const host = config.host;
      const fetchImpl = config.fetchImpl ?? (host ? (host.fetch as unknown as typeof fetch) : undefined);
      const now = config.now ?? (host ? () => host.now() : Date.now);
      const tracker = createGroupReplyTracker(now);
      const tokens = new AccessTokenProvider({
        appId: config.appId,
        clientSecret: config.clientSecret,
        endpoint: config.tokenEndpoint,
        fetchImpl,
      });
      const api = new QQOpenApi({ token: () => tokens.get(), baseUrl: config.apiBase, fetchImpl });
      const sender = createSender({ config, api, tracker, log: runtime.log });
      const gatewayUrl = await resolveGatewayUrl(config, api);
      const ready = createReadySignal();
      const gateway = createGateway({ config, runtime, tracker, tokens, gatewayUrl, now, ready });
      await gateway.connect();
      return createBot({ config, gateway, ready, tracker, sender });
    },
  };
}

interface ReadySignal {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
}

function createReadySignal(): ReadySignal {
  let settled = false;
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  promise.catch(() => {});
  return {
    promise,
    resolve: () => { if (!settled) { settled = true; resolve(); } },
    reject: (error: Error) => { if (!settled) { settled = true; reject(error); } },
  };
}
