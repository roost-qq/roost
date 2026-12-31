// SPDX-License-Identifier: MPL-2.0
/**
 * Dependency graph model and cleanup planning for @roost/depot.
 */
export interface DependencyEdge {
  from: string;
  to: string;
  range: string;
}

export interface DependencyGraph {
  explicit: string[];
  pinned: string[];
  edges: DependencyEdge[];
}

export interface CleanupEntry {
  name: string;
  version: string;
  createdAt: number;
}

export interface CleanupOptions {
  now: number;
  retentionDays: number;
  inUse?: string[];
}

export interface AutoremovePlan {
  remove: string[];
  keep: string[];
}

export interface CleanupPlanItem {
  name: string;
  version: string;
  /**
   * Timestamp of the planned entry, present whenever the source entry carried
   * a finite `createdAt`. Two records that share name, version and `createdAt`
   * are interchangeable for cleanup purposes (expiry depends only on the
   * timestamp), so this triple is the precise identity a plan must carry.
   */
  createdAt?: number;
}

const MS_PER_DAY = 86400000;

export function createGraph(input: {
  explicit?: string[];
  pinned?: string[];
  edges?: DependencyEdge[];
} = {}): DependencyGraph {
  return {
    explicit: [...(input.explicit ?? [])],
    pinned: [...(input.pinned ?? [])],
    edges: (input.edges ?? []).map((edge) => ({ ...edge })),
  };
}

function findPath(graph: DependencyGraph, root: string, target: string): string[] {
  const visited = new Set<string>([root]);
  const queue: Array<{ node: string; path: string[] }> = [{ node: root, path: [root] }];
  for (let index = 0; index < queue.length; index += 1) {
    const current = queue[index]!;
    for (const edge of graph.edges) {
      if (edge.from !== current.node) continue;
      const nextPath = [...current.path, edge.to];
      if (edge.to === target) return nextPath;
      if (visited.has(edge.to)) continue;
      visited.add(edge.to);
      queue.push({ node: edge.to, path: nextPath });
    }
  }
  return [];
}

export function why(graph: DependencyGraph, name: string): string[] {
  if (graph.explicit.includes(name)) return [name];
  for (const root of graph.explicit) {
    const chain = findPath(graph, root, name);
    if (chain.length > 0) return chain;
  }
  return [];
}

function reachableFrom(graph: DependencyGraph, roots: Set<string>): Set<string> {
  const reachable = new Set<string>(roots);
  const queue = [...roots];
  for (let index = 0; index < queue.length; index += 1) {
    const node = queue[index]!;
    for (const edge of graph.edges) {
      if (edge.from !== node || reachable.has(edge.to)) continue;
      reachable.add(edge.to);
      queue.push(edge.to);
    }
  }
  return reachable;
}

export function findOrphans(graph: DependencyGraph): string[] {
  const roots = new Set<string>([...graph.explicit, ...graph.pinned]);
  const reachable = reachableFrom(graph, roots);
  const targets = new Set(graph.edges.map((edge) => edge.to));
  return [...targets].filter((node) => !reachable.has(node)).sort();
}

export function planAutoremove(graph: DependencyGraph): AutoremovePlan {
  const remove = findOrphans(graph);
  const removeSet = new Set(remove);
  const nodes = new Set<string>([...graph.explicit, ...graph.pinned]);
  for (const edge of graph.edges) {
    nodes.add(edge.from);
    nodes.add(edge.to);
  }
  const keep = [...nodes].filter((node) => !removeSet.has(node)).sort();
  return { remove, keep };
}

/** Remove nodes and every incident edge (both `from` and `to` endpoints). */
export function removeNodes(graph: DependencyGraph, names: Iterable<string>): DependencyGraph {
  const removed = new Set(names);
  return {
    explicit: graph.explicit.filter((name) => !removed.has(name)),
    pinned: graph.pinned.filter((name) => !removed.has(name)),
    edges: graph.edges
      .filter((edge) => !removed.has(edge.from) && !removed.has(edge.to))
      .map((edge) => ({ ...edge })),
  };
}

export function planCleanup(
  entries: Array<{ name: string; version: string; createdAt: number }>,
  options: CleanupOptions,
): CleanupPlanItem[] {
  const cutoff = options.now - options.retentionDays * MS_PER_DAY;
  const inUse = new Set(options.inUse ?? []);
  const planned: CleanupPlanItem[] = [];
  for (const entry of entries) {
    if (inUse.has(entry.name)) continue;
    if (typeof entry.createdAt !== "number" || !Number.isFinite(entry.createdAt)) continue;
    if (entry.createdAt >= cutoff) continue;
    planned.push({ name: entry.name, version: entry.version, createdAt: entry.createdAt });
  }
  return planned;
}

function finiteStamp(value: unknown): string | null {
  return typeof value === "number" && Number.isFinite(value) ? String(value) : null;
}

/** Plan items without `createdAt` keep legacy name+version multiset semantics ("*"). */
function planIdentityKey(item: CleanupPlanItem): string {
  const stamp = finiteStamp(item.createdAt) ?? "*";
  return `${item.name}\u0000${item.version}\u0000${stamp}`;
}

function planCounts(planned: CleanupPlanItem[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const item of planned) {
    const key = planIdentityKey(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** Consume one planned slot for `entry`: timestamp-precise first, legacy wildcard second. */
function consumePlannedSlot(counts: Map<string, number>, entry: CleanupPlanItem): boolean {
  const base = `${entry.name}\u0000${entry.version}\u0000`;
  const stamp = finiteStamp(entry.createdAt);
  const candidates = stamp === null ? [`${base}*`] : [`${base}${stamp}`, `${base}*`];
  for (const key of candidates) {
    const count = counts.get(key) ?? 0;
    if (count > 0) {
      counts.set(key, count - 1);
      return true;
    }
  }
  return false;
}

/** Apply a previewed cleanup plan strictly: remove only the planned multiset, keeping every other entry. */
export function applyCleanupPlan<T extends CleanupPlanItem>(
  entries: T[],
  planned: CleanupPlanItem[],
): { kept: T[]; removed: T[] } {
  const remaining = planCounts(planned);
  const kept: T[] = [];
  const removed: T[] = [];
  for (const entry of entries) {
    if (consumePlannedSlot(remaining, entry)) removed.push(entry);
    else kept.push(entry);
  }
  return { kept, removed };
}

/** Verify that the removed entries are exactly the previewed multiset. */
export function cleanupPlanMatches(planned: CleanupPlanItem[], removed: CleanupPlanItem[]): boolean {
  const plannedMap = planCounts(planned);
  const removedMap = planCounts(removed as CleanupPlanItem[]);
  if (plannedMap.size !== removedMap.size) return false;
  for (const [key, count] of plannedMap) {
    if (removedMap.get(key) !== count) return false;
  }
  return true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null) return false;
  if (typeof value !== "object") return false;
  return !Array.isArray(value);
}

function validateEntryTimestamp(entry: Record<string, unknown>): string | null {
  const createdAt = entry.createdAt;
  if (createdAt === undefined) return null;
  if (typeof createdAt !== "number") return `installed entry "${String(entry.name)}" has invalid createdAt`;
  if (!Number.isFinite(createdAt)) return `installed entry "${String(entry.name)}" has invalid createdAt`;
  return null;
}

function validateCleanupEntry(entry: unknown): string | null {
  if (!isPlainRecord(entry)) return "installed entry is not an object";
  if (typeof entry.name !== "string") return "installed entry requires string name and version";
  if (typeof entry.version !== "string") return "installed entry requires string name and version";
  return validateEntryTimestamp(entry);
}

/** Validate installed entry shapes before writing; missing createdAt is allowed and means "not expired". */
export function validateCleanupEntries(entries: unknown[]): string | null {
  for (const entry of entries) {
    const error = validateCleanupEntry(entry);
    if (error) return error;
  }
  return null;
}

/** Validate that removing `remove` from `graph` prunes exactly all incident edges. */
export function validateGraphRemoval(graph: DependencyGraph, next: DependencyGraph, remove: string[]): string | null {
  const removeSet = new Set(remove);
  if (graph.explicit.some((name) => removeSet.has(name))) return "refusing to remove explicit modules";
  if (graph.pinned.some((name) => removeSet.has(name))) return "refusing to remove pinned modules";
  if (next.edges.some((edge) => removeSet.has(edge.from) || removeSet.has(edge.to))) {
    return "removed modules still have incident edges";
  }
  const expected = graph.edges.filter((edge) => !removeSet.has(edge.from) && !removeSet.has(edge.to)).length;
  return next.edges.length === expected ? null : "edge pruning mismatch";
}
