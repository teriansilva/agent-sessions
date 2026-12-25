/** The wording style in the UI (#2551 W4): the brand's `wording` drives `setNeutralWording()`, the
 *  display name stands in for "Commander" (and the sentence drops the address without one), the
 *  BattleLab style reads as before, and a language that didn't load reads English NEUTRAL. */
import type { Messages } from "@lingui/core";
import { I18nProvider } from "@lingui/react";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { BrandFromConfig } from "../../app/BrandFromConfig";
import { bootWording, rememberBrand, STOCK_BRAND, type BrandInfo } from "../../app/brand";
import { ConfigCtx } from "../../app/config";
import { Welcome } from "../../components/dashboard/Welcome";
import { Onboarding } from "../../routes/Onboarding";
import type { AppConfig } from "../../types/api";
import { compileCatalog } from "./catalogPlugin";
import { activateLanguage, i18n, resetI18nForTests, setNeutralWording, t } from "./runtime";

vi.mock("../api", () => ({
  api: {
    plugins: vi.fn(() => new Promise(() => {})),
    completeOnboarding: vi.fn(),
    notifications: vi.fn(() => new Promise(() => {})),
  },
}));

beforeEach(() => localStorage.clear());
afterEach(() => {
  resetI18nForTests();
  localStorage.clear();
});

const NEUTRAL: BrandInfo = { ...STOCK_BRAND, name: "Northwind", edition: "whitelabel", wording: "neutral" };
const BATTLELAB: BrandInfo = { ...NEUTRAL, wording: "battlelab" };

function config(brand: BrandInfo | null, name: string | null = null): AppConfig {
  return { csrf: "t", auth_mode: "single-user", onboarded: true, brand, operator_name: name } as unknown as AppConfig;
}

function page(cfg: AppConfig | null) {
  return (
    <MemoryRouter>
      <ConfigCtx.Provider value={cfg}>
        <I18nProvider i18n={i18n}>
          <BrandFromConfig>
            <Welcome />
          </BrandFromConfig>
        </I18nProvider>
      </ConfigCtx.Provider>
    </MemoryRouter>
  );
}
const headline = () => screen.getByTestId("dashboard-welcome").textContent;

test("the stock edition says the display name when one is set, else Commander (#2850)", () => {
  const view = render(page(config(null)));
  expect(headline()).toBe("Welcome, Commander.");
  view.rerender(page(config(STOCK_BRAND, "Sam")));
  expect(headline()).toBe("Welcome, Sam.");
});

test("before the config is read the greeting names nobody", () => {
  const view = render(page(null));
  expect(headline()?.trim()).toBe("");
  view.rerender(page(config(STOCK_BRAND, "Sam")));
  expect(headline()).toBe("Welcome, Sam.");
});

test("a saved neutral style takes effect at once; switching back to BattleLab restores the words", () => {
  const view = render(page(config(BATTLELAB)));
  expect(headline()).toBe("Welcome, Commander.");
  view.rerender(page(config(NEUTRAL, "Sam"))); // the save's config reload
  expect(headline()).toBe("Welcome, Sam.");
  expect(t("onboarding.security.title")).toBe("Secure your account");
  view.rerender(page(config(BATTLELAB)));
  expect(headline()).toBe("Welcome, Commander.");
  expect(t("onboarding.security.title")).toBe("Secure your deck");
});

test("the display name: set, changed and cleared", () => {
  const view = render(page(config(NEUTRAL, "Sam")));
  expect(headline()).toBe("Welcome, Sam.");
  view.rerender(page(config(NEUTRAL, "Alexandra Konstantinopoulou")));
  expect(headline()).toBe("Welcome, Alexandra Konstantinopoulou.");
  view.rerender(page(config(NEUTRAL, null)));
  expect(headline()).toBe("Welcome back."); // drops the address, never "user"
  view.rerender(page(config(NEUTRAL, "")));
  expect(headline()).toBe("Welcome back.");
});

test("a reload starts neutral: the device remembered the brand, and its page meta agrees", () => {
  render(page(config(NEUTRAL)));
  expect(headline()).toBe("Welcome back.");
  resetI18nForTests(); // a new page: neutral off until something sets it
  expect(bootWording()).toBe(true);
  setNeutralWording(bootWording());
  expect(t("dashboard.welcomeNoName")).toBe("Welcome back.");
  // A page served for ANOTHER brand doesn't borrow the remembered style.
  const meta = document.createElement("meta");
  meta.name = "x-brand";
  meta.content = JSON.stringify({ ...STOCK_BRAND, hash: "other" });
  document.head.append(meta);
  try {
    expect(bootWording()).toBe(false);
  } finally {
    meta.remove();
  }
});

test("a reload stays neutral while config is still on its way: the page's meta can't undo the remembered style", () => {
  rememberBrand(NEUTRAL);
  const meta = document.createElement("meta");
  meta.name = "x-brand";
  const { wording: _style, ...identity } = NEUTRAL; // the page's meta: identity only, no style
  void _style;
  meta.content = JSON.stringify(identity);
  document.head.append(meta);
  try {
    setNeutralWording(bootWording());
    // Config not read yet: the greeting is still empty, so another styled line is read.
    const view = render(page(null));
    expect(t("onboarding.security.title")).toBe("Secure your account");
    view.rerender(page(config(NEUTRAL))); // config arrives: still neutral
    expect(headline()).toBe("Welcome back.");
    view.unmount();
    // Negative control: the page was served for ANOTHER brand, so the remembered style isn't borrowed.
    resetI18nForTests();
    meta.content = JSON.stringify({ ...identity, hash: "other" });
    setNeutralWording(bootWording());
    render(page(null));
    expect(t("onboarding.security.title")).toBe("Secure your deck");
  } finally {
    meta.remove();
  }
});

test("German: the neutral variants are German, with the name and without", async () => {
  await activateLanguage("de");
  const view = render(page(config(NEUTRAL, "Sam")));
  expect(headline()).toBe("Willkommen, Sam.");
  view.rerender(page(config(NEUTRAL, null)));
  expect(headline()).toBe("Willkommen zurück.");
  view.rerender(page(config(BATTLELAB, null)));
  expect(headline()).toBe("Willkommen, Commander.");
});

test("a language namespace that is missing or offline reads English neutral, never English military copy", async () => {
  vi.stubGlobal("console", { ...console, warn: () => {} });
  const compiled = (m: Record<string, string>) => compileCatalog(m) as Messages;
  // German without its dashboard namespace (offline, or gone after an upgrade).
  await activateLanguage("de", {
    "../../locales/de/onboarding.json": async () => compiled({ "security.title": "Deck absichern", "security.title_neutral": "Konto absichern" }),
    "../../locales/de/dashboard.json": async () => {
      throw new Error("offline");
    },
  });
  render(page(config(NEUTRAL, null)));
  expect(headline()).toBe("Welcome back.");
  expect(t("onboarding.security.title")).toBe("Konto absichern");
  vi.unstubAllGlobals();
});

test("the tour and setup read the neutral words", () => {
  setNeutralWording(true);
  render(
    <MemoryRouter>
      <ConfigCtx.Provider value={config(NEUTRAL, "Sam")}>
        <I18nProvider i18n={i18n}>
          <Onboarding mode="tour" onClose={() => {}} />
        </I18nProvider>
      </ConfigCtx.Provider>
    </MemoryRouter>,
  );
  expect(screen.getByRole("heading", { name: "Welcome, Sam" })).toBeInTheDocument();
  act(() => setNeutralWording(false)); // the name in the stock wording too (#2850)
  expect(screen.getByRole("heading", { name: "Welcome, Sam" })).toBeInTheDocument();
});
