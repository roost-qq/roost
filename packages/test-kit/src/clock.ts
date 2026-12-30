// SPDX-License-Identifier: MPL-2.0
/**
 * Deterministic virtual clock for scenario tests.
 */
export interface VirtualClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
  advance(ms: number): Promise<void>;
  pending(): number;
}

interface ScheduledTimer {
  id: number;
  at: number;
  fn: () => void;
}

function normalizeDelay(ms: number): number {
  return Number.isFinite(ms) ? Math.max(0, ms) : 0;
}

function isEarlier(candidate: ScheduledTimer, best: ScheduledTimer | undefined): boolean {
  if (!best) return true;
  if (candidate.at !== best.at) return candidate.at < best.at;
  return candidate.id < best.id;
}

export function createVirtualClock(startMs = 0): VirtualClock {
  let nowMs = Number.isFinite(startMs) ? startMs : 0;
  let nextId = 1;
  const timers = new Map<number, ScheduledTimer>();

  function nextDue(target: number): ScheduledTimer | undefined {
    let best: ScheduledTimer | undefined;
    for (const timer of timers.values()) {
      if (timer.at > target) continue;
      if (isEarlier(timer, best)) best = timer;
    }
    return best;
  }

  return {
    now: () => nowMs,
    setTimeout(fn: () => void, ms: number): number {
      const timer: ScheduledTimer = {
        id: nextId++,
        at: nowMs + normalizeDelay(ms),
        fn,
      };
      timers.set(timer.id, timer);
      return timer.id;
    },
    clearTimeout(id: number): void {
      timers.delete(id);
    },
    pending: () => timers.size,
    async advance(ms: number): Promise<void> {
      const target = nowMs + normalizeDelay(ms);
      for (;;) {
        const timer = nextDue(target);
        if (!timer) break;
        timers.delete(timer.id);
        nowMs = Math.max(nowMs, timer.at);
        timer.fn();
        await Promise.resolve();
      }
      nowMs = Math.max(nowMs, target);
    },
  };
}
