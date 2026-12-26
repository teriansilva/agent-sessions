import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import type { ProjectEntityRef } from "../../lib/overviewGraph";

/** Empty projects are drag targets too (#447). Revalidate on each entry and after a create
 *  or reassignment. A late initial read must never remove a newly created target. */
export function useOverviewProjects() {
  const [projects, setProjects] = useState<ProjectEntityRef[]>([]);
  const latest = useRef<symbol | null>(null);
  const fetchProjects = useCallback(() => {
    const request = Symbol();
    latest.current = request;
    return api
      .projectPickerEntities()
      .then(({ projects }) => {
        if (latest.current !== request) return;
        setProjects(
          projects
            .filter((p) => !p.archived)
            .map(({ id, name, color }) => ({ id, name, color: color || undefined })),
        );
      })
      .catch(() => {
        // Keep the last project list on failure. The sessions still supply occupied clusters.
      });
  }, []);
  useEffect(() => {
    void fetchProjects();
    return () => {
      latest.current = null;
    };
  }, [fetchProjects]);
  return { projects, fetchProjects };
}
