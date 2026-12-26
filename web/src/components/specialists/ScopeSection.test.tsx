/** The editor's Scope section (#2715): two independent switches, a mode switch that keeps what was
 *  allowed, a saved server the Library lost stays listed, and an agent that can't enforce it named. */
import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { expect, test } from "vitest";

import type { SpecialistScope } from "../../types/specialists";
import { ScopeSection } from "./ScopeSection";

function Harness({
  initial,
  refused = null,
  seen,
}: {
  initial?: SpecialistScope;
  refused?: string | null;
  seen: (s: SpecialistScope | undefined) => void;
}) {
  const [scope, setScope] = useState<SpecialistScope | undefined>(initial);
  return (
    <ScopeSection
      scope={scope}
      onChange={(s) => {
        seen(s);
        setScope(s);
      }}
      library={["forgejo"]}
      builtins={["battlelab_hq", "battlelab_memory"]}
      refused={refused}
    />
  );
}

test("unrestricted until a switch is on; an empty MCP list is a real limit", () => {
  const got: (SpecialistScope | undefined)[] = [];
  render(<Harness seen={(s) => got.push(s)} />);
  expect(screen.getByTestId("scope-summary")).toHaveTextContent(/^Unrestricted/);
  fireEvent.click(screen.getByTestId("scope-limit-mcp"));
  expect(got.at(-1)).toEqual({ mcp_servers: [] });
  expect(screen.getByTestId("scope-summary")).toHaveTextContent("No MCP servers");
  fireEvent.click(screen.getByTestId("scope-server-battlelab_hq"));
  expect(got.at(-1)).toEqual({ mcp_servers: ["battlelab_hq"] });
  fireEvent.click(screen.getByTestId("scope-limit-mcp"));
  expect(got.at(-1)).toBeUndefined();
});

test("switching allow ↔ block keeps the same allowed tools", () => {
  const got: (SpecialistScope | undefined)[] = [];
  render(<Harness initial={{ tools: { allow: ["file_read"] } }} seen={(s) => got.push(s)} />);
  fireEvent.click(screen.getByTestId("scope-mode-deny"));
  expect(got.at(-1)).toEqual({ tools: { deny: ["shell", "file_write", "web", "subagents"] } });
  fireEvent.click(screen.getByTestId("scope-mode-allow"));
  expect(got.at(-1)).toEqual({ tools: { allow: ["file_read"] } });
});

test("a saved server the Library no longer has stays listed so it can be unticked", () => {
  render(<Harness initial={{ mcp_servers: ["gone-server"] }} seen={() => {}} />);
  expect(screen.getByTestId("scope-server-gone-server")).toBeChecked();
  expect(screen.getByText(/Not in your Library/)).toBeInTheDocument();
});

test("an agent that can't enforce a scope is named, and the copy promises no sandbox", () => {
  render(<Harness initial={{ mcp_servers: [] }} refused="Codex" seen={() => {}} />);
  expect(screen.getByTestId("scope-refused")).toHaveTextContent("Codex can’t enforce a scope");
  expect(screen.getByTestId("specialist-scope").textContent).toMatch(/keeps all of its own operations/);
  expect(screen.getByTestId("specialist-scope").textContent).not.toMatch(/sandbox|read-only/i);
});
