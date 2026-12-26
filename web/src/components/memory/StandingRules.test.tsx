/** HQ's standing rules on the Memory page (#2729): listed in the order a session reads them, with
 *  the empty, full, not-sent and unreadable states said in words; Add rule shows the refusal. */
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { expect, test, vi } from "vitest";

import type { MemoryNote, MemoryRules } from "../../types/memory";
import { StandingRules } from "./StandingRules";

const rule = (slug: string, body: string, kind = "operator"): MemoryNote =>
  ({
    slug,
    name: slug,
    description: "",
    type: "rule",
    body,
    size: body.length,
    created: 100,
    updated: 100,
    revision: 1,
    links: [],
    session: { key: "", engine: "", kind: "", resolved: false },
    source: { kind, source: `ask_${"a".repeat(32)}/t`, quote: body },
  }) as MemoryNote;

const RULES: MemoryRules = { max: 20, chars: 600, sent: [], left_out: [], withheld: 0, unreadable: false };

function show(rules: Partial<MemoryRules>, notes: MemoryNote[], onAdd = vi.fn()) {
  render(
    <MemoryRouter>
      <StandingRules rules={{ ...RULES, ...rules }} notes={notes} busy={false} onAdd={onAdd} onEdit={vi.fn()} onForget={vi.fn()} />
    </MemoryRouter>,
  );
}

test("rules are listed in the order a session reads them; one left out says so", () => {
  show({ sent: ["b", "a"], left_out: ["c"] }, [
    rule("a", "Agents never pay.", "learned"),
    rule("b", "Be brief."),
    rule("c", "A long one."),
  ]);
  const rows = screen.getAllByTestId("memory-rule");
  expect(rows.map((r) => r.getAttribute("data-sent"))).toEqual(["true", "true", "false"]);
  expect(within(rows[0]).getByText("Be brief.")).toBeInTheDocument();
  expect(within(rows[1]).getByText(/Learned from your correction/)).toBeInTheDocument();
  expect(within(rows[2]).getByText(/Not sent · over the size limit/)).toBeInTheDocument();
  expect(screen.getByTestId("memory-rules-not-sent")).toHaveTextContent("Rules not sent: 1");
  expect(screen.getByTestId("memory-rules-count")).toHaveTextContent("3 of 20");
});

test("no rules: the empty state and Add rule", () => {
  show({}, []);
  expect(screen.getByTestId("memory-rules-empty")).toHaveTextContent("No standing rules yet.");
  expect(screen.getByTestId("memory-rules-add")).toBeEnabled();
});

test("full: Add rule is off and the page says why", () => {
  const notes = Array.from({ length: 19 }, (_, i) => rule(`r${i}`, `Rule ${i}.`));
  show({ sent: notes.map((n) => n.slug), withheld: 1 }, notes);
  expect(screen.getByTestId("memory-rules-full")).toHaveTextContent(/at most 20 rules/);
  expect(screen.getByTestId("memory-rules-add")).toBeDisabled();
  expect(screen.getByTestId("memory-rules-not-sent")).toHaveTextContent(/secret check/);
});

test("unreadable: said, and nothing offered", () => {
  show({ unreadable: true }, []);
  expect(screen.getByTestId("memory-rules-unreadable")).toHaveTextContent(/can.t be read right now/);
  expect(screen.queryByTestId("memory-rules-empty")).toBeNull();
  expect(screen.getByTestId("memory-rules-add")).toBeDisabled();
});

test("Add rule sends the name and the words, and shows a refusal", async () => {
  const onAdd = vi.fn().mockRejectedValueOnce(new Error("a standing rule is at most 600 characters"));
  show({}, [], onAdd);
  await userEvent.click(screen.getByTestId("memory-rules-add"));
  await userEvent.type(screen.getByLabelText("Name"), "Pay");
  await userEvent.type(screen.getByLabelText("Rule, in your words"), "Agents never pay.");
  await userEvent.click(screen.getByRole("button", { name: "Save rule" }));
  expect(onAdd).toHaveBeenCalledWith("Pay", "Agents never pay.");
  expect(await screen.findByTestId("memory-rules-why")).toHaveTextContent("at most 600 characters");
});
