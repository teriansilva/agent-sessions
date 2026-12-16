/** The instance's UI language in the app (#2614): the server's choice wins over the device cache,
 *  `auto` follows the browser and reports what it resolved (once), an explicit choice reports
 *  nothing, and a pick applies at once and persists. German is shipped here by mocking the list. */
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ConfigCtx, ConfigReloadCtx } from "../../app/config";
import type { AppConfig } from "../../types/api";
import { api } from "../api";
import { LANGUAGE_STORAGE_KEY } from "./languages";
import { LanguageProvider } from "./LanguageProvider";
import { useLanguage } from "./languageStore";
import { activateLanguage } from "./runtime";

vi.mock("../../locales/languages.json", () => ({
  default: [
    { code: "en", name: "English", beta: false },
    { code: "de", name: "Deutsch", beta: true },
  ],
}));
vi.mock("../api", () => ({
  api: {
    setUiLanguage: vi.fn().mockResolvedValue({ ui_language: "x" }),
    reportUiLanguage: vi.fn().mockResolvedValue({ ui_language_effective: "x" }),
  },
}));
vi.mock("./runtime", async (orig) => ({
  ...(await orig<typeof import("./runtime")>()),
  activateLanguage: vi.fn().mockResolvedValue(undefined),
}));

let browser: string[] = ["de-AT", "de", "en"];
beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  browser = ["de-AT", "de", "en"];
  vi.spyOn(navigator, "languages", "get").mockImplementation(() => browser);
});
afterEach(() => vi.restoreAllMocks());

let saved: Promise<void> | null = null;
function Probe() {
  const { choice, language, setChoice } = useLanguage();
  return (
    <button type="button" onClick={() => (saved = setChoice("auto"))}>
      {`${choice}/${language}`}
    </button>
  );
}

const cfg = (over: Partial<AppConfig>) => ({ ...over }) as AppConfig;

function mount(config: AppConfig | null) {
  const view = render(
    <ConfigCtx.Provider value={config}>
      <LanguageProvider>
        <Probe />
      </LanguageProvider>
    </ConfigCtx.Provider>,
  );
  return {
    ...view,
    update: (next: AppConfig | null) =>
      view.rerender(
        <ConfigCtx.Provider value={next}>
          <LanguageProvider>
            <Probe />
          </LanguageProvider>
        </ConfigCtx.Provider>,
      ),
  };
}

test("before the config arrives, the device cache picks the first paint", () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "auto");
  mount(null);
  expect(screen.getByText("auto/de")).toBeInTheDocument();
  expect(activateLanguage).toHaveBeenLastCalledWith("de");
  expect(api.reportUiLanguage).not.toHaveBeenCalled();
});

test("the server's choice wins over the device cache, and becomes the cache", () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "auto");
  const v = mount(null);
  v.update(cfg({ ui_language: "en", ui_language_effective: null }));
  expect(screen.getByText("en/en")).toBeInTheDocument();
  expect(activateLanguage).toHaveBeenLastCalledWith("en");
  expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("en");
  expect(api.reportUiLanguage).not.toHaveBeenCalled(); // an explicit choice reports nothing
});

test("auto reports what this browser resolved, once, and not when the server already has it", () => {
  const v = mount(cfg({ ui_language: "auto", ui_language_effective: null }));
  expect(screen.getByText("auto/de")).toBeInTheDocument();
  expect(api.reportUiLanguage).toHaveBeenCalledTimes(1);
  expect(api.reportUiLanguage).toHaveBeenCalledWith("de");
  v.update(cfg({ ui_language: "auto", ui_language_effective: null, theme: "light" }));
  expect(api.reportUiLanguage).toHaveBeenCalledTimes(1);
  v.unmount();
  vi.clearAllMocks();
  mount(cfg({ ui_language: "auto", ui_language_effective: "de" }));
  expect(api.reportUiLanguage).not.toHaveBeenCalled();
});

test("an unknown server value is ignored, never applied", () => {
  mount(cfg({ ui_language: "klingon" }));
  expect(screen.getByText("en/en")).toBeInTheDocument();
});

test("a pick applies at once, caches, persists, and stays once the config carries it", async () => {
  let release!: () => void;
  vi.mocked(api.setUiLanguage).mockReturnValueOnce(
    new Promise((r) => (release = () => r({ ui_language: "auto" }))),
  );
  let config = cfg({ ui_language: "en", ui_language_effective: null });
  const tree = () => (
    <ConfigReloadCtx.Provider
      value={async () => {
        config = cfg({ ui_language: "auto", ui_language_effective: null });
        v.rerender(tree());
        return true;
      }}
    >
      <ConfigCtx.Provider value={config}>
        <LanguageProvider>
          <Probe />
        </LanguageProvider>
      </ConfigCtx.Provider>
    </ConfigReloadCtx.Provider>
  );
  const v = render(tree());
  fireEvent.click(screen.getByRole("button"));
  // applied before the server answers
  expect(screen.getByText("auto/de")).toBeInTheDocument();
  expect(activateLanguage).toHaveBeenLastCalledWith("de");
  expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("auto");
  expect(api.setUiLanguage).toHaveBeenCalledWith("auto");
  await act(async () => {
    release();
    await saved;
  });
  expect(screen.getByText("auto/de")).toBeInTheDocument();
});

test("a refused pick falls back to the server's choice", async () => {
  vi.mocked(api.setUiLanguage).mockRejectedValueOnce(new Error("422"));
  mount(cfg({ ui_language: "en", ui_language_effective: null }));
  fireEvent.click(screen.getByRole("button"));
  expect(screen.getByText("auto/de")).toBeInTheDocument();
  await act(async () => {
    await saved?.catch(() => {});
  });
  expect(screen.getByText("en/en")).toBeInTheDocument();
});
