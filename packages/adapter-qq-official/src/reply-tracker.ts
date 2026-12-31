// SPDX-License-Identifier: MPL-2.0
/**
 * Tracks inbound group messages for QQ passive reply semantics: per
 * (group, inbound msg_id) state, duplicate-inbound dedup, atomic quota
 * reservation with commit/release and monotonically increasing msg_seq.
 */
// QQ official group passive reply rule: an inbound group message id (msg_id) may
// be used to reply passively within 5 minutes, at most 5 replies per inbound message.
export const PASSIVE_REPLY_WINDOW_MS = 300_000;
export const MAX_PASSIVE_REPLIES = 5;
const MAX_TRACKED_STATES = 1024;
const MAX_SEEN_INBOUND = 2048;
const MAX_TRACKED_GROUPS = 512;
interface GroupReplyState {
  groupId: string;
  msgId: string;
  receivedAt: number;
  autoReplies: number;
  inFlight: number;
  nextSeq: number;
}
export interface GroupReplyInbound { groupId: string; msgId: string; }
export interface GroupReplyTarget { groupId: string; }
export interface PassiveReplyReservation {
  msgId: string;
  msgSeq: number;
  commit(): void;
  release(): void;
}
export interface GroupReplyTracker {
  recordInbound(input: GroupReplyInbound): void;
  /** Remaining automatic passive slots (0 when untracked/expired/exhausted). */
  availableAutoReplies(input: GroupReplyTarget): number;
  reserveAutoReply(input: GroupReplyTarget): PassiveReplyReservation | undefined;
  reserveExplicitReply(input: GroupReplyInbound): PassiveReplyReservation;
  clear(): void;
}
function stateKey(input: GroupReplyInbound): string {
  return JSON.stringify([input.groupId, input.msgId]);
}
function setBounded<K, V>(input: { map: Map<K, V>; key: K; value: V; max: number }): void {
  const { map, key, value, max } = input;
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}
function createState(input: { groupId: string; msgId: string; receivedAt: number }): GroupReplyState {
  return { groupId: input.groupId, msgId: input.msgId, receivedAt: input.receivedAt, autoReplies: 0, inFlight: 0, nextSeq: 1 };
}
function reservationFor(input: { state: GroupReplyState; msgSeq: number; consumesQuota: boolean }): PassiveReplyReservation {
  const { state, msgSeq, consumesQuota } = input;
  let settled = false;
  return {
    msgId: state.msgId,
    msgSeq,
    commit(): void {
      if (settled) return;
      settled = true;
      if (!consumesQuota) return;
      state.inFlight = Math.max(0, state.inFlight - 1);
      state.autoReplies += 1;
    },
    release(): void {
      if (settled) return;
      settled = true;
      if (consumesQuota) state.inFlight = Math.max(0, state.inFlight - 1);
    },
  };
}
export function createGroupReplyTracker(now: () => number = Date.now): GroupReplyTracker {
  const states = new Map<string, GroupReplyState>();
  const latest = new Map<string, GroupReplyState>();
  const seenInbound = new Map<string, true>();
  return {
    recordInbound(input: GroupReplyInbound): void {
      if (!input.groupId || !input.msgId) return;
      const key = stateKey(input);
      if (seenInbound.has(key)) return;
      setBounded({ map: seenInbound, key, value: true, max: MAX_SEEN_INBOUND });
      let state = states.get(key);
      if (!state) {
        state = createState({ groupId: input.groupId, msgId: input.msgId, receivedAt: now() });
      } else {
        state.receivedAt = now();
        state.autoReplies = 0;
        state.inFlight = 0;
      }
      setBounded({ map: states, key, value: state, max: MAX_TRACKED_STATES });
      setBounded({ map: latest, key: input.groupId, value: state, max: MAX_TRACKED_GROUPS });
    },
    availableAutoReplies(input: GroupReplyTarget): number {
      const state = latest.get(input.groupId);
      if (!state) return 0;
      if (now() - state.receivedAt > PASSIVE_REPLY_WINDOW_MS) return 0;
      return Math.max(0, MAX_PASSIVE_REPLIES - state.autoReplies - state.inFlight);
    },
    reserveAutoReply(input: GroupReplyTarget): PassiveReplyReservation | undefined {
      const state = latest.get(input.groupId);
      if (!state) return undefined;
      if (now() - state.receivedAt > PASSIVE_REPLY_WINDOW_MS) return undefined;
      if (state.autoReplies + state.inFlight >= MAX_PASSIVE_REPLIES) return undefined;
      state.inFlight += 1;
      const msgSeq = state.nextSeq;
      state.nextSeq += 1;
      return reservationFor({ state, msgSeq, consumesQuota: true });
    },
    reserveExplicitReply(input: GroupReplyInbound): PassiveReplyReservation {
      const key = stateKey(input);
      let state = states.get(key);
      if (!state) {
        state = createState({ groupId: input.groupId, msgId: input.msgId, receivedAt: now() });
        setBounded({ map: states, key, value: state, max: MAX_TRACKED_STATES });
      }
      const msgSeq = state.nextSeq;
      state.nextSeq += 1;
      return reservationFor({ state, msgSeq, consumesQuota: false });
    },
    clear(): void {
      states.clear();
      latest.clear();
      seenInbound.clear();
    },
  };
}
