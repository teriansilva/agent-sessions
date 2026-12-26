import { fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, test, vi } from "vitest";
import type { Filters } from "../../hooks/useSessionsList";
import { ScopeTags } from "./ScopeTags";

const base: Filters = { q: "", project: "", engine: "", archived: false };
const ref = (id: string, name: string, count: number) => ({
  kind: "project" as const,
  id,
  name,
  color: "",
  count,
});
const facets = {
  projects: [ref("p-a", "Sophia", 30), ref("p-b", "chrononote", 17)],
  clusters: [
    { id: "tc_a1", title: "API review", kept: false, project_id: "p-a", count: 8 },
    { id: "tc_b1", title: "Shadow pilot", kept: false, project_id: "p-b", count: 9 },
  ],
};

function tags(filters: Filters, over: Partial<Parameters<typeof ScopeTags>[0]> = {}) {
  const onChange = vi.fn();
  const el = (f: Filters, o: Partial<Parameters<typeof ScopeTags>[0]> = over) => (
    <MemoryRouter>
      <ScopeTags filters={f} facets={facets} clustersOn configured onChange={onChange} {...o} />
    </MemoryRouter>
  );
  const r = render(el(filters));
  return { onChange, ...r, el };
}

const input = () => screen.getByRole("textbox", { name: "Find a project or cluster" });
const toggle = () => screen.getByRole("button", { name: "Projects and clusters" });
const tree = () => screen.queryByTestId("project-tree");
const open = () => fireEvent.click(input());

test("every pick is a chip with its own remove button (#2438)", () => {
  const { onChange } = tags({ ...base, projects: ["p-a"], clusters: ["tc_b1"] });
  expect(screen.getByRole("group", { name: "Projects & clusters" })).toBeInTheDocument();
  const chips = screen.getAllByTestId("scope-chip");
  expect(chips.map((c) => c.textContent)).toEqual(["Sophia", "chrononote › Shadow pilot"]);
  fireEvent.click(screen.getByRole("button", { name: "Remove chrononote › Shadow pilot" }));
  expect(onChange).toHaveBeenLastCalledWith({
    projects: ["p-a"],
    clusters: [],
    project: "",
    cluster: "",
  });
});

test("closed, the filter is one field: no tree is mounted, and the empty field says All projects", () => {
  tags(base);
  expect(tree()).toBeNull();
  expect(input()).toHaveAttribute("placeholder", "All projects");
  expect(input()).not.toHaveAttribute("aria-controls");
  expect(toggle()).toHaveAttribute("aria-expanded", "false");
  // No listbox anywhere: an open one is a surface over HQ (`escOwner.ts`), a hidden one too.
  expect(document.querySelector('[role="listbox"]')).toBeNull();
});

test("the field opens the tree as its dropdown; the chevron toggles it (#2449)", () => {
  tags(base);
  open();
  const drop = screen.getByRole("group", { name: "Projects and clusters" });
  expect(within(drop).getByTestId("project-tree")).toBeInTheDocument();
  expect(input()).toHaveAttribute("aria-controls", drop.id);
  expect(toggle()).toHaveAttribute("aria-expanded", "true");
  expect(within(drop).getAllByTestId("project-node").map((n) => n.textContent)).toEqual([
    "Sophia30",
    "chrononote17",
  ]);
  // No "All sessions" node: the field is the one statement of the selection.
  expect(within(drop).queryByRole("button", { name: /All sessions/ })).toBeNull();
  fireEvent.click(toggle());
  expect(tree()).toBeNull();
  fireEvent.click(toggle());
  expect(tree()).not.toBeNull();
});

test("typing narrows the tree locally and asks nothing of the server (#2449)", () => {
  const { onChange } = tags(base);
  fireEvent.change(input(), { target: { value: "shadow" } });
  expect(tree()).not.toBeNull();
  expect(screen.getAllByTestId("project-node").map((n) => n.textContent)).toEqual(["chrononote17"]);
  expect(screen.getByTestId("cluster-node")).toHaveTextContent("Shadow pilot");
  fireEvent.change(input(), { target: { value: "zzz" } });
  expect(screen.getByText("No project or cluster matches “zzz”.")).toBeInTheDocument();
  expect(onChange).not.toHaveBeenCalled();
});

test("typing and Enter share one grouping until facets or cluster availability change", () => {
  let walks = 0;
  const mission = {
    id: "m", title: "Shadow mission", state: "running", count: 2,
    by_project: new Proxy({ "p-a": 1, "p-b": 1 }, {
      ownKeys(target) {
        walks++;
        return Reflect.ownKeys(target);
      },
    }),
  };
  const first = { ...facets, missions: [mission] };
  const { rerender, el, onChange } = tags(base, { facets: first });
  for (const value of ["s", "sh", "shadow"]) fireEvent.change(input(), { target: { value } });
  expect(screen.getAllByTestId("cluster-mission-node")).toHaveLength(2);
  expect(walks).toBe(1);
  // Move the matching cluster ahead of the mission in the first project.
  const next = { ...first, clusters: [{ ...facets.clusters[1], project_id: "p-a" }] };
  rerender(el(base, { facets: next }));
  expect(walks).toBe(2);
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({
    clusters: ["tc_b1"], clusterParents: { tc_b1: "p-a" },
  }));
  expect(walks).toBe(2);
  fireEvent.change(input(), { target: { value: "shadow" } });
  rerender(el(base, { facets: next, clustersOn: false }));
  expect(screen.queryByTestId("cluster-node")).toBeNull();
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(onChange).toHaveBeenLastCalledWith(expect.objectContaining({ projects: ["p-a"], mission: "m" }));
  expect(walks).toBe(3);
  rerender(el(base, { facets: next }));
  fireEvent.change(input(), { target: { value: "pilot" } });
  expect(screen.getByTestId("cluster-node")).toHaveTextContent("Shadow pilot");
  expect(walks).toBe(4);
});

test("a tree pick keeps the dropdown open; a picked node says so (#2449)", () => {
  const { onChange, rerender, el } = tags(base);
  open();
  fireEvent.click(screen.getAllByTestId("project-node")[1]);
  expect(onChange).toHaveBeenLastCalledWith({
    projects: ["p-b"],
    clusters: [],
    project: "",
    cluster: "",
  });
  rerender(el({ ...base, projects: ["p-b"] }));
  expect(tree()).not.toBeNull();
  expect(screen.getAllByTestId("project-node")[1]).toHaveAttribute("aria-pressed", "true");
  expect(screen.getAllByTestId("scope-chip").map((c) => c.textContent)).toEqual(["chrononote"]);
});

test("the keyboard: Enter picks the first match, ↓ enters the tree, Esc closes and clears (#2449)", () => {
  const { onChange } = tags(base);
  input().focus();
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  expect(tree()).not.toBeNull();
  fireEvent.keyDown(input(), { key: "ArrowDown" });
  // Focus moves into the tree: its first button (a fold chevron or a node).
  expect(screen.getByTestId("project-tree").contains(document.activeElement)).toBe(true);
  // Esc from inside the tree closes it and hands focus back to the input.
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  expect(tree()).toBeNull();
  expect(document.activeElement).toBe(input());
  // Enter with nothing typed picks nothing.
  open();
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.change(input(), { target: { value: "chro" } });
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(onChange).toHaveBeenLastCalledWith({
    projects: ["p-b"],
    clusters: [],
    project: "",
    cluster: "",
  });
  fireEvent.change(input(), { target: { value: "half" } });
  fireEvent.keyDown(input(), { key: "Escape" });
  expect(tree()).toBeNull();
  expect(input()).toHaveValue("");
});

test("Esc that closes the dropdown is its own: it does not reach the document (the phone drawer) (#2449)", () => {
  tags(base);
  const doc = vi.fn();
  document.addEventListener("keydown", doc);
  try {
    open();
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(doc).not.toHaveBeenCalled();
    // Closed, Esc is not the field's: it reaches the document as before.
    fireEvent.keyDown(input(), { key: "Escape" });
    expect(doc).toHaveBeenCalledTimes(1);
  } finally {
    document.removeEventListener("keydown", doc);
  }
});

test("Backspace on an empty input removes the last chip (#2438)", () => {
  const { onChange } = tags({ ...base, projects: ["p-a", "p-b"] });
  fireEvent.keyDown(input(), { key: "Backspace" });
  expect(onChange).toHaveBeenLastCalledWith({
    projects: ["p-a"],
    clusters: [],
    project: "",
    cluster: "",
  });
});

test("a failed cluster filter is said under the field, closed or open (#2449)", () => {
  tags(base, { filterUnavailable: true });
  expect(tree()).toBeNull();
  expect(screen.getByText(/The cluster filter could not be applied/)).toBeInTheDocument();
});

test("a pick the facets no longer list keeps an honest, removable name (#2438)", () => {
  const { rerender, onChange, el } = tags({ ...base, projects: ["p-gone"], clusters: ["tc_a1"] });
  expect(screen.getByRole("button", { name: "Remove Project no longer there" })).toBeInTheDocument();
  // Clusters unreadable: the chip keeps the title it had and says so.
  rerender(
    el({ ...base, projects: ["p-gone"], clusters: ["tc_a1"] }, { facets: { projects: facets.projects } }),
  );
  expect(screen.getByRole("button", { name: "Remove API review (unavailable)" })).toBeInTheDocument();
  // A cluster that has gone from a readable store.
  rerender(el({ ...base, clusters: ["tc_zz"] }));
  fireEvent.click(screen.getByRole("button", { name: "Remove Cluster no longer there" }));
  expect(onChange).toHaveBeenLastCalledWith({
    projects: [],
    clusters: [],
    project: "",
    cluster: "",
  });
});

test("Not clustered is one chip; with clusters off no cluster is offered (#2438)", () => {
  tags({ ...base, projects: ["p-a"], cluster: "none" });
  expect(screen.getAllByTestId("scope-chip").map((c) => c.textContent)).toEqual([
    "Sophia › Not clustered",
  ]);
  document.body.innerHTML = "";
  tags(base, { clustersOn: false });
  fireEvent.change(input(), { target: { value: "API" } });
  expect(screen.queryByTestId("cluster-node")).toBeNull();
  expect(screen.getByText("No project or cluster matches “API”.")).toBeInTheDocument();
});

test("picking a cluster records its project with the pick (#2438 review)", () => {
  const { onChange } = tags(base);
  fireEvent.change(input(), { target: { value: "Shadow" } });
  fireEvent.keyDown(input(), { key: "Enter" });
  expect(onChange).toHaveBeenLastCalledWith({
    projects: [],
    clusters: ["tc_b1"],
    project: "",
    cluster: "",
    clusterParents: { tc_b1: "p-b" },
  });
});

test("adding a tag clears a mission; removing a chip leaves it (#2438 review)", () => {
  const withMission: Filters = { ...base, projects: ["p-a"], mission: "msn_1" };
  const { onChange, unmount } = tags(withMission);
  fireEvent.change(input(), { target: { value: "Shadow" } });
  fireEvent.keyDown(input(), { key: "Enter" });
  // mission ∧ cluster could only be empty: the mission goes with the add.
  expect(onChange).toHaveBeenLastCalledWith(
    expect.objectContaining({ projects: ["p-a"], clusters: ["tc_b1"], mission: "" }),
  );
  unmount();
  const again = tags(withMission);
  fireEvent.click(screen.getByRole("button", { name: "Remove Sophia" }));
  expect(again.onChange).toHaveBeenLastCalledWith(
    expect.not.objectContaining({ mission: expect.anything() }),
  );
});

test("Enter picks exactly what a click on the tree's first match picks: project, cluster, mission (#2449 review)", () => {
  const withMissions = {
    ...facets,
    projects: [...facets.projects, ref("p-c", "infra", 4)],
    missions: [
      { id: "msn_r", title: "Release train", state: "running", count: 2, by_project: { "p-c": 2 } },
    ],
  };
  // [query, the node a click would press as the first match]
  const cases: [string, () => HTMLElement][] = [
    ["chro", () => screen.getAllByTestId("project-node")[0]],
    ["review", () => screen.getAllByTestId("cluster-node")[0]],
    // Mission-only match: infra stays for its mission, unfolded to show it.
    ["train", () => screen.getAllByTestId("cluster-mission-node")[0]],
  ];
  for (const [q, node] of cases) {
    const byKey = tags(base, { facets: withMissions });
    fireEvent.change(input(), { target: { value: q } });
    fireEvent.keyDown(input(), { key: "Enter" });
    const keyed = byKey.onChange.mock.calls.at(-1)?.[0];
    byKey.unmount();
    const byClick = tags(base, { facets: withMissions });
    fireEvent.change(input(), { target: { value: q } });
    fireEvent.click(node());
    expect(keyed, q).toBeDefined();
    expect(byClick.onChange.mock.calls.at(-1)?.[0], q).toEqual(keyed);
    byClick.unmount();
  }
});
