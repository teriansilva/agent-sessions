/** "Something else" in the workflow gallery (#2731): the operator's sentence goes to HQ as a new
 *  conversation's first message, and nothing is set up on this page. */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";

import { somethingElse } from "../lib/workflows";
import { settingsPath } from "./settingsTabs";
import Workflows from "./Workflows";

const config = vi.hoisted(() => ({ value: { pulse: { configured: true } } as unknown }));
vi.mock("../app/config", () => ({ useConfig: () => config.value }));
vi.mock("../lib/api", () => ({
  ApiError: class ApiError extends Error {
    status = 0;
  },
  api: {
    workflowDefinitions: vi.fn(async () => ({
      engines: [{ id: "claude-api", label: "Claude Code (API)" }],
      definitions: [
        {
          id: "watch-a-price",
          title: "Watch a price",
          summary: "Checks products or pages.",
          category: "monitoring",
          runs_as: "session",
          first_run: true,
          questions: [],
          limits: {},
          needs: [],
          blocks: [],
        },
      ],
    })),
  },
}));

function Hq() {
  const state = useLocation().state as { hqCompose?: boolean; hqSeed?: { text?: string } } | null;
  return (
    <div data-testid="hq" data-compose={String(state?.hqCompose)}>
      {state?.hqSeed?.text}
    </div>
  );
}

function show() {
  return render(
    <MemoryRouter initialEntries={["/workflows?view=add"]}>
      <Routes>
        <Route path="/workflows" element={<Workflows />} />
        <Route path="/hq" element={<Hq />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  config.value = { pulse: { configured: true } };
});

test("the sentence is handed to HQ as a workflow request, once it is written", async () => {
  show();
  await screen.findByTestId("workflow-card");
  const ask = screen.getByTestId("workflow-else-ask");
  expect(ask).toBeDisabled();
  expect(screen.getByTestId("workflow-else-hint")).toHaveTextContent("Write a sentence first.");
  fireEvent.change(screen.getByLabelText("What do you want done?"), {
    target: { value: "  tell me every Monday   which reports changed " },
  });
  expect(screen.getByTestId("workflow-else-hint")).toHaveTextContent("Nothing is set up until you confirm");
  fireEvent.click(ask);
  const hq = await screen.findByTestId("hq");
  expect(hq).toHaveAttribute("data-compose", "true");
  expect(hq).toHaveTextContent("Set up a workflow for me: tell me every Monday which reports changed");
});

test("a sentence of spaces sends nothing", async () => {
  show();
  await screen.findByTestId("workflow-card");
  fireEvent.change(screen.getByTestId("workflow-else-text"), { target: { value: "   " } });
  fireEvent.submit(screen.getByTestId("workflow-else"));
  await waitFor(() => expect(screen.queryByTestId("hq")).toBeNull());
  expect(screen.getByTestId("workflow-else-ask")).toBeDisabled();
});

test("without an AI endpoint the entry says what HQ needs and offers no field", async () => {
  config.value = { pulse: { configured: false } };
  show();
  await screen.findByTestId("workflow-card");
  expect(screen.getByTestId("workflow-else-unavailable")).toHaveTextContent("HQ needs an AI endpoint first.");
  expect(screen.queryByTestId("workflow-else-text")).toBeNull();
  expect(screen.queryByTestId("workflow-else-ask")).toBeNull();
  const link = within(screen.getByTestId("workflow-else-unavailable")).getByRole("link");
  expect(link).toHaveAttribute("href", settingsPath("ai-endpoint"));
});

test("the blocks can still be put together by hand", async () => {
  show();
  await screen.findByTestId("workflow-card");
  const entry = within(screen.getByTestId("workflows-something-else"));
  expect(entry.getByRole("link", { name: "New automation" })).toBeVisible();
  expect(entry.getByRole("link", { name: "New prompt template" })).toHaveAttribute("href", "/templates/new");
});

test("the handed-over text is one line and capped", () => {
  expect(somethingElse("a\n\nb   c")).toBe("Set up a workflow for me: a b c");
  expect(somethingElse("x".repeat(900))).toHaveLength("Set up a workflow for me: ".length + 400);
});
