import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import { BrandCtx, STOCK_BRAND } from "../app/brand";
import { ConfigCtx } from "../app/config";
import { api } from "../lib/api";
import type { AppConfig } from "../types/api";
import { AccentProvider } from "./AccentProvider";
import { useAccent } from "./accentStore";
import { ACCENT_STORAGE_KEY } from "./applyAccent";

vi.mock("../lib/api", () => ({
  api: { setAccent: vi.fn().mockResolvedValue({ accent: "#c02020" }) },
}));

function Harness() {
  const { accent, setAccent } = useAccent();
  return (
    <button type="button" onClick={() => setAccent("#c02020")}>
      {accent}
    </button>
  );
}

function renderWithConfig(config: AppConfig | null) {
  return render(
    <ConfigCtx.Provider value={config}>
      <AccentProvider>
        <Harness />
      </AccentProvider>
    </ConfigCtx.Provider>,
  );
}

beforeEach(() => {
  localStorage.clear();
  document.documentElement.removeAttribute("style");
  vi.clearAllMocks();
});

test("setAccent applies inline, caches locally, normalizes, and persists to the server", async () => {
  renderWithConfig(null);
  expect(screen.getByRole("button")).toHaveTextContent("#ffb000"); // default

  await userEvent.click(screen.getByRole("button")); // Harness picks #c02020

  expect(screen.getByRole("button")).toHaveTextContent("#c02020");
  expect(document.documentElement.style.getPropertyValue("--accent")).toBe(
    "#c02020",
  );
  expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe("#c02020");
  expect(api.setAccent).toHaveBeenCalledWith("#c02020");
});

test("seeds from the server on a fresh device (no local choice)", async () => {
  renderWithConfig({
    csrf: "x",
    new_session_engines: [],
    terminal_backend: "ws",
    accent: "#3fbf6f",
  });
  await waitFor(() =>
    expect(screen.getByRole("button")).toHaveTextContent("#3fbf6f"),
  );
  expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe("#3fbf6f"); // now cached
});

test("a seeded accent is this device's own: a later config read can't move it (green stays green)", async () => {
  const base = { csrf: "x", new_session_engines: [], terminal_backend: "ws" } as const;
  const tree = (config: AppConfig | null) => (
    <ConfigCtx.Provider value={config}>
      <AccentProvider>
        <Harness />
      </AccentProvider>
    </ConfigCtx.Provider>
  );
  const { rerender } = render(tree({ ...base, accent: "#3fbf6f" } as AppConfig));
  await waitFor(() => expect(screen.getByRole("button")).toHaveTextContent("#3fbf6f"));
  // Another device changed the shared accent; this one's config is read again (e.g. after a save).
  rerender(tree({ ...base, accent: "#c02020" } as AppConfig));
  expect(screen.getByRole("button")).toHaveTextContent("#3fbf6f");
  expect(document.documentElement.style.getPropertyValue("--accent")).toBe("#3fbf6f");
  expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe("#3fbf6f");
  // ...and a later read that says "no choice" doesn't take it back either.
  rerender(tree({ ...base, accent: null } as unknown as AppConfig));
  expect(screen.getByRole("button")).toHaveTextContent("#3fbf6f");
  expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe("#3fbf6f");
});

test("a valid local accent wins over a stale server accent on reload", async () => {
  localStorage.setItem(ACCENT_STORAGE_KEY, "#19b6c9");
  renderWithConfig({
    csrf: "x",
    new_session_engines: [],
    terminal_backend: "ws",
    accent: "#ffb000",
  });
  await waitFor(() =>
    expect(document.documentElement.style.getPropertyValue("--accent")).toBe(
      "#19b6c9",
    ),
  );
  expect(screen.getByRole("button")).toHaveTextContent("#19b6c9");
  expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe("#19b6c9"); // not overwritten
});

test("a corrupt local value does NOT block server seeding", async () => {
  localStorage.setItem(ACCENT_STORAGE_KEY, "garbage");
  renderWithConfig({
    csrf: "x",
    new_session_engines: [],
    terminal_backend: "ws",
    accent: "#3b82f6",
  });
  await waitFor(() =>
    expect(screen.getByRole("button")).toHaveTextContent("#3b82f6"),
  );
  expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBe("#3b82f6"); // bad value overwritten
});

// ---- a brand's accent (#2551 W1): "never chose" is not "chose amber" ---------------------------

const TEAL_BRAND = {
  ...STOCK_BRAND,
  name: "Acme Ops",
  attribution: { based_on: true, upstream: "BattleLab" },
  urls: { ...STOCK_BRAND.urls, manifest: "/brand/abcd1234/manifest.webmanifest", accent: "/brand/abcd1234/accent.css" },
  colors: { dark: { accent: "#2ec4b6" } },
};

function renderWithBrand(config: AppConfig | null) {
  return render(
    <ConfigCtx.Provider value={config}>
      <BrandCtx.Provider value={TEAL_BRAND}>
        <AccentProvider>
          <Harness />
        </AccentProvider>
      </BrandCtx.Provider>
    </ConfigCtx.Provider>,
  );
}

test("no choice of the operator's own: the brand's sheet decides, nothing inline, the brand's accent reported", () => {
  renderWithBrand({ csrf: "x", new_session_engines: [], terminal_backend: "ws", accent: null });
  expect(screen.getByRole("button")).toHaveTextContent("#2ec4b6");
  expect(document.documentElement.style.getPropertyValue("--accent")).toBe("");
  expect(localStorage.getItem(ACCENT_STORAGE_KEY)).toBeNull(); // a null server value seeds nothing
});

test("an operator who chose amber keeps amber over the brand's accent", () => {
  localStorage.setItem(ACCENT_STORAGE_KEY, "#ffb000");
  renderWithBrand(null);
  expect(screen.getByRole("button")).toHaveTextContent("#ffb000");
  expect(document.documentElement.style.getPropertyValue("--accent")).toBe("#ffb000");
});

test("on the stock brand an explicit amber stays the stylesheet's (pixel-identical to before)", () => {
  localStorage.setItem(ACCENT_STORAGE_KEY, "#ffb000");
  renderWithConfig(null);
  expect(screen.getByRole("button")).toHaveTextContent("#ffb000");
  expect(document.documentElement.style.getPropertyValue("--accent")).toBe("");
});
