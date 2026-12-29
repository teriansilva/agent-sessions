/** Settings → Appearance → Language (#2614 L0): Automatic, English and Deutsch in their own names,
 *  the beta mark on German, a pick saved as `ui_language` for the instance, and a refused save
 *  that goes back to what is stored and says so. Rendered under the real LanguageProvider. */
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";
import { ConfigCtx, ConfigReloadCtx } from "../../app/config";
import { api } from "../../lib/api";
import { LanguageProvider } from "../../lib/i18n/LanguageProvider";
import { activateLanguage, resetI18nForTests } from "../../lib/i18n/runtime";
import type { AppConfig } from "../../types/api";
import { LanguageSetting } from "./LanguageSetting";

vi.mock("../../lib/api", () => ({
  api: {
    setUiLanguage: vi.fn(),
    reportUiLanguage: vi.fn().mockResolvedValue({}),
  },
}));

// German's catalogs are imported on a switch. Their first import pays the transform, which on a
// loaded CI runner outlasted a `findBy` wait; pay it once here, under the hook's own budget.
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
    config = { ...config, ui_language: vi.mocked(api.setUiLanguage).mock.calls.at(-1)?.[0] } as AppConfig;
    view.rerender(tree());
    return true;
  });
  const tree = () => (
    <ConfigReloadCtx.Provider value={reload}>
      <ConfigCtx.Provider value={config}>
        <LanguageProvider>
          <LanguageSetting />
        </LanguageProvider>
      </ConfigCtx.Provider>
    </ConfigReloadCtx.Provider>
  );
  const view = render(tree());
  /** Another read landing on its own (any refresh elsewhere in the app). */
  const push = (ui_language: string) => {
    config = { ...config, ui_language } as AppConfig;
    view.rerender(tree());
  };
  return { reload, push, restoreReadBack: () => (readBack = true), settleReload: () => out.shift()?.() };
}

const group = () => within(screen.getByRole("radiogroup", { name: /language|sprache/i }));

test("offers Automatic and every shipped language in its own name, German marked beta", () => {
  mount("en");
  const radios = group().getAllByRole("radio");
  expect(radios.map((r) => r.getAttribute("data-language"))).toEqual(["auto", "en", "de"]);
  expect(radios[0]).toHaveTextContent("Automatic");
  expect(radios[0]).toHaveTextContent("Follows this browser: English");
  expect(radios[1]).toHaveTextContent("English");
  expect(radios[2]).toHaveTextContent("Deutsch");
  expect(within(radios[2]).getByText("beta")).toBeInTheDocument();
  expect(within(radios[1]).queryByText("beta")).toBeNull();
  // each language shows its own formats: a German date and decimal comma on the German card
  expect(radios[2]).toHaveTextContent("14.12.26");
  expect(radios[2]).toHaveTextContent("1.234,5");
  expect(radios[1]).toHaveTextContent("1,234.5");
  expect(radios[1]).toHaveAttribute("aria-checked", "true");
});

test("a pick is saved as ui_language and switches the page to that language", async () => {
  vi.mocked(api.setUiLanguage).mockResolvedValue({ ui_language: "de" });
  const { reload } = mount("en");
  await userEvent.click(group().getByRole("radio", { name: /^Deutsch/ }));
  expect(api.setUiLanguage).toHaveBeenCalledWith("de");
  expect(reload).toHaveBeenCalled();
  // the page now reads German, and the German card is the checked one. This is the file's first
  // German load (every catalog is imported): 0.7 s on a quiet machine, past the 1 s default on a
  // busy CI runner twice on 2026-12-23. The wait is for the load, so it gets the room.
  expect(await screen.findByText("Sprache", undefined, { timeout: 10_000 })).toBeInTheDocument();
  expect(group().getByRole("radio", { name: /^Deutsch/ })).toHaveAttribute("aria-checked", "true");
  expect(document.documentElement.lang).toBe("de");
  expect(screen.queryByRole("alert")).toBeNull();
}, 15_000);

test("a refused save goes back to what is stored and says so: it never looks saved", async () => {
  vi.mocked(api.setUiLanguage).mockRejectedValue(new Error("prefs are busy"));
  mount("en");
  await act(async () => {
    await userEvent.click(group().getByRole("radio", { name: /^Deutsch/ }));
  });
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Couldn’t save the language (prefs are busy). Nothing was changed.",
  );
  expect(group().getByRole("radio", { name: /^English/ })).toHaveAttribute("aria-checked", "true");
  expect(group().getByRole("radio", { name: /^Deutsch/ })).toHaveAttribute("aria-checked", "false");
});

test("Automatic follows the browser: a German one reads the page, and the card, in German", async () => {
  browser = ["de-AT", "de"];
  mount("auto");
  const auto = await screen.findByRole("radio", { name: /Automatisch/ });
  expect(auto).toHaveAttribute("aria-checked", "true");
  expect(auto).toHaveTextContent("Folgt diesem Browser: Deutsch");
});

test("an accepted save whose read-back failed stays selected, the page follows it, and English still switches back", async () => {
  vi.mocked(api.setUiLanguage).mockResolvedValue({ ui_language: "de" });
  const { restoreReadBack } = mount("en", { readBack: false });
  await act(async () => {
    await userEvent.click(group().getByRole("radio", { name: /^Deutsch/ }));
  });
  // the server accepted German: the German card is checked, the page reads German, no error
  expect(group().getByRole("radio", { name: /^Deutsch/ })).toHaveAttribute("aria-checked", "true");
  expect(await screen.findByText("Sprache")).toBeInTheDocument();
  expect(document.documentElement.lang).toBe("de");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.getByTestId("language-unconfirmed")).toBeInTheDocument();
  // English is not a no-op: it saves, and a read that lands confirms it
  restoreReadBack();
  vi.mocked(api.setUiLanguage).mockResolvedValue({ ui_language: "en" });
  await act(async () => {
    await userEvent.click(group().getByRole("radio", { name: /^English/ }));
  });
  expect(api.setUiLanguage).toHaveBeenLastCalledWith("en");
  expect(group().getByRole("radio", { name: /^English/ })).toHaveAttribute("aria-checked", "true");
  expect(screen.queryByTestId("language-unconfirmed")).toBeNull();
});

test("Automatic names what the browser resolves to, not the language an explicit choice set", () => {
  browser = ["de-DE", "de"];
  mount("en");
  expect(group().getByRole("radio", { name: /^Automatic/ })).toHaveTextContent("Follows this browser: Deutsch");
});

test("a refresh that landed while the save was in flight does not undo the accepted pick (Hermes 9893)", async () => {
  const view = mount("en", { readBack: false });
  vi.mocked(api.setUiLanguage).mockImplementationOnce(async () => {
    view.push("en"); // a pre-commit snapshot: still English
    return { ui_language: "de" };
  });
  await act(async () => {
    await userEvent.click(group().getByRole("radio", { name: /^Deutsch/ }));
  });
  expect(group().getByRole("radio", { name: /^Deutsch/ })).toHaveAttribute("aria-checked", "true");
  // `<html lang>` follows once the German catalog has loaded, which is a lazy chunk: wait for the
  // German text first, as the tests above do (under CI load the chunk lands after the click's act)
  expect(await screen.findByText("Sprache")).toBeInTheDocument();
  expect(document.documentElement.lang).toBe("de");
  expect(screen.getByTestId("language-unconfirmed")).toBeInTheDocument();
  // and English is a real switch back, not a no-op
  view.restoreReadBack();
  vi.mocked(api.setUiLanguage).mockResolvedValue({ ui_language: "en" });
  await act(async () => {
    await userEvent.click(group().getByRole("radio", { name: /^English/ }));
  });
  expect(api.setUiLanguage).toHaveBeenLastCalledWith("en");
  expect(group().getByRole("radio", { name: /^English/ })).toHaveAttribute("aria-checked", "true");
  expect(screen.queryByTestId("language-unconfirmed")).toBeNull();
});

test("a pick while a save is still settling is ignored, so an older save never settles over it (Hermes 9904)", async () => {
  vi.mocked(api.setUiLanguage).mockResolvedValue({ ui_language: "de" });
  const view = mount("en", { readBack: false, deferred: true });
  await act(async () => {
    await userEvent.click(group().getByRole("radio", { name: /^Deutsch/ })); // accepted; read-back out
  });
  expect(screen.getByTestId("language-setting")).toHaveAttribute("aria-busy", "true");
  await act(async () => {
    await userEvent.click(group().getByRole("radio", { name: /^English/ }));
  });
  expect(api.setUiLanguage).toHaveBeenCalledTimes(1);
  await act(async () => {
    view.settleReload(); // German's read-back fails
  });
  expect(group().getByRole("radio", { name: /^Deutsch/ })).toHaveAttribute("aria-checked", "true");
  expect(screen.getByTestId("language-unconfirmed")).toBeInTheDocument();
  // settled: English now saves, and its read-back confirms it, with no stale note
  view.restoreReadBack();
  vi.mocked(api.setUiLanguage).mockResolvedValue({ ui_language: "en" });
  await act(async () => {
    await userEvent.click(group().getByRole("radio", { name: /^English/ }));
  });
  await act(async () => {
    view.settleReload();
  });
  expect(api.setUiLanguage).toHaveBeenLastCalledWith("en");
  expect(group().getByRole("radio", { name: /^English/ })).toHaveAttribute("aria-checked", "true");
  expect(screen.queryByTestId("language-unconfirmed")).toBeNull();
});
