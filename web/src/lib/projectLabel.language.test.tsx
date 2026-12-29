/** The synthetic Default project reads in the UI's language (#2614 L2). The server names it
 *  "Default" in the session facets; the SPA shows it by its id, so the sidebar, the project tree
 *  and the map follow a language switch, while a project the operator named keeps its name, even
 *  one called "Default". */
import { render, screen } from "@testing-library/react";
import { type NodeProps, ReactFlowProvider } from "@xyflow/react";
import { afterEach, expect, test } from "vitest";
import { clusterProjectName, projectName } from "../components/sidebar/scopeNames";
import { treeMatches } from "../components/sidebar/projectTreeMatch";
import { OverviewActionsCtx } from "../components/overview/overviewActions";
import { ProjectGroupNode } from "../components/overview/ProjectGroupNode";
import { activateLanguage, resetI18nForTests } from "./i18n/runtime";
import { DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME } from "./overviewGraph";
import { projectLabel } from "./projectLabel";
import type { ProjectRef } from "../types/api";

afterEach(() => resetI18nForTests());

const ref = (id: string, name: string) => ({ kind: "project", id, name, color: "", count: 1 }) as unknown as ProjectRef;
const facets = {
  projects: [ref(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME), ref("p1", "Default")],
  clusters: [{ id: "c1", title: "Auth work", project_id: DEFAULT_PROJECT_ID }] as never,
};

test("English shows the server's name; German shows its own, and only for the synthetic project", async () => {
  expect(projectLabel(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME)).toBe("Default");
  expect(projectName(facets, DEFAULT_PROJECT_ID)).toBe("Default");
  await activateLanguage("de");
  expect(projectLabel(DEFAULT_PROJECT_ID, DEFAULT_PROJECT_NAME)).toBe("Standard");
  expect(projectName(facets, DEFAULT_PROJECT_ID)).toBe("Standard");
  expect(clusterProjectName(facets, "c1")).toBe("Standard");
  // A project the operator named "Default" keeps that name.
  expect(projectName(facets, "p1")).toBe("Default");
  // The tree's search finds it by the name it shows and by the server's.
  const groups = [{ p: facets.projects[0], clusters: [], missions: [] }];
  expect(treeMatches(groups as never, "stand")).toHaveLength(1);
  expect(treeMatches(groups as never, "default")).toHaveLength(1);
});

test("the map's Default cluster and Default owner follow the language", async () => {
  await activateLanguage("de");
  const group = (data: object) =>
    render(
      <OverviewActionsCtx.Provider value={{ refetchSessions: () => {} }}>
        <ReactFlowProvider>
          <ProjectGroupNode {...({ data } as unknown as NodeProps)} />
        </ReactFlowProvider>
      </OverviewActionsCtx.Provider>,
    );
  const { unmount } = group({
    project: DEFAULT_PROJECT_NAME,
    groupKey: `project:${DEFAULT_PROJECT_ID}`,
    kind: "project",
    cwd: "/home/u/app",
    cwdCount: 1,
    count: 1,
    collapsed: true,
  });
  expect(screen.getByText("Standard")).toBeInTheDocument();
  unmount();
  group({
    project: "/home/u/app",
    groupKey: "/home/u/app",
    kind: "folder",
    cwd: "/home/u/app",
    count: 1,
    collapsed: true,
    owner: { name: DEFAULT_PROJECT_NAME },
  });
  expect(screen.getByText("Standard")).toBeInTheDocument();
});
