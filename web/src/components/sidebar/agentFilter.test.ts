import { expect, test } from "vitest";

import { agentPatch, agentValue, groupsOf } from "./agentFilter";

test("the menu value names the one filter in force", () => {
  expect(agentValue({})).toBe("");
  expect(agentValue({ engine: "claude" })).toBe("claude");
  expect(agentValue({ room: "any" })).toBe("room:any");
  expect(agentValue({ specialist: "sp:1" })).toBe("specialist:sp:1");
});

test("picking one clears the other three; an unknown value clears all", () => {
  expect(agentPatch("room:abc")).toEqual({ engine: "", specialist: "", room: "abc", runtime: "" });
  expect(agentPatch("specialist:sp:1").specialist).toBe("sp:1");
  expect(agentPatch("claude")).toEqual({ engine: "claude", specialist: "", room: "", runtime: "" });
  expect(agentPatch("")).toEqual({ engine: "", specialist: "", room: "", runtime: "" });
  expect(agentPatch("bogus:x")).toEqual({ engine: "", specialist: "", room: "", runtime: "" });
});

test("a group with one value or none is not offered", () => {
  expect(groupsOf({ engines: ["claude"], runtimes: { pty: 3 } }, {})).toEqual([]);
  const g = groupsOf(
    {
      engines: ["claude", "codex"],
      specialists: [{ id: "s1", title: "Designer", count: 1 }],
      rooms: [{ id: "r1", title: "Landing page", count: 2 }],
      runtimes: { pty: 3, api: 2, chat: 1 },
    },
    {},
  );
  expect(g.map((x) => x.label)).toEqual(["Agent", "Specialist", "Room", "Runs as"]);
  expect(g[2].options).toEqual([
    { value: "room:any", label: "Any room" },
    { value: "room:r1", label: "Landing page" },
  ]);
  expect(g[3].options.map((o) => o.label)).toEqual(["API sessions", "Terminal sessions"]);
});

test("the filter in force stays listed when nothing in scope carries it", () => {
  const g = groupsOf({ engines: ["claude"], rooms: [] }, { room: "gone" });
  expect(g).toEqual([{ label: "Room", options: [{ value: "room:gone", label: "gone" }] }]);
});
