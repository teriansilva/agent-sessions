import { act, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";
import { api } from "../lib/api";
import type { Automation, AutomationList } from "../types/automations";
import { HqSetupsList } from "./HqSetupsList";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return { ...actual, api: { automations: vi.fn() } };
});

const auto = (over: Partial<Automation>): Automation =>
  ({
    id: "a1",
    name: "Watch a price",
    enabled: true,
    paused: false,
    paused_reason: "",
    needs_reapproval: false,
    made_from: null,
    ...over,
  }) as Automation;

const list = (automations: Automation[]) =>
  ({ automations, loop: { enabled: true, owner: true } }) as unknown as AutomationList;

async function show() {
  render(
    <StrictMode>
      <MemoryRouter>
        <HqSetupsList />
      </MemoryRouter>
    </StrictMode>,
  );
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.mocked(api.automations).mockReset();
});

test("lists only the automations HQ set up itself, each linked to its page (#2792)", async () => {
  const gallery = { kind: "workflow_gallery", item: "watch-a-price", title: "Watch a price", install: "w", at: 1 };
  vi.mocked(api.automations).mockResolvedValue(
    list([
      auto({ id: "a1", name: "GPU price", made_from: { ...gallery, by: "hq" } }),
      auto({ id: "a2", name: "Mine", made_from: gallery }),
      auto({ id: "a3", name: "Built by hand" }),
      auto({ id: "a4", name: "Paused one", paused: true, made_from: { ...gallery, by: "hq" } }),
    ]),
  );
  await show();
  expect(screen.getByTestId("hq-setup-a1").textContent).toMatch(/GPU price.*On · from “Watch a price”/);
  expect(screen.getByTestId("hq-setup-a4").textContent).toMatch(/Paused/);
  expect(screen.queryByTestId("hq-setup-a2")).toBeNull();
  expect(screen.queryByTestId("hq-setup-a3")).toBeNull();
  expect(screen.getByRole("link", { name: "GPU price" }).getAttribute("href")).toMatch(/a1$/);
});

test("nothing set up by HQ reads as empty", async () => {
  vi.mocked(api.automations).mockResolvedValue(list([auto({ id: "a2" })]));
  await show();
  expect(screen.getByTestId("hq-setups-empty")).toBeInTheDocument();
});

test("an unreadable list says so and offers Retry", async () => {
  vi.mocked(api.automations).mockRejectedValue(new Error("down"));
  await show();
  expect(screen.getByTestId("hq-setups-unreadable")).toBeInTheDocument();
});
