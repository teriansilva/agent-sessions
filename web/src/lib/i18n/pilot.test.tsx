/** The pilot extraction (#2614 L0): the shell, the nav and setup render from the catalogs. In
 *  English they read exactly as before (their own tests pass unchanged); with German active they
 *  read German, the product's name stays the brand's, and markup in a message stays elements. */
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";
import { BrandCtx, STOCK_BRAND } from "../../app/brand";
import { ConfigCtx } from "../../app/config";
import { OperatorMenu } from "../../components/shell/OperatorMenu";
import { SectionNav } from "../../components/shell/SectionNav";
import { SECTIONS } from "../../components/shell/sections";
import { Onboarding } from "../../routes/Onboarding";
import { STEP_LABEL } from "../../routes/onboardingSteps";
import type { AppConfig } from "../../types/api";
import { activateLanguage, resetI18nForTests } from "./runtime";

vi.mock("../api", () => ({
  api: {
    plugins: vi.fn(() => new Promise(() => {})),
    completeOnboarding: vi.fn(),
    notifications: vi.fn(() => new Promise(() => {})),
  },
}));

afterEach(() => resetI18nForTests());

const nav = () =>
  render(
    <MemoryRouter>
      <SectionNav active="ask" sessionsPath="/" onNavigate={() => {}} />
    </MemoryRouter>,
  );

function wizard(brand = STOCK_BRAND) {
  const config = { csrf: "t", auth_mode: "single-user", onboarded: false } as unknown as AppConfig;
  render(
    <MemoryRouter>
      <BrandCtx.Provider value={brand}>
        <ConfigCtx.Provider value={config}>
          <Onboarding mode="wizard" onClose={() => {}} />
        </ConfigCtx.Provider>
      </BrandCtx.Provider>
    </MemoryRouter>,
  );
}

test("English is unchanged: the nav, the step labels and setup's first step", () => {
  nav();
  expect(SECTIONS.map((s) => s.label)).toEqual(["Dashboard", "HQ", "Sessions", "Workflows", "Library"]);
  expect(screen.getByRole("navigation", { name: "Main sections" })).toBeInTheDocument();
  expect(STEP_LABEL.workflow).toBe("First workflow");
});

test("with German active the nav and the operator menu read German", async () => {
  await activateLanguage("de");
  nav();
  const bar = screen.getByRole("navigation", { name: "Hauptbereiche" });
  expect(within(bar).getByRole("link", { name: "Sitzungen" })).toBeInTheDocument();
  expect(within(bar).getByRole("link", { name: "Bibliothek" })).toBeInTheDocument();
  expect(SECTIONS.find((s) => s.id === "library")?.children?.map((c) => c.label)).toContain("Prompt-Vorlagen");
});

test("the operator menu's tile reads German", async () => {
  await activateLanguage("de");
  render(
    <MemoryRouter>
      <OperatorMenu username={null} authMode="none" onNavigate={() => {}} />
    </MemoryRouter>,
  );
  expect(screen.getByRole("button", { name: "Operator – ohne Anmeldung" })).toBeInTheDocument();
});

test("with German active setup reads German, with the brand's name and the docs link kept", async () => {
  await activateLanguage("de");
  wizard({ ...STOCK_BRAND, name: "Acme Ops" });
  expect(screen.getByRole("dialog", { name: "Acme Ops einrichten" })).toBeInTheDocument();
  expect(screen.getByRole("heading", { name: "Deck absichern" })).toBeInTheDocument();
  expect(screen.getByText(/^Vier kurze Schritte, dann läuft dein erster Workflow\./)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Einrichtung überspringen" })).toBeInTheDocument();
  const rail = screen.getByRole("navigation", { name: "Einrichtungsschritte" });
  expect(rail).toHaveTextContent("Absichern");
  expect(rail).toHaveTextContent("Erster Workflow");
  // `<0>{host}</0>` stays a link, in the German sentence
  const docs = screen.getByText(/Jede Funktion ist dokumentiert unter/);
  expect(within(docs).getByRole("link")).toHaveAttribute("target", "_blank");
});
