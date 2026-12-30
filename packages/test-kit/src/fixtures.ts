// SPDX-License-Identifier: MPL-2.0
/**
 * Message fixture factories shared by the sandbox adapter and scenarios.
 */
import type { Message } from "@roost/sdk";

export const DEFAULT_APP_ID = "test-app";
export const DEFAULT_PLATFORM = "qq-official";

export interface C2CInput {
  id: string;
  content: string;
  sender: string;
  channel?: string;
  appId?: string;
  platform?: string;
  timestamp?: number;
}

export interface GroupAtInput {
  id: string;
  content: string;
  sender: string;
  groupId: string;
  appId?: string;
  platform?: string;
  timestamp?: number;
}

export function makeMessage(overrides: Partial<Message> = {}): Message {
  const base: Message = {
    id: "m1",
    platform: DEFAULT_PLATFORM,
    botId: DEFAULT_APP_ID,
    channel: { id: "c1", type: "private" },
    sender: { id: "u1" },
    segments: [{ type: "text", text: "hello" }],
    timestamp: 1,
  };
  return { ...base, ...overrides };
}

export function makeC2C(input: C2CInput): Message {
  return makeMessage({
    id: input.id,
    platform: input.platform ?? DEFAULT_PLATFORM,
    botId: input.appId ?? DEFAULT_APP_ID,
    channel: { id: input.channel ?? input.sender, type: "private" },
    sender: { id: input.sender },
    segments: [{ type: "text", text: input.content }],
    timestamp: input.timestamp ?? 0,
  });
}

export function makeGroupAt(input: GroupAtInput): Message {
  return makeMessage({
    id: input.id,
    platform: input.platform ?? DEFAULT_PLATFORM,
    botId: input.appId ?? DEFAULT_APP_ID,
    channel: { id: input.groupId, type: "group" },
    sender: { id: input.sender },
    segments: [{ type: "text", text: input.content }],
    timestamp: input.timestamp ?? 0,
  });
}
