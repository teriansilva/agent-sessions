/** Setup's language picker (#2614 L0): it shows the language in force, so a German browser on a
 *  fresh install (`auto`) opens on Deutsch; elsewhere it reads Automatic. A pick saves
 *  `ui_language`; a refused one goes back and says so. Rendered under the real LanguageProvider. */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { ConfigCtx, ConfigReloadCtx } from "../../app/config";
import { api } from "../../lib/api";
import { LanguageProvider } from "../../lib/i18n/LanguageProvider";
import { activateLanguage, resetI18nForTests } from "../../lib/i18n/runtime";
import type { AppConfig } from "../../types/api";
import { LanguageSelect } from "./LanguageSelect";

// The first switch loads a whole catalog, which takes seconds on a busy runner.
const LOADS = { timeout: 15_000 };
vi.setConfig({ testTimeout: 30_000 });

vi.mock("../../lib/api", () => ({
  api: {
    setUiLanguage: vi.fn(),
    reportUiLanguage: vi.fn().mockResolvedValue({}),
  },
}));

// Pay German's first import here, not inside a test's wait (as `LanguageSetting.test.tsx` does).
beforeAll(async () => {
  await activateLanguage("de");
  resetI18nForTests();
}, 60_000);

let browser = ["en-US", "en"];
beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  browser = ["en-US", "en"];
  vi.spyOn(navigator, "languages", "get").mockImplementation(() => browser);
});
afterEach(() => {
  vi.restoreAllMocks();
  resetI18nForTests();
});

/** `readBack: false` makes every config refresh fail, as a lost GET after an accepted save does. */
function mount(uiLanguage: string, opts: { readBack?: boolean; deferred?: boolean } = {}) {
  let readBack = opts.readBack ?? true;
  /** With `deferred`, each refresh waits until the test settles it (`settleReload`). */
  const out: Array<() => void> = [];
  let config = { ui_language: uiLanguage, ui_language_effective: null } as unknown as AppConfig;
  const reload = vi.fn(async () => {
    if (opts.deferred) await new Promise<void>((go) => out.push(go));
    if (!readBack) return false;
    config = { ...config, ui_language: vi.mocked(api.setUiLanguage).mock.calls.at(-1)?.[0] ?? uiLanguage } as AppConfig;
    view.rerender(tree());
    return true;
  });
  const tree = () => (
    <ConfigReloadCtx.Provider value={reload}>
      <ConfigCtx.Provider value={config}>
        <LanguageProvider>
          <LanguageSelect />
        </LanguageProvider>
      </ConfigCtx.Provider>
    </ConfigReloadCtx.Provider>
  );
  const view = render(tree());
  const select = screen.getByTestId("setup-language") as HTMLSelectElement;
  /** Another read landing on its own (any refresh elsewhere in the app). */
  const push = (ui_language: string) => {
    config = { ...config, ui_language } as AppConfig;
    view.rerender(tree());
  };
  return Object.assign(select, { reload, push, restoreReadBack: () => (readBack = true), settleReload: () => out.shift()?.() });
}

const label = (select: HTMLSelectElement) => select.selectedOptions[0]?.textContent;

test("a German browser on a fresh install preselects Deutsch, and the setup reads German", async () => {
  browser = ["de-DE", "de", "en"];
  const select = mount("auto");
  expect(select.value).toBe("de");
  expect(label(select)).toBe("Deutsch (beta)");
  expect(await screen.findByRole("combobox", { name: "Sprache" }, LOADS)).toBe(select);
  expect(api.setUiLanguage).not.toHaveBeenCalled(); // preselected, not saved
});

test("a browser whose language doesn't ship reads Automatic", () => {
  browser = ["fr-FR", "fr"];
  const select = mount("auto");
  expect(select.value).toBe("auto");
  expect(label(select)).toBe("Automatic (English)");
});

test("an explicit choice shows itself, whatever the browser says", () => {
  browser = ["de-DE", "de"];
  const select = mount("en");
  expect(select.value).toBe("en");
});

test("every choice is offered in its own name", () => {
  const select = mount("en");
  expect([...select.options].map((o) => [o.value, o.textContent])).toEqual([
    ["auto", "Automatic (English)"],
    ["en", "English"],
    ["de", "Deutsch (beta)"],
  ]);
});

test("a pick saves ui_language", async () => {
  vi.mocked(api.setUiLanguage).mockResolvedValue({ ui_language: "de" });
  const select = mount("en");
  await userEvent.selectOptions(select, "de");
  expect(api.setUiLanguage).toHaveBeenCalledWith("de");
  expect(select.value).toBe("de");
});

test("a refused pick goes back to what is stored and says so", async () => {
  vi.mocked(api.setUiLanguage).mockRejectedValue(new Error("prefs are busy"));
  const select = mount("en");
  await userEvent.selectOptions(select, "de");
  expect(await screen.findByRole("alert", {}, LOADS)).toHaveTextContent("(prefs are busy)");
  expect(select.value).toBe("en");
});

test("an accepted pick whose read-back failed stays shown, the page follows it, and it says so", async () => {
  vi.mocked(api.setUiLanguage).mockResolvedValue({ ui_language: "de" });
  const select = mount("en", { readBack: false });
  await act(async () => {
    await userEvent.selectOptions(select, "de");
  });
  expect(api.setUiLanguage).toHaveBeenCalledWith("de");
  // the server holds German: the picker, the page and <html lang> all say so, and nothing is an error
  expect(select.value).toBe("de");
  expect(await screen.findByRole("combobox", { name: "Sprache" }, LOADS)).toBe(select);
  expect(document.documentElement.lang).toBe("de");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByTestId("language-unconfirmed")).toBeInTheDocument();
  // a later read that lands confirms it and the note goes
  select.restoreReadBack();
  await act(async () => {
    await userEvent.click(screen.getByRole("button", { name: /Erneut prüfen/ }));
  });
  expect(screen.queryByTestId("language-unconfirmed")).toBeNull();
  expect(select.value).toBe("de");
});

test("Automatic names what the browser resolves to, not the language an explicit choice set", () => {
  browser = ["de-DE", "de"];
  const select = mount("en");
  expect(select.value).toBe("en");
  expect(select.options[0].textContent).toBe("Automatic (Deutsch)");
});

test("a refresh that landed while the save was in flight does not undo the accepted pick (Hermes 9893)", async () => {
  const select = mount("en", { readBack: false });
  vi.mocked(api.setUiLanguage).mockImplementationOnce(async () => {
    select.push("en"); // a pre-commit snapshot: still English
    return { ui_language: "de" };
  });
  await act(async () => {
    await userEvent.selectOptions(select, "de");
  });
  expect(select.value).toBe("de");
  // The page's language follows once the catalog is in, which a busy runner takes its time over.
  await waitFor(() => expect(document.documentElement.lang).toBe("de"), LOADS);
  expect(select.value).toBe("de");
  expect(screen.getByTestId("language-unconfirmed")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a pick while a save is still settling is ignored, so an older save never settles over it (Hermes 9904)", async () => {
  vi.mocked(api.setUiLanguage).mockResolvedValue({ ui_language: "de" });
  const select = mount("en", { readBack: false, deferred: true });
  await act(async () => {
    await userEvent.selectOptions(select, "de"); // accepted; its read-back is out
  });
  expect(select).toHaveAttribute("aria-busy", "true");
  await act(async () => {
    await userEvent.selectOptions(select, "en");
  });
  expect(api.setUiLanguage).toHaveBeenCalledTimes(1);
  expect(select.value).toBe("de");
  await act(async () => {
    select.settleReload(); // German's read-back fails
  });
  expect(select.value).toBe("de");
  expect(screen.getByTestId("language-unconfirmed")).toBeInTheDocument();
  expect(select).toHaveAttribute("aria-busy", "false");
});
