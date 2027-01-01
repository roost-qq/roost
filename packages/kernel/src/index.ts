// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/kernel — headless runtime kernel.
 *
 * Reversible effects, dependency-injected services and a fiber lifecycle
 * (PENDING -> LOADING -> ACTIVE -> UNLOADING -> DISPOSED).
 * Zero runtime dependencies: Node built-ins and Web standards only.
 */
export type Disposer = () => void | Promise<void>;

export type FiberState = "PENDING" | "LOADING" | "ACTIVE" | "UNLOADING" | "DISPOSED";

export interface ModuleDefinition<C = unknown> {
  name: string;
  /** Service names that must be provided before apply() runs. */
  inject?: string[];
  apply(ctx: Context, config: C): void | Disposer | Promise<void | Disposer>;
}

export interface Fiber {
  readonly id: number;
  readonly name: string;
  readonly state: FiberState;
  readonly config: unknown;
  /**
   * Resolves once the fiber is ACTIVE. If apply throws or rejects, the kernel
   * rolls the fiber back and then rejects `ready` with the original error.
   * An internal handler is attached so ignoring `ready` never triggers an
   * unhandledRejection; callers may still await it to observe failures.
   */
  readonly ready: Promise<void>;
  dispose(): Promise<void>;
}

export interface Context {
  readonly root: Context;
  provide<T>(name: string, value: T): Disposer;
  get<T = unknown>(name: string): T | undefined;
  has(name: string): boolean;
  on(event: string, handler: (...args: unknown[]) => void): Disposer;
  emit(event: string, ...args: unknown[]): void;
  effect(setup: () => Disposer | void): Disposer;
  plugin<C>(mod: ModuleDefinition<C>, config?: C): Fiber;
  readonly fibers: readonly Fiber[];
  dispose(): Promise<void>;
}

type Listener = (...args: unknown[]) => void;

interface ServiceEntry {
  readonly token: symbol;
  readonly value: unknown;
}

interface ListenerEntry {
  readonly handler: Listener;
}

interface FiberImpl extends Fiber {
  state: FiberState;
  disposers: Disposer[];
  children: Set<FiberImpl>;
  pending: boolean;
  owner: Kernel;
  resolveReady: () => void;
  rejectReady: (error: unknown) => void;
  /** Shared in-flight unload promise (resolves with collected cleanup errors). */
  activeUnload?: Promise<unknown[]>;
  /** Single-flight public dispose promise for this fiber. */
  disposePromise?: Promise<void>;
}

interface ReadyDeferred {
  ready: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

function createReadyDeferred(): ReadyDeferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const ready = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Keep an internal rejection handler: callers that ignore `ready` must not
  // produce unhandledRejection; awaiting `ready` still observes the error.
  ready.catch(() => {});
  return { ready, resolve, reject };
}

function attachRollbackErrors(error: unknown, errors: unknown[]): void {
  if (errors.length === 0) return;
  if (typeof error !== "object" || error === null) return;
  try {
    Object.defineProperty(error, "rollbackErrors", {
      value: errors,
      enumerable: false,
      configurable: true,
    });
  } catch {
    /* frozen/non-extensible error: the original error still propagates */
  }
}

const REGISTRATION_BLOCKING_STATES: ReadonlySet<FiberState> = new Set(["UNLOADING", "DISPOSED"]);

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

function disposedBeforeReadyError(fiber: FiberImpl): Error {
  return new Error(`kernel: fiber "${fiber.name}" disposed before ready`);
}

/**
 * Aggregate cleanup failures without leaking error messages into the wrapper
 * message: a single failure propagates unchanged; multiple failures become an
 * AggregateError whose `errors` array keeps every original value.
 */
function aggregateCleanupErrors(errors: unknown[], target: string): unknown {
  if (errors.length === 1) return errors[0];
  return new AggregateError(errors, `kernel: ${errors.length} cleanup errors while disposing ${target}`);
}

function runSyncDisposers(disposers: Disposer[], errors: unknown[]): void {
  for (const disposer of disposers) {
    try {
      const result = disposer();
      if (isPromiseLike(result)) void Promise.resolve(result).catch(() => {});
    } catch (error) {
      errors.push(error);
    }
  }
}

export class Kernel implements Context {
  readonly root: Context = this;
  private readonly services = new Map<string, ServiceEntry>();
  private readonly listeners = new Map<string, Set<ListenerEntry>>();
  private readonly fiberSet = new Set<FiberImpl>();
  private readonly disposers: Disposer[] = [];
  private nextFiberId = 1;
  private disposed = false;
  private disposePromise?: Promise<void>;

  private readonly parent?: { fiber: FiberImpl };

  constructor(parent?: { fiber: FiberImpl }) {
    this.parent = parent;
  }

  get fibers(): readonly Fiber[] {
    return [...this.fiberSet];
  }

  provide<T>(name: string, value: T): Disposer {
    this.assertRegistrationAllowed(`provide "${name}"`);
    if (this.services.has(name)) throw new Error(`kernel: service "${name}" already provided`);
    const token = Symbol(name);
    this.services.set(name, { token, value });
    const disposer = this.track(() => {
      const current = this.services.get(name);
      if (current?.token === token) this.services.delete(name);
    }, false);
    // Track the cleanup BEFORE activating pending dependents: if activation
    // fails, the caller's rollback path must still remove this service.
    this.activatePending();
    return disposer;
  }

  get<T = unknown>(name: string): T | undefined {
    return this.services.get(name)?.value as T | undefined;
  }

  has(name: string): boolean {
    return this.services.has(name);
  }

  on(event: string, handler: Listener): Disposer {
    this.assertRegistrationAllowed(`listen to "${event}"`);
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const entry: ListenerEntry = { handler };
    set.add(entry);
    return this.track(() => {
      const current = this.listeners.get(event);
      if (!current) return;
      current.delete(entry);
      if (current.size === 0 && this.listeners.get(event) === current) this.listeners.delete(event);
    }, false);
  }

  emit(event: string, ...args: unknown[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const entry of [...set]) entry.handler(...args);
  }

  effect(setup: () => Disposer | void): Disposer {
    this.assertRegistrationAllowed("register effect");
    const cleanup = setup();
    if (typeof cleanup !== "function") return () => {};
    return this.track(cleanup, true);
  }

  plugin<C>(mod: ModuleDefinition<C>, config?: C): Fiber {
    this.assertRegistrationAllowed(`load plugin "${mod.name}"`);
    const deferred = createReadyDeferred();
    const fiber: FiberImpl = {
      id: this.nextFiberId++,
      name: mod.name,
      state: "PENDING",
      config,
      ready: deferred.ready,
      resolveReady: deferred.resolve,
      rejectReady: deferred.reject,
      disposers: [],
      children: new Set(),
      pending: true,
      owner: this,
      dispose: () => this.disposeFiber(fiber),
    };
    this.fiberSet.add(fiber);
    this.parent?.fiber.children.add(fiber);
    const missing = (mod.inject ?? []).filter((name) => !this.services.has(name));
    if (missing.length === 0) {
      this.startFiber(fiber, mod);
    } else {
      fiber.pending = true;
      this.pendingFibers.set(fiber, mod);
    }
    return fiber;
  }

  private readonly pendingFibers = new Map<FiberImpl, ModuleDefinition>();

  private assertRegistrationAllowed(what: string): void {
    if (this.disposed) throw new Error(`kernel: context disposed, cannot ${what}`);
    const fiber = this.parent?.fiber;
    if (fiber === undefined) return;
    if (REGISTRATION_BLOCKING_STATES.has(fiber.state)) {
      throw new Error(`kernel: fiber "${fiber.name}" is ${fiber.state.toLowerCase()}, cannot ${what}`);
    }
  }

  private activatePending(): void {
    let firstError: unknown;
    let hasError = false;
    for (const [fiber, mod] of [...this.pendingFibers]) {
      // A nested activation during this loop may have already started this
      // fiber; never start the same waiting module twice.
      if (!this.pendingFibers.has(fiber)) continue;
      const missing = (mod.inject ?? []).filter((name) => !this.services.has(name));
      if (missing.length !== 0) continue;
      this.pendingFibers.delete(fiber);
      try {
        this.startFiber(fiber, mod);
      } catch (error) {
        if (!hasError) {
          firstError = error;
          hasError = true;
        }
      }
    }
    if (hasError) throw firstError;
  }

  private startFiber<C>(fiber: FiberImpl, mod: ModuleDefinition<C>): void {
    fiber.pending = false;
    fiber.state = "LOADING";
    const child = new Kernel({ fiber });
    // Share the root registry: a child context delegates services/events to its root.
    const shared = child as unknown as {
      services: Map<string, ServiceEntry>;
      listeners: Map<string, Set<ListenerEntry>>;
      pendingFibers: Map<FiberImpl, ModuleDefinition>;
      activatePending: () => void;
    };
    shared.services = this.services;
    shared.listeners = this.listeners;
    shared.pendingFibers = this.pendingFibers;
    shared.activatePending = () => this.activatePending();
    try {
      const result = mod.apply(child, fiber.config as C);
      if (isPromiseLike(result)) {
        Promise.resolve(result).then(
          (cleanup) => {
            void this.completeFiber(fiber, cleanup);
          },
          (error) => {
            void this.failFiber(fiber, error);
          },
        );
      } else {
        if (typeof result === "function") fiber.disposers.push(result);
        fiber.state = "ACTIVE";
        fiber.resolveReady();
      }
    } catch (error) {
      const rollbackErrors = this.rollbackFiberSync(fiber);
      attachRollbackErrors(error, rollbackErrors);
      fiber.rejectReady(error);
      throw error;
    }
  }

  private async completeFiber(fiber: FiberImpl, cleanup: unknown): Promise<void> {
    if (fiber.state === "LOADING") {
      if (typeof cleanup === "function") fiber.disposers.push(cleanup as Disposer);
      fiber.state = "ACTIVE";
      fiber.resolveReady();
      return;
    }
    // Disposed while the async apply was still pending: release the late
    // cleanup, then settle `ready` with a predictable rejection so callers
    // never observe a successful activation after disposal.
    if (typeof cleanup === "function") {
      try {
        await (cleanup as Disposer)();
      } catch {
        /* late cleanup errors are ignored; the fiber is already disposed */
      }
    }
    fiber.rejectReady(disposedBeforeReadyError(fiber));
  }

  private async failFiber(fiber: FiberImpl, error: unknown): Promise<void> {
    const rollbackErrors = await this.rollbackFiber(fiber);
    attachRollbackErrors(error, rollbackErrors);
    fiber.rejectReady(error);
  }

  private rollbackFiberSync(fiber: FiberImpl): unknown[] {
    if (fiber.state === "DISPOSED" || fiber.activeUnload) return [];
    const errors: unknown[] = [];
    fiber.state = "UNLOADING";
    fiber.pending = false;
    fiber.owner.pendingFibers.delete(fiber);
    fiber.owner.fiberSet.delete(fiber);
    fiber.owner.parent?.fiber.children.delete(fiber);
    try {
      const children = [...fiber.children].reverse();
      fiber.children.clear();
      for (const child of children) {
        try {
          errors.push(...child.owner.rollbackFiberSync(child));
        } catch (error) {
          errors.push(error);
        }
      }
      runSyncDisposers(fiber.disposers.splice(0).reverse(), errors);
    } finally {
      this.detachFiber(fiber);
    }
    return errors;
  }

  private async rollbackFiber(fiber: FiberImpl): Promise<unknown[]> {
    return this.startUnload(fiber, false);
  }

  private track(disposer: Disposer, once: boolean): Disposer {
    const list = this.parent ? this.parent.fiber.disposers : this.disposers;
    let active = true;
    let detached = false;
    const tracked: Disposer = () => {
      if (once && !active) return;
      if (once) active = false;
      if (!detached) {
        detached = true;
        const index = list.indexOf(tracked);
        if (index >= 0) list.splice(index, 1);
      }
      return disposer();
    };
    list.push(tracked);
    return tracked;
  }

  private detachFiber(fiber: FiberImpl): void {
    fiber.state = "DISPOSED";
    fiber.pending = false;
    fiber.owner.pendingFibers.delete(fiber);
    fiber.owner.fiberSet.delete(fiber);
    fiber.owner.parent?.fiber.children.delete(fiber);
  }

  /**
   * Single-flight unload core shared by fiber.dispose(), parent/context
   * cascade and apply-failure rollback. Never rejects; resolves with the
   * collected cleanup errors so each caller can decide how to surface them.
   * `onSettled` runs in the same turn as the final cleanup step so callers
   * observe the same microtask latency as a direct async unload.
   */
  private joinUnload(existing: Promise<unknown[]>, onSettled?: (errors: unknown[]) => void): Promise<unknown[]> {
    if (onSettled) void existing.then(onSettled);
    return existing;
  }

  private resolveDisposedUnload(onSettled?: (errors: unknown[]) => void): Promise<unknown[]> {
    if (onSettled) onSettled([]);
    return Promise.resolve([]);
  }

  private startUnload(
    fiber: FiberImpl,
    rejectReadyOnUnsettled: boolean,
    onSettled?: (errors: unknown[]) => void,
  ): Promise<unknown[]> {
    if (fiber.activeUnload) return this.joinUnload(fiber.activeUnload, onSettled);
    if (fiber.state === "DISPOSED") return this.resolveDisposedUnload(onSettled);
    let resolveErrors!: (errors: unknown[]) => void;
    const result = new Promise<unknown[]>((resolve) => {
      resolveErrors = resolve;
    });
    fiber.activeUnload = result;
    const settle = (errors: unknown[]): void => {
      if (fiber.activeUnload === result) fiber.activeUnload = undefined;
      if (onSettled) onSettled(errors);
      resolveErrors(errors);
    };
    void this.runUnload(fiber, rejectReadyOnUnsettled, settle);
    return result;
  }

  private async unloadChildFibers(fiber: FiberImpl, errors: unknown[]): Promise<void> {
    const children = [...fiber.children].reverse();
    fiber.children.clear();
    for (const child of children) {
      try {
        errors.push(...(await child.owner.startUnload(child, true)));
      } catch (error) {
        errors.push(error);
      }
    }
  }

  private async runUnload(
    fiber: FiberImpl,
    rejectReadyOnUnsettled: boolean,
    onSettled: (errors: unknown[]) => void,
  ): Promise<void> {
    const wasUnsettled = fiber.state === "PENDING" || fiber.state === "LOADING";
    fiber.state = "UNLOADING";
    fiber.pending = false;
    fiber.owner.pendingFibers.delete(fiber);
    // Settle `ready` right away so disposing a fiber that is still waiting for
    // dependencies (or whose async apply has not settled) can never hang.
    if (rejectReadyOnUnsettled && wasUnsettled) fiber.rejectReady(disposedBeforeReadyError(fiber));
    const errors: unknown[] = [];
    try {
      if (fiber.children.size > 0) await this.unloadChildFibers(fiber, errors);
      const list = fiber.disposers.splice(0).reverse();
      for (const disposer of list) {
        try {
          await disposer();
        } catch (error) {
          errors.push(error);
        }
      }
    } catch (error) {
      errors.push(error);
    } finally {
      fiber.disposers.length = 0;
      this.detachFiber(fiber);
    }
    onSettled(errors);
  }

  private disposeFiber(fiber: FiberImpl): Promise<void> {
    if (fiber.disposePromise) return fiber.disposePromise;
    if (fiber.state === "DISPOSED" && !fiber.activeUnload) {
      fiber.disposePromise = Promise.resolve();
      return fiber.disposePromise;
    }
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    fiber.disposePromise = promise;
    this.startUnload(fiber, true, (errors) => {
      if (errors.length === 0) resolve();
      else reject(aggregateCleanupErrors(errors, `fiber "${fiber.name}"`));
    });
    return promise;
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.disposePromise = promise;
    void this.performDispose().then(resolve, reject);
    return promise;
  }

  private async performDispose(): Promise<void> {
    const errors: unknown[] = [];
    try {
      for (const fiber of [...this.fiberSet]) {
        try {
          errors.push(...(await fiber.owner.startUnload(fiber, true)));
        } catch (error) {
          errors.push(error);
        }
      }
      const list = this.disposers.splice(0).reverse();
      for (const disposer of list) {
        try {
          await disposer();
        } catch (error) {
          errors.push(error);
        }
      }
    } finally {
      this.disposers.length = 0;
      this.services.clear();
      this.listeners.clear();
    }
    if (errors.length > 0) throw aggregateCleanupErrors(errors, "context");
  }
}

export function createContext(): Kernel {
  return new Kernel();
}
