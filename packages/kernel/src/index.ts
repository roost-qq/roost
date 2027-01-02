// SPDX-License-Identifier: MPL-2.0
/**
 * @roost/kernel — headless runtime kernel: reversible effects, dependency-injected
 * services with two-phase publication (staging during apply -> atomic generation
 * commit) and a fiber lifecycle (PENDING -> LOADING -> ACTIVE -> UNLOADING -> DISPOSED).
 * Zero runtime dependencies; the compiled bundle must stay self-contained.
 */

export type Disposer = () => void | Promise<void>;

export type FiberState = "PENDING" | "LOADING" | "ACTIVE" | "UNLOADING" | "DISPOSED";

export interface ModuleDefinition<C = unknown> {
  name: string;
  /** Service names that must be provided before apply() runs. */
  inject?: string[];
  /** Declared provides let the kernel reject self-dependencies and hard cycles at load time. */
  provides?: string[];
  apply(ctx: Context, config: C): void | Disposer | Promise<void | Disposer>;
}

export interface Fiber {
  readonly id: number;
  readonly name: string;
  readonly state: FiberState;
  readonly config: unknown;
  /**
   * Resolves once the fiber is ACTIVE; rejects with the original error after
   * rollback. A fiber gated on an uncommitted generation stays LOADING until
   * its generation commits or rolls back. Ignoring `ready` never triggers
   * an unhandledRejection.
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
  generation: number;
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
  txn: Txn | null;
  resolveReady: () => void;
  rejectReady: (error: unknown) => void;
  activeUnload?: Promise<unknown[]>;
  disposePromise?: Promise<void>;
}

/**
 * Install transaction: registrations made while a fiber's `apply` runs are
 * staged here instead of the committed registries; staged entries are only
 * visible through the parent-chain (same install sub-scope).
 */
class Txn {
  readonly fiber: FiberImpl;
  readonly parent: Txn | null;
  root: Txn;
  readonly members: Txn[] = [];
  readonly services = new Map<string, ServiceEntry>();
  readonly listeners = new Map<string, Set<ListenerEntry>>();
  settled = false;

  constructor(fiber: FiberImpl, parent: Txn | null = null) {
    this.fiber = fiber;
    this.parent = parent;
    this.root = parent === null ? this : parent.root;
    if (parent !== null) this.root.members.push(this);
  }

  dependsOn(ancestor: Txn): boolean {
    for (let t = this.parent; t !== null; t = t.parent) {
      if (t === ancestor) return true;
    }
    return false;
  }
}

interface Frame {
  readonly started: FiberImpl[];
  commitRoot: FiberImpl | null;
}

interface ReadyDeferred {
  ready: Promise<void>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

interface DrainRequest {
  fiber: FiberImpl;
  mod: ModuleDefinition;
  txn: Txn | null;
}

interface SharedDrain {
  frame: Frame | null;
  queue: DrainRequest[];
  generation: number;
}

function createReadyDeferred(): ReadyDeferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const ready = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
  ready.catch(() => {});
  return { ready, resolve, reject };
}

function attachRollbackErrors(error: unknown, errors: unknown[]): void {
  if (errors.length === 0) return;
  if (typeof error !== "object" || error === null) return;
  try {
    Object.defineProperty(error, "rollbackErrors", { value: errors, enumerable: false, configurable: true });
  } catch {
  }
}

const REGISTRATION_BLOCKING_STATES: ReadonlySet<string> = new Set(["UNLOADING", "DISPOSED"]);

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

function disposedBeforeReadyError(fiber: FiberImpl): Error {
  return new Error(`kernel: fiber "${fiber.name}" disposed before ready`);
}
function alreadyProvidedError(name: string): Error {
  return new Error(`kernel: service "${name}" already provided`);
}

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

function walkForCycle(start: ModuleDefinition, providers: Map<string, ModuleDefinition[]>): string[] | null {
  const path: ModuleDefinition[] = [start];
  const onPath = new Set<string>([start.name]);
  const visit = (mod: ModuleDefinition): string[] | null => {
    for (const name of mod.inject ?? []) {
      for (const provider of providers.get(name) ?? []) {
        if (provider === start || onPath.has(provider.name)) {
          return [...path.map((m) => m.name), provider.name];
        }
        path.push(provider);
        onPath.add(provider.name);
        const found = visit(provider);
        if (found !== null) return found;
        path.pop();
        onPath.delete(provider.name);
      }
    }
    return null;
  };
  return visit(start);
}

function findProvideCycle(pending: readonly ModuleDefinition[], mod: ModuleDefinition): string[] | null {
  const provides = mod.provides;
  if (provides === undefined) return null;
  if (provides.some((name) => (mod.inject ?? []).includes(name))) return [mod.name, mod.name];
  const providers = new Map<string, ModuleDefinition[]>();
  for (const candidate of [...pending, mod]) {
    for (const name of candidate.provides ?? []) {
      const list = providers.get(name);
      if (list === undefined) providers.set(name, [candidate]);
      else list.push(candidate);
    }
  }
  return walkForCycle(mod, providers);
}

export class Kernel implements Context {
  readonly root: Context = this;
  private readonly services = new Map<string, ServiceEntry>();
  private readonly listeners = new Map<string, Set<ListenerEntry>>();
  private readonly fiberSet = new Set<FiberImpl>();
  private readonly disposers: Disposer[] = [];
  private readonly pendingFibers = new Map<FiberImpl, ModuleDefinition>();
  private readonly drain: SharedDrain = { frame: null, queue: [], generation: 1 };
  private nextFiberId = 1;
  private disposed = false;
  private disposePromise?: Promise<void>;

  private readonly parent?: { fiber: FiberImpl };

  constructor(parent?: { fiber: FiberImpl }) {
    this.parent = parent;
  }

  get fibers(): readonly FiberImpl[] { return [...this.fiberSet]; }

  provide<T>(name: string, value: T): Disposer {
    this.assertRegistrationAllowed(`provide "${name}"`);
    const txn = this.currentTxn();
    this.assertServiceNameAvailable(name, txn);
    if (txn !== null) return this.stageProvide(txn, name, value);
    return this.commitProvide(name, value);
  }

  get<T = unknown>(name: string): T | undefined {
    return this.lookupEntry(name, this.currentTxn())?.value as T | undefined;
  }

  has(name: string): boolean { return this.lookupEntry(name, this.currentTxn()) !== undefined; }

  on(event: string, handler: Listener): Disposer {
    this.assertRegistrationAllowed(`listen to "${event}"`);
    const entry: ListenerEntry = { handler };
    const txn = this.currentTxn();
    const map = txn === null ? this.listeners : txn.listeners;
    const set = map.get(event) ?? this.addListenerSet(map, event);
    set.add(entry);
    return this.track(() => {
      this.removeListener(txn?.listeners, event, entry);
      this.removeListener(this.listeners, event, entry);
    }, false);
  }

  emit(event: string, ...args: unknown[]): void {
    const committed = this.listeners.get(event);
    if (committed) for (const entry of [...committed]) entry.handler(...args);
    for (const entry of this.chainStagedListeners(event)) entry.handler(...args);
  }

  effect(setup: () => Disposer | void): Disposer {
    this.assertRegistrationAllowed("register effect");
    const cleanup = setup();
    if (typeof cleanup !== "function") return () => {};
    return this.track(cleanup, true);
  }

  plugin<C>(mod: ModuleDefinition<C>, config?: C): FiberImpl {
    this.assertRegistrationAllowed(`load plugin "${mod.name}"`);
    const cycle = findProvideCycle([...this.pendingFibers.values()], mod);
    if (cycle !== null) throw new Error(`kernel: dependency cycle detected: ${cycle.join(" -> ")}`);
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
      txn: null,
      dispose: () => this.disposeFiber(fiber),
    };
    this.fiberSet.add(fiber);
    this.parent?.fiber.children.add(fiber);
    const gating = this.currentTxn();
    const missing = (mod.inject ?? []).filter((name) => !this.isInjectable(name, gating));
    if (missing.length === 0) this.startFiber(fiber, mod, gating);
    else this.pendingFibers.set(fiber, mod);
    return fiber;
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise;
    this.disposed = true;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    this.disposePromise = promise;
    void this.performDispose().then(resolve, reject);
    return promise;
  }

  private currentTxn(): Txn | null { return this.parent?.fiber.txn ?? null; }

  private isInjectable(name: string, txn: Txn | null): boolean {
    return this.lookupEntry(name, txn) !== undefined;
  }

  private lookupEntry(name: string, txn: Txn | null): ServiceEntry | undefined {
    for (let t = txn; t !== null; t = t.parent) {
      const staged = t.services.get(name);
      if (staged !== undefined) return staged;
    }
    return this.services.get(name);
  }

  private chainStagedListeners(event: string): ListenerEntry[] {
    const chain: Txn[] = [];
    for (let t = this.currentTxn(); t !== null; t = t.parent) chain.push(t);
    const entries: ListenerEntry[] = [];
    for (const t of chain.reverse()) {
      for (const entry of t.listeners.get(event) ?? []) entries.push(entry);
    }
    return entries;
  }

  private assertRegistrationAllowed(what: string): void {
    if (this.disposed) throw new Error(`kernel: context disposed, cannot ${what}`);
    const fiber = this.parent?.fiber;
    if (fiber === undefined) return;
    if (REGISTRATION_BLOCKING_STATES.has(fiber.state)) {
      throw new Error(`kernel: fiber "${fiber.name}" is ${fiber.state.toLowerCase()}, cannot ${what}`);
    }
  }

  private assertServiceNameAvailable(name: string, txn: Txn | null): void {
    if (this.isInjectable(name, txn)) throw alreadyProvidedError(name);
    if (txn === null) return;
    const scope = [txn.root, ...txn.root.members];
    if (scope.some((t) => t.services.has(name))) throw alreadyProvidedError(name);
  }

  private addListenerSet(map: Map<string, Set<ListenerEntry>>, event: string): Set<ListenerEntry> {
    const set = new Set<ListenerEntry>();
    map.set(event, set);
    return set;
  }

  private removeListener(map: Map<string, Set<ListenerEntry>> | undefined, event: string, entry: ListenerEntry): void {
    const current = map?.get(event);
    if (current === undefined || !current.delete(entry)) return;
    if (current.size === 0 && map?.get(event) === current) map?.delete(event);
  }

  private stageProvide(txn: Txn, name: string, value: unknown): Disposer {
    const token = Symbol(name);
    txn.services.set(name, { token, value, generation: 0 });
    const disposer = this.track(() => {
      if (txn.services.get(name)?.token === token) txn.services.delete(name);
      else if (this.services.get(name)?.token === token) this.services.delete(name);
    }, false);
    this.enqueueSatisfied(txn);
    this.runActivationDrain(null);
    return disposer;
  }

  private commitProvide(name: string, value: unknown): Disposer {
    const token = Symbol(name);
    this.services.set(name, { token, value, generation: this.drain.generation++ });
    const disposer = this.track(() => {
      if (this.services.get(name)?.token === token) this.services.delete(name);
    }, false);
    this.enqueueSatisfied(null);
    this.runActivationDrain(null);
    return disposer;
  }

  private enqueueSatisfied(txn: Txn | null): void {
    for (const [fiber, mod] of [...this.pendingFibers]) {
      if ((mod.inject ?? []).every((name) => this.isInjectable(name, txn))) {
        this.drain.queue.push({ fiber, mod, txn });
      }
    }
  }

  private openTxn(txn: Txn | null): Txn | null {
    if (txn === null) return null;
    return txn.fiber.txn === txn ? txn : null;
  }

  private runActivationDrain(commitRoot: FiberImpl | null): void {
    if (this.drain.frame !== null) return;
    const frame: Frame = { started: [], commitRoot };
    this.drain.frame = frame;
    const failure = this.drainQueue(frame);
    this.drain.frame = null;
    if (failure !== undefined) {
      this.failActivationBatch(frame, failure);
      throw failure;
    }
  }

  private drainQueue(frame: Frame): unknown {
    while (this.drain.queue.length > 0) {
      const request = this.drain.queue.shift();
      if (request === undefined) break;
      if (!this.pendingFibers.has(request.fiber)) continue;
      const gating = this.openTxn(request.txn);
      if ((request.mod.inject ?? []).some((name) => !this.isInjectable(name, gating))) continue;
      this.pendingFibers.delete(request.fiber);
      try {
        this.startFiber(request.fiber, request.mod, gating);
      } catch (error) {
        return error;
      }
      frame.started.push(request.fiber);
    }
    return undefined;
  }

  /**
   * Fail-closed teardown of a failed cascade: revoke satisfied siblings still
   * queued, siblings already started, and the commit root (generation) itself.
   */
  private failActivationBatch(frame: Frame, error: unknown): void {
    for (const request of this.drain.queue.splice(0)) {
      if (!this.pendingFibers.has(request.fiber)) continue;
      this.pendingFibers.delete(request.fiber);
      this.rejectReadyIfUnsettled(request.fiber, error);
      this.rollbackFiberSync(request.fiber);
    }
    for (const fiber of [...frame.started].reverse()) {
      this.rejectReadyIfUnsettled(fiber, error);
      this.rollbackFiberSync(fiber);
    }
    const commitRoot = frame.commitRoot;
    if (commitRoot !== null) {
      this.rejectReadyIfUnsettled(commitRoot, error);
      this.rollbackFiberSync(commitRoot);
    }
  }

  private rejectReadyIfUnsettled(fiber: FiberImpl, error: unknown): void {
    if (fiber.state === "PENDING" || fiber.state === "LOADING") fiber.rejectReady(error);
  }

  private startFiber<C>(fiber: FiberImpl, mod: ModuleDefinition<C>, gating: Txn | null): void {
    fiber.pending = false;
    fiber.state = "LOADING";
    fiber.txn = new Txn(fiber, gating);
    const child = new Kernel({ fiber });
    Object.assign(child, {
      services: this.services,
      listeners: this.listeners,
      pendingFibers: this.pendingFibers,
      drain: this.drain,
    });
    try {
      const result = mod.apply(child, fiber.config as C);
      if (isPromiseLike(result)) {
        Promise.resolve(result).then(
          (cleanup) => void this.settleAsync(fiber, cleanup),
          (error) => void this.failFiber(fiber, error),
        );
      } else {
        this.settleSync(fiber, result);
      }
    } catch (error) {
      const rollbackErrors = this.rollbackFiberSync(fiber);
      attachRollbackErrors(error, rollbackErrors);
      fiber.rejectReady(error);
      throw error;
    }
  }

  private settleSync(fiber: FiberImpl, result: unknown): void {
    if (typeof result === "function") fiber.disposers.push(result as Disposer);
    this.settleFiber(fiber);
  }

  private settleFiber(fiber: FiberImpl): void {
    const txn = fiber.txn;
    if (txn === null) return;
    txn.settled = true;
    if (txn !== txn.root) return;
    this.commitGeneration(fiber);
  }

  private async settleAsync(fiber: FiberImpl, cleanup: unknown): Promise<void> {
    if (fiber.state !== "LOADING") {
      if (typeof cleanup === "function") {
        try {
          await (cleanup as Disposer)();
        } catch {
        }
      }
      fiber.rejectReady(disposedBeforeReadyError(fiber));
      return;
    }
    if (typeof cleanup === "function") fiber.disposers.push(cleanup as Disposer);
    try {
      this.settleFiber(fiber);
    } catch {
    }
  }

  private commitGeneration(rootFiber: FiberImpl): void {
    const rootTxn = rootFiber.txn;
    if (rootTxn === null) {
      rootFiber.state = "ACTIVE";
      rootFiber.resolveReady();
      return;
    }
    const settled = [rootFiber, ...rootTxn.members.map((m) => m.fiber)].filter((f) => f.txn !== null && f.txn.settled);
    const generation = this.drain.generation++;
    try {
      for (const fiber of settled) {
        this.publishServices(fiber.txn as Txn, generation);
        this.publishListeners(fiber.txn as Txn);
      }
      this.enqueueSatisfied(null);
      this.runActivationDrain(rootFiber);
    } catch (error) {
      this.rollbackGeneration(rootFiber, settled, error);
      throw error;
    }
    for (const fiber of settled) {
      fiber.state = "ACTIVE";
      fiber.resolveReady();
    }
    this.detachGeneration(rootTxn);
  }

  private publishServices(txn: Txn, generation: number): void {
    for (const [name, entry] of txn.services) {
      if (this.services.has(name)) throw alreadyProvidedError(name);
      this.services.set(name, { ...entry, generation });
    }
    txn.services.clear();
  }

  private publishListeners(txn: Txn): void {
    for (const [event, staged] of txn.listeners) {
      const committed = this.listeners.get(event) ?? this.addListenerSet(this.listeners, event);
      for (const entry of staged) committed.add(entry);
    }
    txn.listeners.clear();
  }

  private rollbackGeneration(rootFiber: FiberImpl, settled: FiberImpl[], error: unknown): void {
    this.abortUnsettledMembers(rootFiber, error);
    for (const fiber of [...settled].reverse()) {
      if (fiber === rootFiber) continue;
      this.rejectReadyIfUnsettled(fiber, error);
      this.rollbackFiberSync(fiber);
    }
    this.rejectReadyIfUnsettled(rootFiber, error);
    this.rollbackFiberSync(rootFiber);
  }

  private abortUnsettledMembers(rootFiber: FiberImpl, error: unknown): void {
    const rootTxn = rootFiber.txn;
    if (rootTxn === null) return;
    const unsettled = [...rootTxn.members].filter((m) => m.fiber.txn === m && !m.settled).reverse();
    for (const member of unsettled) {
      this.rejectReadyIfUnsettled(member.fiber, error);
      void this.startUnload(member.fiber, false);
    }
  }

  private detachGeneration(rootTxn: Txn): void {
    rootTxn.fiber.txn = null;
    const unsettled = [...rootTxn.members].filter((m) => m.fiber.txn === m);
    rootTxn.members.length = 0;
    for (const member of unsettled) this.rebaseTxn(member);
  }

  private rebaseTxn(member: Txn): void {
    let anchor: Txn | null = null;
    for (let t = member.parent; t !== null; t = t.parent) {
      if (t.fiber.txn === t) {
        anchor = t;
        break;
      }
    }
    member.root = anchor === null ? member : anchor;
    if (anchor !== null && !anchor.members.includes(member)) anchor.members.push(member);
  }

  private abortGenerationMembers(fiber: FiberImpl, error: unknown): void {
    const txn = fiber.txn;
    if (txn === null) return;
    const doomed = [...txn.root.members].filter((m) => m !== txn && m.dependsOn(txn)).reverse();
    for (const member of doomed) {
      this.rejectReadyIfUnsettled(member.fiber, error);
      void this.startUnload(member.fiber, false);
    }
  }

  private async failFiber(fiber: FiberImpl, error: unknown): Promise<void> {
    this.abortGenerationMembers(fiber, error);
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

  private rollbackFiber(fiber: FiberImpl): Promise<unknown[]> { return this.startUnload(fiber, false); }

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
    this.closeTxn(fiber);
  }

  private closeTxn(fiber: FiberImpl): void {
    const txn = fiber.txn;
    if (txn === null) return;
    fiber.txn = null;
    const root = txn.root;
    const index = root.members.indexOf(txn);
    if (index >= 0) root.members.splice(index, 1);
  }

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

  private async runDisposersAwaited(disposers: Disposer[], errors: unknown[]): Promise<void> {
    for (const disposer of disposers) {
      try {
        await disposer();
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
    if (rejectReadyOnUnsettled && wasUnsettled) fiber.rejectReady(disposedBeforeReadyError(fiber));
    const errors: unknown[] = [];
    try {
      if (fiber.children.size > 0) await this.unloadChildFibers(fiber, errors);
      await this.runDisposersAwaited(fiber.disposers.splice(0).reverse(), errors);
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
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej; });
    fiber.disposePromise = promise;
    this.startUnload(fiber, true, (errors) => {
      if (errors.length === 0) resolve();
      else reject(aggregateCleanupErrors(errors, `fiber "${fiber.name}"`));
    });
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
      await this.runDisposersAwaited(list, errors);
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
