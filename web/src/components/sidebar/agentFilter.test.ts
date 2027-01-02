import { expect, test } from "vitest";

import { ANY_ROOM, agentPatch, agentValue, groupsOf, roomOptions } from "./agentFilter";

test("the menu value names the one filter in force", () => {
  expect(agentValue({})).toBe("");
  expect(agentValue({ engine: "claude" })).toBe("claude");
  expect(agentValue({ specialist: "sp:1" })).toBe("specialist:sp:1");
});

test("picking one clears the other two; an unknown value clears all", () => {
  expect(agentPatch("runtime:api")).toEqual({ engine: "", specialist: "", runtime: "api" });
  expect(agentPatch("specialist:sp:1").specialist).toBe("sp:1");
  expect(agentPatch("claude")).toEqual({ engine: "claude", specialist: "", runtime: "" });
  expect(agentPatch("")).toEqual({ engine: "", specialist: "", runtime: "" });
  expect(agentPatch("bogus:x")).toEqual({ engine: "", specialist: "", runtime: "" });
});

test("a group with one value or none is not offered", () => {
  expect(groupsOf({ engines: ["claude"], runtimes: { pty: 3 } }, {})).toEqual([]);
  const g = groupsOf(
    {
      engines: ["claude", "codex"],
      specialists: [{ id: "s1", title: "Designer", count: 1 }],
      runtimes: { pty: 3, api: 2, chat: 1 },
    },
    {},
  );
  expect(g.map((x) => x.label)).toEqual(["Agent", "Specialist", "Runs as"]);
  expect(g[2].options.map((o) => o.label)).toEqual(["API sessions", "Terminal sessions"]);
});

test("the filter in force stays listed when nothing in scope carries it", () => {
  const g = groupsOf({ engines: ["claude"] }, { specialist: "gone" });
  expect(g).toEqual([{ label: "Specialist", options: [{ value: "specialist:gone", label: "gone" }] }]);
});

test("the room menu: any room, then each room with its sessions counted", () => {
  expect(roomOptions(undefined, "")).toEqual([]);
  expect(roomOptions([], "")).toEqual([]);
  const rooms = [
    { id: "r1", title: "Landing page", count: 2 },
    { id: "r2", title: "Infra", count: 1 },
  ];
  expect(roomOptions(rooms, "")).toEqual([
    { value: ANY_ROOM, label: "In any room (3)" },
    { value: "r1", label: "Landing page (2)" },
    { value: "r2", label: "Infra (1)" },
  ]);
  // Picked, and nothing in scope is in it: it stays listed, or the menu would show another pick.
  expect(roomOptions(rooms, "gone").at(-1)?.value).toBe("gone");
  expect(roomOptions([], "gone").map((o) => o.value)).toEqual([ANY_ROOM, "gone"]);
});
