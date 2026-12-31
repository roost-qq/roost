// SPDX-License-Identifier: MPL-2.0
/**
 * AdapterSpec factory for the official QQ bot platform.
 */
import type { AdapterBot, AdapterRuntime, AdapterSpec, Message } from "@roost/sdk";
import { AccessTokenProvider } from "./access-token.js";
import { QQGateway, type QQGatewaySocket } from "./gateway.js";
import { normalizeDispatch } from "./inbound.js";
import { QQOpenApi, type QQMessageReceipt } from "./openapi.js";
import { toQQPayload, type QQOutboundPayload } from "./outbound.js";
import { createGroupReplyTracker, type GroupReplyTracker, type PassiveReplyReservation } from "./reply-tracker.js";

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
}

/** AdapterBot with an optional readiness signal resolved on gateway READY. */
interface QQOfficialBot extends AdapterBot {
  readonly ready: Promise<void>;
}

export const PLATFORM = "qq-official";
export const DEFAULT_INTENTS = 1 << 25;

const MERGE_KEYS = ["intents", "wsUrl", "apiBase", "tokenEndpoint", "fetchImpl", "socketFactory", "now", "heartbeatTimeoutMs"] as const;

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

function applyGroupPassiveReply(payload: QQOutboundPayload, channelId: string, tracker: GroupReplyTracker): PassiveReplyReservation | undefined {
  if (payload.msg_id !== undefined) {
    const explicit = tracker.reserveExplicitReply({ groupId: channelId, msgId: payload.msg_id });
    payload.msg_seq = explicit.msgSeq;
    return explicit;
  }
  const auto = tracker.reserveAutoReply({ groupId: channelId });
  if (!auto) return undefined;
  payload.msg_id = auto.msgId;
  payload.msg_seq = auto.msgSeq;
  return auto;
}

function dispatchPayload(api: QQOpenApi, message: Message, payload: QQOutboundPayload): Promise<QQMessageReceipt> {
  if (message.channel.type === "group") return api.sendGroupMessage(message.channel.id, payload);
  if (message.channel.type === "private") return api.sendPrivateMessage(message.channel.id, payload);
  return Promise.reject(new Error(`adapter-qq-official: unsupported channel type "${message.channel.type}"`));
}

function sendBotMessage(
  api: QQOpenApi,
  message: Message,
  tracker: GroupReplyTracker,
): Promise<{ id: string }> {
  const payload: QQOutboundPayload = toQQPayload(message);
  if (payload.content.trim().length === 0) {
    // Aligned with the agent-command delivery semantics: sanitized-empty text
    // is never sent as an empty QQ message; the caller sees a send failure.
    return Promise.reject(new Error("adapter-qq-official: empty content after face sanitization; message not sent"));
  }
  const reservation = message.channel.type === "group"
    ? applyGroupPassiveReply(payload, message.channel.id, tracker)
    : undefined;
  let sending: Promise<QQMessageReceipt>;
  try {
    sending = dispatchPayload(api, message, payload);
  } catch (error) {
    reservation?.release();
    return Promise.reject(error);
  }
  return sending.then(
    (receipt) => {
      reservation?.commit();
      return { id: receipt.id ?? "" };
    },
    (error) => {
      reservation?.release();
      throw error;
    },
  );
}

export function createQQOfficialSpec(defaults: Partial<QQOfficialOptions> = {}): AdapterSpec<QQOfficialOptions> {
  return {
    platform: PLATFORM,
    name: "adapter-qq-official",
    events: ["message.received"],
    async connect(rawConfig: QQOfficialOptions, runtime: AdapterRuntime): Promise<AdapterBot> {
      const config = mergeOptions(defaults, rawConfig);
      validateConfig(config);
      const now = config.now ?? Date.now;
      const tracker = createGroupReplyTracker(now);
      const tokens = new AccessTokenProvider({
        appId: config.appId,
        clientSecret: config.clientSecret,
        endpoint: config.tokenEndpoint,
        fetchImpl: config.fetchImpl,
      });
      const api = new QQOpenApi({
        token: () => tokens.get(),
        baseUrl: config.apiBase,
        fetchImpl: config.fetchImpl,
      });
      const gatewayUrl = await resolveGatewayUrl(config, api);
      const ready = createReadySignal();
      const gateway = new QQGateway({
        url: gatewayUrl,
        token: () => tokens.get(),
        intents: config.intents ?? DEFAULT_INTENTS,
        socketFactory: config.socketFactory,
        timers: runtime.timers,
        heartbeatTimeoutMs: config.heartbeatTimeoutMs,
        log: runtime.log,
        onReady: () => ready.resolve(),
        onDispatch: (event, data) => {
          const message = normalizeDispatch(event, data, { appId: config.appId, now });
          if (!message) return;
          if (message.channel.type === "group") {
            tracker.recordInbound({ groupId: message.channel.id, msgId: message.id });
          }
          void Promise.resolve(runtime.emitMessage(message)).catch((error) => {
            runtime.log("adapter-qq-official: emitMessage failed", error);
          });
        },
      });
      await gateway.connect();
      const bot: QQOfficialBot = {
        id: config.appId,
        send: (message) => sendBotMessage(api, message, tracker),
        close: async () => {
          ready.reject(new Error("adapter-qq-official: gateway closed before READY"));
          gateway.close();
          tracker.clear();
        },
        ready: ready.promise,
      };
      return bot;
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
