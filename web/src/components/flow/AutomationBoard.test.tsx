/** The board needs three reads. Whichever fails is said, and trying again gets the page going (#3033). */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { beforeEach, expect, it, vi } from "vitest";

import { api } from "../../lib/api";
import type { Automation, AutomationList } from "../../types/automations";
import type { AutomationFlow } from "../../types/automationFlow";
import { AutomationBoard } from "./AutomationBoard";

vi.mock("./FlowCanvas", () => ({ FlowCanvas: () => null }));
vi.mock("./NodePalette", () => ({ NodePalette: () => null }));
vi.mock("../automations/AutomationFields", () => ({ AutomationFields: () => null }));

const TRIGGER = { kind: "manual" as const };
const ROW = {
  id: "a1", name: "Nightly", revision: 1, enabled: false, needs_reapproval: false, state: "off",
  trigger: TRIGGER, action: { kind: "tell_hq", message: { text: "Hello" } }, limits: {},
} as unknown as Automation;
const FLOW = {
  automation: { id: "a1", name: "Nightly", trigger: TRIGGER, action: { kind: "tell_hq", id: "tell_hq", label: "Tell HQ" }, blocks: [] },
  source: "plan", run: null, runs: [], mission: null, reason: null, steps: [], objectives: [],
} as unknown as AutomationFlow;
const reads = {
  automation: vi.spyOn(api, "automation"),
  automationFlow: vi.spyOn(api, "automationFlow"),
  automations: vi.spyOn(api, "automations"),
};
beforeEach(() => {
  reads.automation.mockReset().mockResolvedValue(ROW);
  reads.automationFlow.mockReset().mockResolvedValue(FLOW);
  reads.automations.mockReset().mockResolvedValue({ limits: { timezone: "UTC" } } as AutomationList);
  vi.spyOn(api, "flowNodes").mockResolvedValue({ project_id: null, sources: [], nodes: [] });
});

it.each(["automation", "automationFlow", "automations"] as const)("%s failing is said, and trying again opens the board", async (read) => {
  reads[read].mockRejectedValueOnce(new Error("offline"));
  render(<RouterProvider router={createMemoryRouter([{ path: "/", element: <AutomationBoard id="a1" /> }])} />);
  expect(await screen.findByRole("alert")).toBeInTheDocument();
  expect(screen.queryByTestId("board-panel")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByTestId("board-panel")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
});
