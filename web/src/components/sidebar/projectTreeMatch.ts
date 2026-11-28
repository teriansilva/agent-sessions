/** The project tree's search (#2449): which projects, clusters and missions a typed query shows,
 *  and which node Enter picks. One contract for `ProjectTree` (what it draws) and `ScopeTags`
 *  (its Enter), so a key press and a click on the first match always agree. Local only: it reads
 *  the facets the list already has. */
import type {
  ProjectRef,
  SessionClusterFacet,
  SessionMissionFacet,
} from "../../types/api";

const fold = (s: string) => s.toLocaleLowerCase();

export interface TreeFacets {
  projects: ProjectRef[];
  missions?: SessionMissionFacet[];
  clusters?: SessionClusterFacet[];
}
type Matched = {
  p: ProjectRef;
  clusters: SessionClusterFacet[];
  missions: SessionMissionFacet[];
  /** The project's own name matches (or nothing is typed): all its nodes show. */
  nameHit: boolean;
};

/** What the tree shows for a query: ONE matching contract, shared with the field's Enter
 *  (`firstMatch`), so a key press and a click can never pick different things. A project whose
 *  name matches keeps every node under it; otherwise it stays only for the clusters or missions
 *  that match (the caller narrows them with `hit`). */
export function treeMatches(facets: TreeFacets, known: boolean, query: string): Matched[] {
  const q = fold(query.trim());
  const hit = (text: string) => fold(text).includes(q);
  const out: Matched[] = [];
  for (const p of facets.projects) {
    const clusters = (known ? (facets.clusters ?? []) : []).filter((c) => c.project_id === p.id);
    const missions = (facets.missions ?? []).filter((m) => (m.by_project?.[p.id] ?? 0) > 0);
    const nameHit = !q || hit(p.name);
    if (nameHit || clusters.some((c) => hit(c.title)) || missions.some((m) => hit(m.title)))
      out.push({ p, clusters, missions, nameHit });
  }
  return out;
}

/** The first node the tree shows as a match, in its own order: the project when its name matches,
 *  else its first matching cluster, else its first matching mission. Nothing typed, no match. */
export type FirstMatch =
  | { kind: "project"; id: string }
  | { kind: "cluster"; id: string }
  | { kind: "mission"; id: string; project: string };
export function firstMatch(facets: TreeFacets, known: boolean, query: string): FirstMatch | null {
  const q = fold(query.trim());
  if (!q) return null;
  const top = treeMatches(facets, known, query)[0];
  if (!top) return null;
  if (top.nameHit) return { kind: "project", id: top.p.id };
  const c = top.clusters.find((x) => fold(x.title).includes(q));
  if (c) return { kind: "cluster", id: c.id };
  const m = top.missions.find((x) => fold(x.title).includes(q));
  return m ? { kind: "mission", id: m.id, project: top.p.id } : null;
}
