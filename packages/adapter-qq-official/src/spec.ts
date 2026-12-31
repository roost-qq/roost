// SPDX-License-Identifier: MPL-2.0
/**
 * AdapterSpec factory for the official QQ bot platform. Outbound text and
 * face-image parts are delegated to `@roost/qq-media` (ordered sending,
 * passive-reply quota, upload cache and fail-closed degradation).
 */
import type { AdapterBot, AdapterRuntime, AdapterSpec, HostApi } from "@roost/sdk";
import {
  QQMediaUploader,
  QQOpenApi,
  QQ_OFFICIAL_CAPABILITIES,
  createFaceImageService,
  createNodeMediaFs,
  createQQOutboundSender,
  type FaceImageService,
  type FaceImageServiceOptions,
  type MediaFs,
  type QQOutboundSender,
} from "@roost/qq-media";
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
  /** Face image outbound mode: "auto" (default, on-demand download) or "off" (strip only). */
  faceImages?: "auto" | "off";
  /** Operator-provided local face image directory (`<faceId>.png` overrides). */
  faceImageDir?: string;
  /** Data directory used for the face image disk cache. */
  dataDir?: string;
  /** Injectable binary filesystem port (defaults to Node fs when available). */
  mediaFs?: MediaFs;
  /** Injectable face image resolver (tests / advanced embedding). */
  faceImageService?: FaceImageService;
  /** Injectable media uploader (tests / advanced embedding). */
  uploader?: QQMediaUploader;
  /** Host API supplied by the module plugin (dataDir/fetch/clock). */
  host?: HostApi;
}

/** AdapterBot with an optional readiness signal resolved on gateway READY. */
interface QQOfficialBot extends AdapterBot {
  readonly ready: Promise<void>;
}

interface FaceServices {
  faceImageService: FaceImageService;
  uploader: QQMediaUploader;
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
  "faceImageDir",
  "dataDir",
  "mediaFs",
  "faceImageService",
  "uploader",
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

function validateConfig(config: QQOfficialOptions): void {
  if (!config.appId) throw new Error("adapter-qq-official: appId is required");
  if (!config.clientSecret) throw new Error("adapter-qq-official: clientSecret is required");
}

async function resolveGatewayUrl(config: QQOfficialOptions, api: QQOpenApi): Promise<string> {
  const url = config.wsUrl ?? (await api.getGatewayUrl());
  if (!/^wss:\/\//i.test(url)) {
    throw new Error(`adapter-qq-official: gateway url must use wss:// (got ${url})`);
  }
  return url;
}

function faceImageOptions(input: {
  config: QQOfficialOptions;
  host: HostApi | undefined;
  fetchImpl: typeof fetch | undefined;
  mediaFs: MediaFs | undefined;
  now: () => number;
  log: (...args: unknown[]) => void;
}): FaceImageServiceOptions {
  const options: FaceImageServiceOptions = {
    mode: input.config.faceImages === "off" ? "off" : "auto",
    now: input.now,
    log: input.log,
  };
  const dataDir = input.config.dataDir ?? input.host?.dataDir;
  if (input.config.faceImageDir !== undefined) options.localDir = input.config.faceImageDir;
  if (dataDir !== undefined) options.dataDir = dataDir;
  if (input.mediaFs !== undefined) options.fs = input.mediaFs;
  if (input.fetchImpl !== undefined) options.fetchImpl = input.fetchImpl;
  return options;
}

function createFaceServices(input: {
  config: QQOfficialOptions;
  host: HostApi | undefined;
  fetchImpl: typeof fetch | undefined;
  now: () => number;
  tokens: AccessTokenProvider;
  log: (...args: unknown[]) => void;
}): FaceServices {
  const mediaFs = input.config.mediaFs ?? createNodeMediaFs();
  const faceImageService = input.config.faceImageService ?? createFaceImageService(
    faceImageOptions({
      config: input.config,
      host: input.host,
      fetchImpl: input.fetchImpl,
      mediaFs,
      now: input.now,
      log: input.log,
    }),
  );
  const uploader = input.config.uploader ?? new QQMediaUploader({
    token: () => input.tokens.get(),
    baseUrl: input.config.apiBase,
    fetchImpl: input.fetchImpl,
    now: input.now,
  });
  return { faceImageService, uploader };
}

function createSender(input: {
  config: QQOfficialOptions;
  api: QQOpenApi;
  tracker: GroupReplyTracker;
  services: FaceServices;
  log: (...args: unknown[]) => void;
}): QQOutboundSender {
  return createQQOutboundSender({
    api: input.api,
    tracker: input.tracker,
    faceImages: input.services.faceImageService,
    uploader: input.services.uploader,
    faceImagesEnabled: input.config.faceImages !== "off",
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
      const message = normalizeDispatch(event, data, { appId: input.config.appId, now: input.now });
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
  services: FaceServices;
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
      input.services.faceImageService.dispose();
      input.services.uploader.dispose();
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
      const services = createFaceServices({ config, host, fetchImpl, now, tokens, log: runtime.log });
      const sender = createSender({ config, api, tracker, services, log: runtime.log });
      const gatewayUrl = await resolveGatewayUrl(config, api);
      const ready = createReadySignal();
      const gateway = createGateway({ config, runtime, tracker, tokens, gatewayUrl, now, ready });
      await gateway.connect();
      return createBot({ config, gateway, ready, tracker, sender, services });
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
