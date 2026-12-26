/** Settings → About → Edition (#2858): the card shows the server's edition and lock, applies a
 *  choice at once and re-reads the config, asks before a customised deck goes back to BattleLab
 *  (and only then), and says why a refused switch changed nothing. */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";

import { BrandCtx, STOCK_BRAND, type BrandInfo } from "../../app/brand";
import { ConfigReloadCtx } from "../../app/config";
import { api, ApiError } from "../../lib/api";
import type { BrandEdition } from "../../types/brandEditor";
import { EditionCard } from "./EditionCard";
import { MakeItYoursCtx } from "./MakeItYoursContext";

vi.mock("../../lib/api", () => ({
  api: { brandEdition: vi.fn(), setBrandEdition: vi.fn() },
  ApiError: class ApiError extends Error {
    status: number;
    record?: unknown;
    constructor(status: number, message: string, record?: unknown) {
      super(message);
      this.status = status;
      this.record = record;
    }
  },
}));

const view = (over: Partial<BrandEdition> = {}): BrandEdition => ({
  edition: "battlelab",
  source: "default",
  locked: null,
  customised: false,
  renamed: false,
  ...over,
});

const RENAMED: BrandInfo = { ...STOCK_BRAND, edition: "whitelabel", name: "Northwind Ops", hash: "abc123" };

function renderCard(
  brand: BrandInfo = STOCK_BRAND,
  wizard: (() => void) | null = null,
  reloads: () => Promise<boolean> = async () => true,
) {
  const reload = vi.fn(reloads);
  render(
    <BrandCtx.Provider value={brand}>
      <ConfigReloadCtx.Provider value={reload}>
        <MakeItYoursCtx.Provider value={wizard}>
          <EditionCard />
        </MakeItYoursCtx.Provider>
      </ConfigReloadCtx.Provider>
    </BrandCtx.Provider>,
  );
  return { reload };
}

beforeEach(() => {
  vi.mocked(api.brandEdition).mockReset();
  vi.mocked(api.setBrandEdition).mockReset();
});

test("BattleLab by default; white-label applies at once, re-reads the config and offers Make it yours", async () => {
  vi.mocked(api.brandEdition).mockResolvedValue(view());
  vi.mocked(api.setBrandEdition).mockResolvedValue({
    edition: view({ edition: "whitelabel", source: "setting" }),
    brand: { name: "BattleLab", edition: "whitelabel" },
  });
  const wizard = vi.fn();
  const { reload } = renderCard(STOCK_BRAND, wizard);
  const bl = await screen.findByTestId("edition-battlelab");
  expect(bl).toHaveAttribute("aria-checked", "true");
  expect(screen.getByTestId("edition-whitelabel")).toHaveAttribute("aria-checked", "false");
  expect(screen.getByRole("status")).toHaveTextContent("Turn white-label on");
  expect(screen.queryByTestId("edition-open-wizard")).toBeNull();

  await userEvent.click(screen.getByTestId("edition-whitelabel"));
  expect(api.setBrandEdition).toHaveBeenCalledWith("whitelabel");
  expect(screen.queryByTestId("edition-confirm")).toBeNull(); // switching on never asks
  await waitFor(() => expect(screen.getByTestId("edition-whitelabel")).toHaveAttribute("aria-checked", "true"));
  expect(reload).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("status")).toHaveTextContent("Saved. This deck is still BattleLab until you rename it.");
  await userEvent.click(screen.getByTestId("edition-open-wizard"));
  expect(wizard).toHaveBeenCalledTimes(1);
});

test("an uncustomised white-label deck goes back to BattleLab without asking", async () => {
  vi.mocked(api.brandEdition).mockResolvedValue(view({ edition: "whitelabel", source: "setting" }));
  vi.mocked(api.setBrandEdition).mockResolvedValue({ edition: view({ source: "setting" }) });
  renderCard({ ...STOCK_BRAND, edition: "whitelabel" });
  await userEvent.click(await screen.findByTestId("edition-battlelab"));
  expect(screen.queryByTestId("edition-confirm")).toBeNull();
  expect(api.setBrandEdition).toHaveBeenCalledWith("battlelab");
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Saved. This deck is BattleLab again"));
});

test("a customised deck asks first, names what returns, and Cancel changes nothing", async () => {
  vi.mocked(api.brandEdition).mockResolvedValue(
    view({ edition: "whitelabel", source: "setting", customised: true, renamed: true }),
  );
  vi.mocked(api.setBrandEdition).mockResolvedValue({ edition: view({ source: "setting" }) });
  renderCard(RENAMED);
  await userEvent.click(await screen.findByTestId("edition-battlelab"));
  const dialog = screen.getByTestId("edition-confirm");
  expect(dialog).toHaveTextContent("Switch this deck back to BattleLab?");
  expect(dialog).toHaveTextContent("BattleLab's name, logo and colours");
  expect(dialog).toHaveTextContent("the Generals as HQ contacts");
  expect(dialog).toHaveTextContent("usage analytics if you allowed it for BattleLab");
  expect(dialog).toHaveTextContent("Your brand (Northwind Ops) stays saved.");
  expect(api.setBrandEdition).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByTestId("edition-confirm")).toBeNull();
  expect(api.setBrandEdition).not.toHaveBeenCalled();

  await userEvent.click(screen.getByTestId("edition-battlelab"));
  await userEvent.click(screen.getByTestId("edition-confirm-go"));
  expect(api.setBrandEdition).toHaveBeenCalledWith("battlelab");
  await waitFor(() => expect(screen.queryByTestId("edition-confirm")).toBeNull());
});

test.each([
  ["environment", "AGENT_SESSIONS_EDITION"],
  ["pack", "AGENT_SESSIONS_BRAND_DIR"],
] as const)("locked by the %s: both choices are disabled and the line names %s", async (locked, name) => {
  vi.mocked(api.brandEdition).mockResolvedValue(
    view({ edition: "whitelabel", source: locked === "environment" ? "environment" : "setting", locked }),
  );
  renderCard({ ...STOCK_BRAND, edition: "whitelabel" });
  const line = await screen.findByTestId("edition-locked");
  expect(line).toHaveTextContent(name);
  // A locked switch doesn't promise "you can switch at any time".
  expect(screen.getByTestId("about-edition")).not.toHaveTextContent("switch at any time");
  expect(screen.getByTestId("edition-battlelab")).toBeDisabled();
  expect(screen.getByTestId("edition-whitelabel")).toBeDisabled();
  expect(api.setBrandEdition).not.toHaveBeenCalled();
});

test("a refused switch says why and shows the server's view again", async () => {
  vi.mocked(api.brandEdition)
    .mockResolvedValueOnce(view())
    .mockResolvedValue(view({ edition: "battlelab", source: "environment", locked: "environment" }));
  vi.mocked(api.setBrandEdition).mockRejectedValue(
    new ApiError(409, "locked", {
      detail: { locked: "environment", message: "AGENT_SESSIONS_EDITION is set in this install's environment" },
    }),
  );
  const { reload } = renderCard();
  await userEvent.click(await screen.findByTestId("edition-whitelabel"));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "The edition wasn't switched: AGENT_SESSIONS_EDITION is set in this install's environment",
  );
  expect(await screen.findByTestId("edition-locked")).toBeInTheDocument();
  expect(screen.getByTestId("edition-battlelab")).toHaveAttribute("aria-checked", "true");
  expect(reload).not.toHaveBeenCalled();
});

test("a switch committed on disk but not installed says it applies on the next start", async () => {
  vi.mocked(api.brandEdition).mockResolvedValue(view());
  vi.mocked(api.setBrandEdition).mockRejectedValue(new ApiError(500, "x", { install_error: "boom" }));
  renderCard();
  await userEvent.click(await screen.findByTestId("edition-whitelabel"));
  expect(await screen.findByRole("alert")).toHaveTextContent("it applies on the next start (boom)");
});

test("a switch onto a saved brand that doesn't load names the problem", async () => {
  vi.mocked(api.brandEdition).mockResolvedValue(view());
  vi.mocked(api.setBrandEdition).mockResolvedValue({
    edition: view({ edition: "whitelabel", source: "setting" }),
    brand: { name: "BattleLab", edition: "whitelabel", problem: "state: brand.current does not name a saved brand" },
  });
  renderCard();
  await userEvent.click(await screen.findByTestId("edition-whitelabel"));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("your saved brand doesn't load (state: brand.current does not name a saved brand)");
  expect(alert).toHaveTextContent("services off until you fix it in Settings → Brand");
});

test("a switch this tab couldn't re-read says to reload instead of claiming it shows", async () => {
  vi.mocked(api.brandEdition).mockResolvedValue(view());
  vi.mocked(api.setBrandEdition).mockResolvedValue({
    edition: view({ edition: "whitelabel", source: "setting" }),
    brand: { name: "BattleLab", edition: "whitelabel" },
  });
  renderCard(STOCK_BRAND, null, async () => false);
  await userEvent.click(await screen.findByTestId("edition-whitelabel"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Reload the page to see it");
  expect(screen.queryByText(/until you rename it/)).not.toBeInTheDocument();
});

test("an unreadable edition says so instead of guessing", async () => {
  vi.mocked(api.brandEdition).mockRejectedValue(new Error("down"));
  renderCard();
  expect(await screen.findByRole("alert")).toHaveTextContent("The edition couldn't be read.");
  expect(screen.queryByTestId("edition-choice")).toBeNull();
});

test("the card reads the edition again when the brand changes", async () => {
  vi.mocked(api.brandEdition).mockResolvedValue(view());
  const { rerender } = render(
    <BrandCtx.Provider value={STOCK_BRAND}>
      <EditionCard />
    </BrandCtx.Provider>,
  );
  await screen.findByTestId("edition-battlelab");
  vi.mocked(api.brandEdition).mockResolvedValue(view({ edition: "whitelabel", source: "setting" }));
  await act(async () => {
    rerender(
      <BrandCtx.Provider value={{ ...STOCK_BRAND, edition: "whitelabel", hash: "fff000" }}>
        <EditionCard />
      </BrandCtx.Provider>,
    );
  });
  await waitFor(() => expect(screen.getByTestId("edition-whitelabel")).toHaveAttribute("aria-checked", "true"));
  expect(api.brandEdition).toHaveBeenCalledTimes(2);
});
