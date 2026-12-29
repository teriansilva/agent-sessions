import { expect, test } from "vitest";
import { firstMatch, groupTree, treeMatches } from "./projectTreeMatch";

test("the first visible project, then cluster, then mission wins in facet order", () => {
  const projects = ["z", "a"].map((id) => ({ kind: "project" as const, id, name: "Twin" }));
  const clusters = ["c2", "c1"].map((id) => ({
    id, title: "Work", project_id: "z", count: 1, kept: false,
  }));
  const mission = {
    id: "m", title: "Work review", state: "running", count: 3, by_project: { a: 2, z: 1 },
  };
  const other = { ...mission, id: "m2", by_project: { z: 0, a: 1, gone: 1 } };
  const facets = {
    projects,
    clusters: [...clusters, { ...clusters[0], id: "c3", project_id: "gone" }],
    missions: [mission, other, { ...mission, id: "legacy", by_project: undefined }],
  };
  const groups = groupTree(facets, true);
  expect(groups).toEqual([
    { p: projects[0], clusters, missions: [mission] },
    { p: projects[1], clusters: [], missions: [mission, other] },
  ]);
  const pick = (q: string) => firstMatch(treeMatches(groups, q), q);
  expect(pick("  tWiN ")).toEqual({ kind: "project", id: "z" });
  expect(pick("WORK")).toEqual({ kind: "cluster", id: "c2" });
  expect(pick("review")).toEqual({ kind: "mission", id: "m", project: "z" });
  expect(pick("  ")).toBeNull();
  expect(pick("absent")).toBeNull();
  // The result retains all children even when only the mission matched.
  expect(treeMatches(groups, "review")[0]).toEqual({ ...groups[0], nameHit: false });
  const disabled = treeMatches(groupTree(facets, false), "work");
  expect(firstMatch(disabled, "work")).toEqual({ kind: "mission", id: "m", project: "z" });
});

test("ownership is read once per cluster, mission and membership across repeated queries", () => {
  const reads = { owners: 0, missions: 0, memberships: 0 };
  const projects = Array.from({ length: 100 }, (_, i) => ({
    kind: "project" as const, id: String(i), name: `Project ${i}`,
  }));
  const clusters = projects.map((p) => ({
    id: `c${p.id}`, title: "Cluster", kept: false, count: 1,
    get project_id() {
      reads.owners++;
      return p.id;
    },
  }));
  const missions = projects.map((p, i) => ({
    id: `m${p.id}`, title: "Mission", state: "running", count: 2,
    get by_project() {
      reads.missions++;
      return new Proxy({ [p.id]: 1, [(i + 1) % projects.length]: 1 }, {
        get(target, key, receiver) {
          reads.memberships++;
          return Reflect.get(target, key, receiver);
        },
      });
    },
  }));
  const groups = groupTree({ projects, clusters, missions }, true);
  for (const q of ["", "c", "Mi", "missing", "project 10"]) {
    firstMatch(treeMatches(groups, q), q);
  }
  expect(reads).toEqual({ owners: 100, missions: 100, memberships: 200 });
});
