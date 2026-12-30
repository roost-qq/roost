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

export function planCleanup(
  entries: Array<{ name: string; version: string; createdAt: number }>,
  options: CleanupOptions,
): Array<{ name: string; version: string }> {
  const cutoff = options.now - options.retentionDays * MS_PER_DAY;
  const inUse = new Set(options.inUse ?? []);
  return entries
    .filter((entry) => entry.createdAt < cutoff && !inUse.has(entry.name))
    .map((entry) => ({ name: entry.name, version: entry.version }));
}
