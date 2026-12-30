// SPDX-License-Identifier: MPL-2.0
/**
 * Tracks the latest inbound group message so outbound group messages can use
 * QQ passive reply semantics when no explicit reply segment is present.
 */

// QQ official group passive reply rule: an inbound group message id (msg_id) may
// be used to reply passively within 5 minutes, at most 5 replies per inbound message.
export const PASSIVE_REPLY_WINDOW_MS = 300_000;
export const MAX_PASSIVE_REPLIES = 5;

interface GroupReplyState {
  msgId: string;
  receivedAt: number;
  autoReplies: number;
}

export interface PassiveReplyDecision {
  msgId: string;
  state: GroupReplyState;
}

export interface GroupReplyTracker {
  recordInbound(groupId: string, msgId: string): void;
  resolveAutoReplyMsgId(groupId: string): PassiveReplyDecision | undefined;
  confirmAutoReply(state: GroupReplyState): void;
}

export function createGroupReplyTracker(now: () => number = Date.now): GroupReplyTracker {
  const latest = new Map<string, GroupReplyState>();
  return {
    recordInbound(groupId: string, msgId: string): void {
      if (!groupId || !msgId) return;
      latest.set(groupId, { msgId, receivedAt: now(), autoReplies: 0 });
    },
    resolveAutoReplyMsgId(groupId: string): PassiveReplyDecision | undefined {
      const state = latest.get(groupId);
      if (!state) return undefined;
      if (now() - state.receivedAt > PASSIVE_REPLY_WINDOW_MS) return undefined;
      if (state.autoReplies >= MAX_PASSIVE_REPLIES) return undefined;
      return { msgId: state.msgId, state };
    },
    confirmAutoReply(state: GroupReplyState): void {
      state.autoReplies += 1;
    },
  };
}
