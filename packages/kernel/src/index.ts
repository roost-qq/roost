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
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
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
    if (this.disposed) throw new Error(`kernel: context disposed, cannot provide "${name}"`);
    if (this.services.has(name)) throw new Error(`kernel: service "${name}" already provided`);
    this.services.set(name, value);
    this.activatePending();
    const disposer: Disposer = () => {
      if (this.services.get(name) === value) this.services.delete(name);
    };
    this.track(disposer);
    return disposer;
  }

  get<T = unknown>(name: string): T | undefined {
    return this.services.get(name) as T | undefined;
  }

  has(name: string): boolean {
    return this.services.has(name);
  }

  on(event: string, handler: Listener): Disposer {
    if (this.disposed) throw new Error(`kernel: context disposed, cannot listen to "${event}"`);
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
    if (this.disposed) throw new Error("kernel: context disposed, cannot register effect");
    const cleanup = setup();
    if (typeof cleanup === "function") this.track(cleanup);
    return () => {
      /* effect lifetime is owned by the context; disposal runs the cleanup */
    };
  }

  plugin<C>(mod: ModuleDefinition<C>, config?: C): Fiber {
    if (this.disposed) throw new Error("kernel: context disposed, cannot load plugin");
    const fiber: FiberImpl = {
      id: this.nextFiberId++,
      name: mod.name,
      state: "PENDING",
      config,
      disposers: [],
      children: new Set(),
      pending: true,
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

  private activatePending(): void {
    for (const [fiber, mod] of [...this.pendingFibers]) {
      const missing = (mod.inject ?? []).filter((name) => !this.services.has(name));
      if (missing.length === 0) {
        this.pendingFibers.delete(fiber);
        this.startFiber(fiber, mod);
      }
    }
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
        void result.then(
          (cleanup) => {
            if (typeof cleanup === "function") fiber.disposers.push(cleanup);
            if (fiber.state === "LOADING") fiber.state = "ACTIVE";
          },
          (error) => {
            fiber.state = "DISPOSED";
            this.fiberSet.delete(fiber);
            this.parent?.fiber.children.delete(fiber);
            throw error;
          },
        );
      } else {
        if (typeof result === "function") fiber.disposers.push(result);
        fiber.state = "ACTIVE";
      }
    } catch (error) {
      fiber.state = "DISPOSED";
      this.fiberSet.delete(fiber);
      this.parent?.fiber.children.delete(fiber);
      throw error;
    }
  }

  private track(disposer: Disposer): void {
    if (this.parent) this.parent.fiber.disposers.push(disposer);
    else this.disposers.push(disposer);
  }

  private async disposeFiber(fiber: FiberImpl): Promise<void> {
    if (fiber.state === "DISPOSED" || fiber.state === "UNLOADING") return;
    fiber.state = "UNLOADING";
    fiber.pending = false;
    this.pendingFibers.delete(fiber);
    for (const child of [...fiber.children]) await this.disposeFiber(child);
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
