/**
 * Shared parent/child tree resolver for project cwds (#174).
 *
 * The Overview map (`buildOverview`) and the Settings → Session overview card both render
 * the same hierarchy: cwds linked by **folder nesting**, boundary-aware (so `/a` parents
 * `/a/b` but never `/a-foo`), only by **nearest present ancestor** (absent intermediates
 * are skipped — no synthetic nodes). Extracting it here keeps that logic in one place,
 * independently testable, and ensures the two surfaces stay in sync.
 */

/** The nearest *present* project that is a path-BOUNDARY ancestor of `cwd` (longest match),
 *  or `undefined`. Boundary-aware so `/a/b` links to `/a` but `/a-foo` never does. */
export function nearestAncestor(
  cwd: string,
  present: Iterable<string>,
): string | undefined {
  // The tree builder shares one set. Only prefixes at slash boundaries
  // can be ancestors. At each boundary the spelling with a slash wins
  // over the shorter one, except when it is the node itself.
  const paths = present instanceof Set ? present : new Set(present);
  for (let i = cwd.length - 1; i >= 0; i--) {
    if (cwd[i] !== "/") continue;
    if (i + 1 < cwd.length) {
      const withSlash = cwd.slice(0, i + 1);
      if (paths.has(withSlash)) return withSlash;
    }
    const prefix = cwd.slice(0, i);
    if (paths.has(prefix)) return prefix;
  }
  return undefined;
}

/** The id of the project entity whose adopted folder is the most specific boundary-aware
 *  prefix of `cwd` (#361) — "" when no entity owns it. Same rule as `nearestAncestor`
 *  (so `/a` owns `/a/b` but never `/a-foo`) and the SAME semantics as the server-side
 *  resolver's folder step (`projects.owning_project`): the new-session picker uses it to
 *  predict what folder resolution will yield, so an explicit pick that matches is NOT
 *  stamped as per-session metadata. */
export function owningProjectId(
  cwd: string,
  entities: Iterable<{ id: string; folders: string[] }>,
): string {
  if (!cwd) return "";
  let best = "";
  let bestLen = -1;
  for (const e of entities) {
    for (const f of e.folders) {
      const pfx = f.endsWith("/") ? f : `${f}/`;
      if ((cwd === f || cwd.startsWith(pfx)) && f.length > bestLen) {
        best = e.id;
        bestLen = f.length;
      }
    }
  }
  return best;
}

export interface TreeNode {
  cwd: string;
  parent: string | undefined;
  children: string[];
  /** 0 for root, parent's depth + 1 otherwise. */
  depth: number;
}

/** Build the parent/children/depth map for `cwds` using `nearestAncestor`. The returned
 *  shape is keyed by cwd so callers can render either a flat list (sorted) or walk depth-
 *  first by following `children`. Roots are cwds with no present ancestor. */
export function buildProjectTree(
  cwds: Iterable<string>,
): Map<string, TreeNode> {
  const present = new Set(cwds);
  const nodes = new Map<string, TreeNode>();
  for (const cwd of present) {
    nodes.set(cwd, { cwd, parent: undefined, children: [], depth: 0 });
  }
  // Resolve parents first (independent of order).
  for (const cwd of present) {
    const p = nearestAncestor(cwd, present);
    nodes.get(cwd)!.parent = p;
    if (p !== undefined) nodes.get(p)!.children.push(cwd);
  }
  // Then compute depths via top-down walks from the roots.
  const roots = [...present].filter((c) => nodes.get(c)!.parent === undefined);
  const walk = (cwd: string, depth: number) => {
    const n = nodes.get(cwd)!;
    n.depth = depth;
    for (const ch of n.children) walk(ch, depth + 1);
  };
  for (const r of roots) walk(r, 0);
  return nodes;
}

/** Flatten the tree into a depth-first list. `sortChildren` is invoked on each parent's
 *  child list before recursion so callers can choose a stable order (alphabetical, recency,
 *  whatever) without owning the traversal. Roots are sorted the same way. */
export function flattenTree(
  nodes: Map<string, TreeNode>,
  sortChildren: (a: string, b: string) => number = (a, b) => a.localeCompare(b),
): TreeNode[] {
  const out: TreeNode[] = [];
  const roots = [...nodes.values()]
    .filter((n) => n.parent === undefined)
    .map((n) => n.cwd)
    .sort(sortChildren);
  const dfs = (cwd: string) => {
    const n = nodes.get(cwd)!;
    out.push(n);
    [...n.children].sort(sortChildren).forEach(dfs);
  };
  for (const r of roots) dfs(r);
  return out;
}
