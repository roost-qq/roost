// SPDX-License-Identifier: MPL-2.0
/**
 * Kernel module definition for the OpenAI-compatible AI provider.
 */
import type { Context, ModuleDefinition } from "@roost/kernel";
import { CONTRACTS } from "@roost/sdk";
import { OpenAiCompatibleClient } from "./client.js";
import type { OpenAiCompatibleConfig } from "./config.js";

export const SERVICE_NAME = CONTRACTS.aiChat;

export const openAiCompatibleModule: ModuleDefinition<OpenAiCompatibleConfig> = {
  name: "ai-provider-openai-compatible",
  apply(ctx: Context, config: OpenAiCompatibleConfig) {
    const client = new OpenAiCompatibleClient(config);
    const remove = ctx.provide(CONTRACTS.aiChat, client);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      client.dispose();
      remove();
    };
  },
};
