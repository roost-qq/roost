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

interface FiberImpl extends Fiber {
  state: FiberState;
  disposers: Disposer[];
  children: Set<FiberImpl>;
  pending: boolean;
  owner: Kernel;
  resolveReady: () => void;
  rejectReady: (error: unknown) => void;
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

export class Kernel implements Context {
  readonly root: Context = this;
  private readonly services = new Map<string, unknown>();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly fiberSet = new Set<FiberImpl>();
  private readonly disposers: Disposer[] = [];
  private nextFiberId = 1;
  private disposed = false;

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
    this.services.set(name, value);
    const disposer: Disposer = () => {
      if (this.services.get(name) === value) this.services.delete(name);
    };
    // Track the cleanup BEFORE activating pending dependents: if activation
    // fails, the caller's rollback path must still remove this service.
    this.track(disposer);
    this.activatePending();
    return disposer;
  }

  get<T = unknown>(name: string): T | undefined {
    return this.services.get(name) as T | undefined;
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
    set.add(handler);
    const disposer: Disposer = () => {
      set?.delete(handler);
    };
    this.track(disposer);
    return disposer;
  }

  emit(event: string, ...args: unknown[]): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of [...set]) handler(...args);
  }

  effect(setup: () => Disposer | void): Disposer {
    this.assertRegistrationAllowed("register effect");
    const cleanup = setup();
    if (typeof cleanup === "function") this.track(cleanup);
    return () => {
      /* effect lifetime is owned by the context; disposal runs the cleanup */
    };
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
      dispose: async () => {
        await this.disposeFiber(fiber);
      },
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
      services: Map<string, unknown>;
      listeners: Map<string, Set<Listener>>;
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
    if (fiber.state === "DISPOSED") return [];
    const errors: unknown[] = [];
    fiber.state = "DISPOSED";
    fiber.pending = false;
    fiber.owner.pendingFibers.delete(fiber);
    fiber.owner.fiberSet.delete(fiber);
    fiber.owner.parent?.fiber.children.delete(fiber);
    for (const child of [...fiber.children].reverse()) {
      errors.push(...child.owner.rollbackFiberSync(child));
    }
    fiber.children.clear();
    for (const disposer of fiber.disposers.splice(0).reverse()) {
      try {
        const result = disposer();
        if (isPromiseLike(result)) void Promise.resolve(result).catch(() => {});
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  private async rollbackFiber(fiber: FiberImpl): Promise<unknown[]> {
    if (fiber.state === "DISPOSED") return [];
    const errors: unknown[] = [];
    fiber.state = "DISPOSED";
    fiber.pending = false;
    fiber.owner.pendingFibers.delete(fiber);
    fiber.owner.fiberSet.delete(fiber);
    fiber.owner.parent?.fiber.children.delete(fiber);
    for (const child of [...fiber.children].reverse()) {
      errors.push(...(await child.owner.rollbackFiber(child)));
    }
    fiber.children.clear();
    for (const disposer of fiber.disposers.splice(0).reverse()) {
      try {
        await disposer();
      } catch (error) {
        errors.push(error);
      }
    }
    return errors;
  }

  private track(disposer: Disposer): void {
    if (this.parent) this.parent.fiber.disposers.push(disposer);
    else this.disposers.push(disposer);
  }

  private async disposeFiber(fiber: FiberImpl): Promise<void> {
    if (fiber.state === "DISPOSED" || fiber.state === "UNLOADING") return;
    const wasUnsettled = fiber.state === "PENDING" || fiber.state === "LOADING";
    fiber.state = "UNLOADING";
    fiber.pending = false;
    this.pendingFibers.delete(fiber);
    // Settle `ready` right away so disposing a fiber that is still waiting for
    // dependencies (or whose async apply has not settled) can never hang.
    if (wasUnsettled) fiber.rejectReady(disposedBeforeReadyError(fiber));
    for (const child of [...fiber.children]) await child.owner.disposeFiber(child);
    fiber.children.clear();
    const list = fiber.disposers.splice(0).reverse();
    for (const disposer of list) await disposer();
    fiber.state = "DISPOSED";
    this.fiberSet.delete(fiber);
    this.parent?.fiber.children.delete(fiber);
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    for (const fiber of [...this.fiberSet]) await this.disposeFiber(fiber);
    for (const disposer of this.disposers.splice(0).reverse()) await disposer();
    this.services.clear();
    this.listeners.clear();
  }
}

export function createContext(): Kernel {
  return new Kernel();
}
