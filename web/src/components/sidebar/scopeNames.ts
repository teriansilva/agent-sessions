/** How the project/cluster picks are named (#2438), for the chips and the folded header alike. A
 *  pick the facets no longer list keeps an honest name, never a blank and never someone else's. */
import { t } from "../../lib/i18n/runtime";
import { projectLabel } from "../../lib/projectLabel";
import type { ProjectRef, SessionClusterFacet } from "../../types/api";

export interface ScopeFacets {
  projects: ProjectRef[];
  /** Absent when clusters are off or could not be read. */
  clusters?: SessionClusterFacet[];
}

/** A project filter the facets do not name still narrows the list, so it still gets a name: a
 *  saved folder path (the server accepts a legacy cwd as `project`; its facets list entities
 *  only) by its last segment, anything else (a project that has since gone) honestly. */
export function unlistedProject(id: string): string {
  if (id.startsWith("/")) return id.replace(/\/+$/, "").split("/").pop() || id;
  return t("sidebar.scope.projectGone");
}

export function projectName(facets: ScopeFacets, id: string): string {
  const p = facets.projects.find((p) => p.id === id);
  return p ? projectLabel(p.id, p.name) : unlistedProject(id);
}

/** A cluster's title. ``known`` is the last title seen for it (the tag field remembers them), so a
 *  chip keeps its name while the cluster store is unreadable. */
export function clusterName(facets: ScopeFacets, id: string, known?: string): string {
  if (facets.clusters === undefined) return known ? t("sidebar.scope.clusterKnownUnavailable", { name: known }) : t("sidebar.scope.clusterUnavailable");
  return facets.clusters.find((c) => c.id === id)?.title ?? t("sidebar.scope.clusterGone");
}

/** The project a cluster belongs to, by name, or "" when unknown. */
export function clusterProjectName(facets: ScopeFacets, id: string): string {
  const pid = facets.clusters?.find((c) => c.id === id)?.project_id;
  const p = pid ? facets.projects.find((p) => p.id === pid) : undefined;
  return p ? projectLabel(p.id, p.name) : "";
}
