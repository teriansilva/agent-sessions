/** A specialist's scope (#2715): the copy and the small rules the editor, card and rail share. */
import { expect, test } from "vitest";

import { allowedClasses, canEnforce, hasScope, normalised, scopeSummary } from "./scope";

test("no scope reads as unrestricted, and an empty object is no scope", () => {
  expect(hasScope(undefined)).toBe(false);
  expect(hasScope({})).toBe(false);
  expect(normalised({})).toBeUndefined();
  expect(scopeSummary(undefined)).toMatch(/^Unrestricted/);
});

test("both modes give the same allowed classes, in their fixed order", () => {
  expect(allowedClasses({ tools: { allow: ["web", "file_read"] } })).toEqual(["file_read", "web"]);
  expect(allowedClasses({ tools: { deny: ["shell", "file_write", "subagents"] } })).toEqual([
    "file_read",
    "web",
  ]);
  expect(allowedClasses({ mcp_servers: [] })).toBeNull();
});

test("the summary separates MCP servers from built-in tools and never says read-only", () => {
  const line = scopeSummary({ mcp_servers: ["forgejo"], tools: { allow: ["file_read"] } });
  expect(line).toBe(
    "MCP servers: forgejo · built-in tools: read files · unavailable: shell, write files, web, subagents",
  );
  expect(scopeSummary({ mcp_servers: [] })).toBe(
    "No MCP servers: only its own skills · every built-in tool",
  );
  expect(line).not.toMatch(/read-only|sandbox/i);
});

test("a scope is sent sorted, and only what is limited", () => {
  expect(normalised({ mcp_servers: ["b", "a"] })).toEqual({ mcp_servers: ["a", "b"] });
  expect(normalised({ tools: { deny: ["web"] } })).toEqual({ tools: { deny: ["web"] } });
});

test("enforcement is asked of the agent's tool channel kind, never its name", () => {
  expect(canEnforce("claude-mcp-config-flag", ["claude-mcp-config-flag"])).toBe(true);
  expect(canEnforce("codex-config-override", ["claude-mcp-config-flag"])).toBe(false);
  expect(canEnforce(null, ["claude-mcp-config-flag"])).toBe(false);
});
