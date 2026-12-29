// SPDX-License-Identifier: MPL-2.0
/**
 * AdapterSpec factory for the official QQ bot platform.
 */
import type { AdapterBot, AdapterRuntime, AdapterSpec, Message } from "@roost/sdk";
import { AccessTokenProvider } from "./access-token.js";
import { QQGateway, type QQGatewaySocket } from "./gateway.js";
import { normalizeDispatch } from "./inbound.js";
import { QQOpenApi } from "./openapi.js";
import { toQQPayload, type QQOutboundPayload } from "./outbound.js";

export interface QQOfficialOptions {
  appId: string;
  clientSecret: string;
  intents?: number;
  wsUrl?: string;
  apiBase?: string;
  tokenEndpoint?: string;
  fetchImpl?: typeof fetch;
  socketFactory?: (url: string) => QQGatewaySocket;
}

export const PLATFORM = "qq-official";
export const DEFAULT_INTENTS = 1 << 25;

function mergeOptions(defaults: Partial<QQOfficialOptions>, config: QQOfficialOptions): QQOfficialOptions {
  const merged: QQOfficialOptions = {
    appId: config.appId ?? defaults.appId ?? "",
    clientSecret: config.clientSecret ?? defaults.clientSecret ?? "",
  };
  const intents = config.intents ?? defaults.intents;
  const wsUrl = config.wsUrl ?? defaults.wsUrl;
  const apiBase = config.apiBase ?? defaults.apiBase;
  const tokenEndpoint = config.tokenEndpoint ?? defaults.tokenEndpoint;
  const fetchImpl = config.fetchImpl ?? defaults.fetchImpl;
  const socketFactory = config.socketFactory ?? defaults.socketFactory;
  if (intents !== undefined) merged.intents = intents;
  if (wsUrl !== undefined) merged.wsUrl = wsUrl;
  if (apiBase !== undefined) merged.apiBase = apiBase;
  if (tokenEndpoint !== undefined) merged.tokenEndpoint = tokenEndpoint;
  if (fetchImpl !== undefined) merged.fetchImpl = fetchImpl;
  if (socketFactory !== undefined) merged.socketFactory = socketFactory;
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

function sendBotMessage(api: QQOpenApi, message: Message): Promise<{ id: string }> {
  const payload: QQOutboundPayload = toQQPayload(message);
  if (message.channel.type === "group") {
    return api.sendGroupMessage(message.channel.id, payload).then((receipt) => ({ id: receipt.id ?? "" }));
  }
  if (message.channel.type === "private") {
    return api.sendPrivateMessage(message.channel.id, payload).then((receipt) => ({ id: receipt.id ?? "" }));
  }
  return Promise.reject(new Error(`adapter-qq-official: unsupported channel type "${message.channel.type}"`));
}

export function createQQOfficialSpec(defaults: Partial<QQOfficialOptions> = {}): AdapterSpec<QQOfficialOptions> {
  return {
    platform: PLATFORM,
    name: "adapter-qq-official",
    events: ["message.received"],
    async connect(rawConfig: QQOfficialOptions, runtime: AdapterRuntime): Promise<AdapterBot> {
      const config = mergeOptions(defaults, rawConfig);
      validateConfig(config);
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
      const gateway = new QQGateway({
        url: gatewayUrl,
        token: () => tokens.get(),
        intents: config.intents ?? DEFAULT_INTENTS,
        socketFactory: config.socketFactory,
        timers: runtime.timers,
        log: runtime.log,
        onDispatch: (event, data) => {
          const message = normalizeDispatch(event, data, { appId: config.appId });
          if (!message) return;
          void Promise.resolve(runtime.emitMessage(message)).catch((error) => {
            runtime.log("adapter-qq-official: emitMessage failed", error);
          });
        },
      });
      await gateway.connect();
      return {
        id: config.appId,
        send: (message) => sendBotMessage(api, message),
        close: async () => {
          gateway.close();
        },
      };
    },
  };
}
