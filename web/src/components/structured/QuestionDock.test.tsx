/** The decision dock (#2668): what it holds, how it pages, and that a newcomer never takes the
 *  place of the item on screen. */
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";

import { DockedQuestion, QuestionDock } from "./QuestionDock";
import { useDecisionDock } from "./useDecisionDock";
import { DecisionDock, QuestionDockTarget } from "./questionDockContext";

type Item = { key: string; label: string; count?: number; body?: ReactNode };

function Pane({ items }: { items: Item[] }) {
  const [target, setTarget] = useState<HTMLDivElement | null>(null);
  const dock = useDecisionDock();
  return (
    <DecisionDock.Provider value={dock}>
      <QuestionDockTarget.Provider value={target}>
        <div data-testid="log">
          {items.map((i) => (
            <DockedQuestion key={i.key} dockKey={i.key} label={i.label} count={i.count ?? 1}
              hint="decide below ↓" markerTestId="structured-decision-marker">
              {i.body ?? (
                <section data-testid="structured-request">
                  <p>{i.label}</p>
                  <button type="button">Allow once · {i.key}</button>
                </section>
              )}
            </DockedQuestion>
          ))}
        </div>
      </QuestionDockTarget.Provider>
      <QuestionDock dock={dock} dockRef={setTarget} />
    </DecisionDock.Provider>
  );
}

const dock = () => screen.getByTestId("structured-question-dock");
const shown = () =>
  within(dock()).getAllByRole("button", { name: /^Allow once/ }).map((b) => b.textContent);

afterEach(() => vi.useRealTimers());

test("nothing docked: the dock is hidden and takes no room", () => {
  render(<Pane items={[]} />);
  expect(dock()).not.toBeVisible();
});

test("a docked request leaves its marker in the log; the dock counts every decision it holds", () => {
  render(<Pane items={[{ key: "turn:a", label: "2 requests waiting", count: 2 }]} />);
  expect(dock()).toBeVisible();
  expect(within(screen.getByTestId("log")).queryByTestId("structured-request")).toBeNull();
  expect(within(screen.getByTestId("log")).getByTestId("structured-decision-marker")).toHaveTextContent(
    "2 requests waiting· decide below ↓",
  );
  expect(screen.getByTestId("structured-dock-count")).toHaveTextContent("// 2 waiting");
  // One item: no pager.
  expect(screen.queryByTestId("structured-dock-position")).toBeNull();
});

test("several items page one at a time, newest first; Previous / Next are buttons that keep focus", async () => {
  const user = userEvent.setup();
  render(<Pane items={[{ key: "a", label: "Older" }, { key: "b", label: "Newer" }]} />);
  expect(shown()).toEqual(["Allow once · b"]);
  expect(screen.getByTestId("structured-dock-position")).toHaveTextContent("1/2");
  expect(screen.getByTestId("structured-dock-count")).toHaveTextContent("// 2 waiting");
  const next = screen.getByRole("button", { name: "Next decision" });
  next.focus();
  await user.keyboard("{Enter}");
  expect(shown()).toEqual(["Allow once · a"]);
  expect(screen.getByTestId("structured-dock-position")).toHaveTextContent("2/2");
  expect(next).toHaveFocus();
  await user.keyboard(" ");
  expect(shown()).toEqual(["Allow once · b"]);
  await user.click(screen.getByRole("button", { name: "Previous decision" }));
  expect(shown()).toEqual(["Allow once · a"]);
});

test("a newcomer raises the count but never takes the place of the item on screen", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const { rerender } = render(<Pane items={[{ key: "a", label: "First" }]} />);
  expect(shown()).toEqual(["Allow once · a"]);
  act(() => vi.setSystemTime(Date.now() + 5_000));
  rerender(<Pane items={[{ key: "a", label: "First" }, { key: "b", label: "Second" }]} />);
  expect(shown()).toEqual(["Allow once · a"]);
  expect(screen.getByTestId("structured-dock-count")).toHaveTextContent("// 2 waiting");
  // The shown one settles: the remaining one shows.
  rerender(<Pane items={[{ key: "b", label: "Second" }]} />);
  expect(shown()).toEqual(["Allow once · b"]);
});

test("the marker brings its own item forward and expands a minimised dock", async () => {
  const user = userEvent.setup();
  render(<Pane items={[{ key: "a", label: "Older" }, { key: "b", label: "Newer" }]} />);
  const minimise = screen.getByTestId("structured-dock-minimise");
  await user.click(minimise);
  expect(minimise).toHaveAttribute("aria-expanded", "false");
  expect(dock()).toHaveAttribute("data-minimised", "true");
  const markers = screen.getAllByTestId("structured-decision-marker");
  await user.click(markers[0]);
  expect(minimise).toHaveAttribute("aria-expanded", "true");
  expect(shown()).toEqual(["Allow once · a"]);
});

test("a question inside a docked item renders in place: nothing portals twice", () => {
  render(
    <Pane
      items={[{
        key: "turn:q",
        label: "1 request waiting",
        body: (
          <DockedQuestion label="Claude Code is waiting for your answer">
            <div data-testid="inner-question">which colour?</div>
          </DockedQuestion>
        ),
      }]}
    />,
  );
  expect(within(dock()).getByTestId("inner-question")).toBeInTheDocument();
  // Only the outer item's marker: the inner question made none.
  expect(screen.getAllByTestId("structured-decision-marker")).toHaveLength(1);
  expect(screen.queryByTestId("structured-question-marker")).toBeNull();
});
