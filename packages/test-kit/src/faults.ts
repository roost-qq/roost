// SPDX-License-Identifier: MPL-2.0
/**
 * Deterministic fault-injection helpers (R-006 / R-007 / R-009):
 * faulty KV storage, never-settling promises / manual deferreds, and a
 * partial-install module factory that fails at a chosen step.
 */
import type { ModuleDefinition } from "@roost/kernel";
import type { StorageKvService } from "@roost/sdk";

export type KvFaultOp = "get" | "set" | "delete" | "list" | "clear" | "close";

export interface FaultyKvCall {
  op: KvFaultOp;
  namespace?: string;
  key?: string;
  failed: boolean;
}

export interface FaultyKvOptions {
  /** true = always fail; number = fail only on the nth call (1-based) for that op. */
  fail?: Partial<Record<KvFaultOp, boolean | number>>;
  message?: string;
}

export interface FaultyKv extends StorageKvService {
  readonly calls: FaultyKvCall[];
  /** Set the fault mode for an op (true = always, number = nth call, false = clear). */
  fail(op: KvFaultOp, mode?: boolean | number): void;
  /** Clear faults (all ops, or one op) and reset the affected call counters. */
  recover(op?: KvFaultOp): void;
}

export function createFaultyKv(options: FaultyKvOptions = {}): FaultyKv {
  const store = new Map<string, Map<string, string>>();
  const faults: Partial<Record<KvFaultOp, boolean | number>> = { ...options.fail };
  const counters: Partial<Record<KvFaultOp, number>> = {};
  const calls: FaultyKvCall[] = [];
  const message = options.message ?? "faulty-kv: injected failure";

  function gate(op: KvFaultOp, namespace?: string, key?: string): void {
    const next = (counters[op] ?? 0) + 1;
    counters[op] = next;
    const mode = faults[op];
    const failed = mode === true || (typeof mode === "number" && mode === next);
    calls.push({ op, namespace, key, failed });
    if (!failed) return;
    const error = new Error(`${message} (${op})`) as Error & { code?: string };
    error.code = "ROOST-E-FAULT-001";
    throw error;
  }

  return {
    calls,
    fail(op, mode = true) {
      counters[op] = 0;
      if (mode === false) delete faults[op];
      else faults[op] = mode;
    },
    recover(op) {
      if (op === undefined) {
        for (const key of Object.keys(faults)) delete faults[key as KvFaultOp];
        for (const key of Object.keys(counters)) delete counters[key as KvFaultOp];
        return;
      }
      delete faults[op];
      delete counters[op];
    },
    async get(namespace, key) {
      gate("get", namespace, key);
      return store.get(namespace)?.get(key);
    },
    async set(namespace, key, value) {
      gate("set", namespace, key);
      let bucket = store.get(namespace);
      if (!bucket) {
        bucket = new Map();
        store.set(namespace, bucket);
      }
      bucket.set(key, value);
    },
    async delete(namespace, key) {
      gate("delete", namespace, key);
      return store.get(namespace)?.delete(key) ?? false;
    },
    async list(namespace, prefix = "") {
      gate("list", namespace, prefix);
      const bucket = store.get(namespace);
      if (!bucket) return [];
      const entries: Array<{ key: string; value: string }> = [];
      for (const [key, value] of bucket) {
        if (key.startsWith(prefix)) entries.push({ key, value });
      }
      return entries;
    },
    async clear(namespace) {
      gate("clear", namespace);
      if (namespace === undefined) store.clear();
      else store.delete(namespace);
    },
    async close() {
      gate("close");
    },
  };
}

export interface Deferred<T = void> {
  readonly promise: Promise<T>;
  readonly settled: boolean;
  resolve(value?: T | PromiseLike<T>): void;
  reject(reason?: unknown): void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let settled = false;
  let resolve!: (value?: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = (value) => {
      settled = true;
      res(value as T);
    };
    reject = (reason) => {
      settled = true;
      rej(reason);
    };
  });
  return {
    promise,
    get settled() {
      return settled;
    },
    resolve: (value) => resolve(value),
    reject: (reason) => reject(reason),
  };
}

/** A promise that never settles (no handles, so pending tests still exit). */
export function neverSettles<T = never>(): Promise<T> {
  return new Promise<T>(() => {});
}

export interface PartialInstallOptions {
  name?: string;
  /** Ordered step names; default ["provide", "on", "effect"]. */
  steps?: string[];
  /** 1-based step index to throw at; > steps.length throws after all steps. */
  failAt?: number;
  error?: Error;
}

export interface PartialInstallModule {
  module: ModuleDefinition;
  readonly executed: string[];
  readonly cleaned: string[];
  readonly hits: string[];
}

export function createPartialInstallModule(options: PartialInstallOptions = {}): PartialInstallModule {
  const name = options.name ?? "partial";
  const steps = options.steps ?? ["provide", "on", "effect"];
  const executed: string[] = [];
  const cleaned: string[] = [];
  const hits: string[] = [];
  const module: ModuleDefinition = {
    name: `partial-install-${name}`,
    apply(ctx) {
      for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index]!;
        if (options.failAt === index + 1) {
          throw options.error ?? new Error(`partial-install: ${name} failed at step ${options.failAt} (${step})`);
        }
        executed.push(step);
        ctx.provide(`partial.${name}.${index + 1}@1`, { step });
        ctx.on(`partial.${name}.${step}`, () => hits.push(step));
        ctx.effect(() => () => {
          cleaned.push(step);
        });
      }
      if (options.failAt !== undefined && options.failAt > steps.length) {
        throw options.error ?? new Error(`partial-install: ${name} failed after step ${steps.length}`);
      }
      return () => {
        cleaned.push("module");
      };
    },
  };
  return { module, executed, cleaned, hits };
}
