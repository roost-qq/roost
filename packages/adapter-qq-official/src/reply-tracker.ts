// SPDX-License-Identifier: MPL-2.0
/**
 * Tracks inbound group messages for QQ passive reply semantics: per
 * (group, inbound msg_id) state, duplicate-inbound dedup, one shared 5-reply
 * / 5-minute quota for automatic AND explicit replies (per the official
 * send-receive API), atomic reservation with commit/release and a
 * monotonically increasing msg_seq per msg_id.
 *
 * Cache consistency: `states` is the single source of truth; `latestKeys`
 * only maps a group to a state key. Eviction never silently re-creates a
 * state: the evicted seq watermark is burned, a re-recorded msg_id resumes
 * the watermark and conservatively re-enters with no passive quota while the
 * burned record may still be inside the reply window. Explicit reservations
 * for untracked/expired/exhausted msg_ids fail safe (undefined → the sender
 * degrades to a proactive message) instead of resetting msg_seq to 1.
 *
 * Fail-closed under capacity pressure (063): the burned cache is bounded too.
 * When a burned record that may still be inside the reply window is itself
 * evicted, that group's safe next seq becomes unknowable, so the group is
 * marked "uncertain" until the window must have expired; states re-acquired
 * in an uncertain group regain no passive quota (senders degrade to
 * proactive) instead of risking a re-allocated msg_seq. Uncertainty is
 * bounded by group count and self-expires with the reply window.
 */
// QQ official group passive reply rule: an inbound group message id (msg_id) may
// be used to reply passively within 5 minutes, at most 5 replies per inbound message.
export const PASSIVE_REPLY_WINDOW_MS = 300_000;
export const MAX_PASSIVE_REPLIES = 5;
const MAX_TRACKED_STATES = 1024;
const MAX_SEEN_INBOUND = 2048;
const MAX_TRACKED_GROUPS = 512;
const MAX_BURNED_STATES = 2048;
/** Upper bound for per-group uncertainty marks (fail-closed after burn eviction). */
const MAX_UNCERTAIN_GROUPS = 512;
interface GroupReplyState {
  groupId: string;
  msgId: string;
  receivedAt: number;
  used: number;
  inFlight: number;
  nextSeq: number;
}
/** Seq watermark burned when a tracked state is evicted from the bounded cache. */
interface BurnedState {
  groupId: string;
  seq: number;
  at: number;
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
  /** Remaining passive slots for the group's latest inbound (0 when untracked/expired/exhausted). */
  availableAutoReplies(input: GroupReplyTarget): number;
  reserveAutoReply(input: GroupReplyTarget): PassiveReplyReservation | undefined;
  /** Remaining shared passive slots for one specific inbound message. */
  availableReplies(input: GroupReplyInbound): number;
  /**
   * Reserve one passive slot replying to a specific inbound message; shares
   * the quota/window with automatic replies. Returns undefined (never throws,
   * never re-creates state) when the msg_id is untracked, outside the window
   * or its quota is exhausted — callers degrade to a proactive send.
   */
  reserveExplicitReply(input: GroupReplyInbound): PassiveReplyReservation | undefined;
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
function createState(input: { groupId: string; msgId: string; receivedAt: number; used: number; nextSeq: number }): GroupReplyState {
  return { groupId: input.groupId, msgId: input.msgId, receivedAt: input.receivedAt, used: input.used, inFlight: 0, nextSeq: input.nextSeq };
}
function isExpired(input: { state: GroupReplyState; at: number }): boolean {
  return input.at - input.state.receivedAt > PASSIVE_REPLY_WINDOW_MS;
}
function remainingSlots(input: { state: GroupReplyState; at: number }): number {
  if (isExpired(input)) return 0;
  return Math.max(0, MAX_PASSIVE_REPLIES - input.state.used - input.state.inFlight);
}
export function createGroupReplyTracker(now: () => number = Date.now): GroupReplyTracker {
  const states = new Map<string, GroupReplyState>();
  const latestKeys = new Map<string, string>();
  const seenInbound = new Map<string, true>();
  const burned = new Map<string, BurnedState>();
  const uncertain = new Map<string, number>();
  /** Mark the group uncertain until a live-window burn lost at `at` must have expired. */
  function markUncertain(input: { groupId: string; at: number }): void {
    const until = input.at + PASSIVE_REPLY_WINDOW_MS;
    const existing = uncertain.get(input.groupId);
    if (existing !== undefined && existing >= until) return;
    setBounded({ map: uncertain, key: input.groupId, value: until, max: MAX_UNCERTAIN_GROUPS });
  }
  /** True while a lost (evicted) live-window watermark may still cover this group. */
  function isGroupUncertain(groupId: string): boolean {
    const until = uncertain.get(groupId);
    if (until === undefined) return false;
    if (now() >= until) {
      uncertain.delete(groupId);
      return false;
    }
    return true;
  }
  /**
   * Insert a burned watermark and keep the cache bounded. When the bounded
   * burned cache itself evicts a record that may still be inside the reply
   * window, the group becomes uncertain (fail-closed): the seq watermark is
   * unknowable, so states re-acquired there regain no passive quota instead
   * of risking a re-allocated msg_seq.
   */
  function recordBurned(state: GroupReplyState, key: string): void {
    burned.set(key, { groupId: state.groupId, seq: state.nextSeq, at: now() });
    while (burned.size > MAX_BURNED_STATES) {
      const oldestKey = burned.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = burned.get(oldestKey)!;
      burned.delete(oldestKey);
      if (now() - oldest.at <= PASSIVE_REPLY_WINDOW_MS) markUncertain({ groupId: oldest.groupId, at: oldest.at });
    }
  }
  /** Burn the seq watermark of the oldest state; active-window quota is not restored on re-record. */
  function evictOverflow(): void {
    while (states.size > MAX_TRACKED_STATES) {
      const oldestKey = states.keys().next().value;
      if (oldestKey === undefined) break;
      const state = states.get(oldestKey)!;
      states.delete(oldestKey);
      recordBurned(state, oldestKey);
      if (latestKeys.get(state.groupId) === oldestKey) latestKeys.delete(state.groupId);
    }
  }
  function reserve(input: { state: GroupReplyState; key: string }): PassiveReplyReservation {
    const { state, key } = input;
    state.inFlight += 1;
    const msgSeq = state.nextSeq;
    state.nextSeq += 1;
    // LRU bump: re-insert without trimming (the size cannot grow here).
    if (states.has(key)) states.delete(key);
    states.set(key, state);
    let settled = false;
    return {
      msgId: state.msgId,
      msgSeq,
      commit(): void {
        if (settled) return;
        settled = true;
        state.inFlight = Math.max(0, state.inFlight - 1);
        state.used += 1;
      },
      release(): void {
        if (settled) return;
        settled = true;
        state.inFlight = Math.max(0, state.inFlight - 1);
      },
    };
  }
  /**
   * Return the tracked state for `key` or re-acquire one after eviction:
   * a surviving burned seq watermark is resumed (with no passive quota while
   * it may still be inside the reply window). When the burned record was
   * itself evicted while live, the group is uncertain: the re-acquired state
   * conservatively regains no passive quota instead of trusting seq 1.
   */
  function acquireState(input: { key: string; inbound: GroupReplyInbound }): GroupReplyState {
    const existing = states.get(input.key);
    if (existing) return existing;
    const at = now();
    const burn = burned.get(input.key);
    if (burn !== undefined) {
      burned.delete(input.key);
      return createState({
        groupId: input.inbound.groupId,
        msgId: input.inbound.msgId,
        receivedAt: at,
        used: at - burn.at <= PASSIVE_REPLY_WINDOW_MS ? MAX_PASSIVE_REPLIES : 0,
        nextSeq: burn.seq,
      });
    }
    return createState({
      groupId: input.inbound.groupId,
      msgId: input.inbound.msgId,
      receivedAt: at,
      used: isGroupUncertain(input.inbound.groupId) ? MAX_PASSIVE_REPLIES : 0,
      nextSeq: 1,
    });
  }
  return {
    recordInbound(input: GroupReplyInbound): void {
      if (!input.groupId || !input.msgId) return;
      const key = stateKey(input);
      if (seenInbound.has(key)) return;
      setBounded({ map: seenInbound, key, value: true, max: MAX_SEEN_INBOUND });
      const state = acquireState({ key, inbound: input });
      // Plain insert (no trimming): evictOverflow below burns seq watermarks
      // for every overflowed state, so eviction never happens silently.
      if (states.has(key)) states.delete(key);
      states.set(key, state);
      setBounded({ map: latestKeys, key: input.groupId, value: key, max: MAX_TRACKED_GROUPS });
      evictOverflow();
    },
    availableReplies(input: GroupReplyInbound): number {
      const state = states.get(stateKey(input));
      if (state === undefined) return 0;
      return remainingSlots({ state, at: now() });
    },
    availableAutoReplies(input: GroupReplyTarget): number {
      const key = latestKeys.get(input.groupId);
      const state = key === undefined ? undefined : states.get(key);
      if (state === undefined) return 0;
      return remainingSlots({ state, at: now() });
    },
    reserveAutoReply(input: GroupReplyTarget): PassiveReplyReservation | undefined {
      const key = latestKeys.get(input.groupId);
      const state = key === undefined ? undefined : states.get(key);
      if (state === undefined || remainingSlots({ state, at: now() }) <= 0) return undefined;
      return reserve({ state, key: key! });
    },
    reserveExplicitReply(input: GroupReplyInbound): PassiveReplyReservation | undefined {
      const key = stateKey(input);
      const state = states.get(key);
      if (state === undefined || remainingSlots({ state, at: now() }) <= 0) return undefined;
      return reserve({ state, key });
    },
    clear(): void {
      states.clear();
      latestKeys.clear();
      seenInbound.clear();
      burned.clear();
      uncertain.clear();
    },
  };
}
