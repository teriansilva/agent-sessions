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

test("a refused pick leaves the device cache on the server's choice, so a reload never paints it", async () => {
  vi.mocked(api.setUiLanguage).mockRejectedValueOnce(new Error("422"));
  mount(cfg({ ui_language: "en", ui_language_effective: null }));
  fireEvent.click(screen.getByRole("button"));
  expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("auto");
  await act(async () => {
    await saved?.catch(() => {});
  });
  expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("en");
});

let rechecked: Promise<boolean> | null = null;
let savedEn: Promise<void> | null = null;
function Unconfirmed() {
  const { choice, unconfirmed, setChoice, recheck } = useLanguage();
  return (
    <>
      <button type="button" onClick={() => (saved = setChoice("de"))}>
        {`${choice}/${unconfirmed ? "unconfirmed" : "confirmed"}`}
      </button>
      <button type="button" onClick={() => (savedEn = setChoice("en"))}>
        pick English
      </button>
      <button type="button" onClick={() => (savedEn = setChoice("auto"))}>
        pick Automatic
      </button>
      <button type="button" onClick={() => (rechecked = recheck())}>
        recheck
      </button>
    </>
  );
}

function mountWithReload(first: AppConfig, reload: (show: (c: AppConfig) => void) => Promise<boolean>) {
  vi.mocked(api.setUiLanguage).mockResolvedValue({ ui_language: "de" });
  let config = first;
  const show = (c: AppConfig) => {
    config = c;
    view.rerender(tree());
  };
  const tree = () => (
    <ConfigReloadCtx.Provider value={() => reload(show)}>
      <ConfigCtx.Provider value={config}>
        <LanguageProvider>
          <Unconfirmed />
        </LanguageProvider>
      </ConfigCtx.Provider>
    </ConfigReloadCtx.Provider>
  );
  const view = render(tree());
  return show;
}

test("an accepted save whose read-back failed holds the pick as unconfirmed until a newer config lands", async () => {
  const show = mountWithReload(cfg({ ui_language: "en" }), async () => false);
  await act(async () => {
    fireEvent.click(screen.getByText("en/confirmed"));
    await saved;
  });
  expect(screen.getByText("de/unconfirmed")).toBeInTheDocument();
  expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe("de");
  act(() => show(cfg({ ui_language: "de" })));
  expect(screen.getByText("de/confirmed")).toBeInTheDocument();
});

test("a read-back superseded by a newer read that already landed holds nothing: that read is authoritative", async () => {
  mountWithReload(cfg({ ui_language: "en" }), async (show) => {
    show(cfg({ ui_language: "de" })); // the newer read lands first ...
    return false; // ... so this one reports superseded
  });
  await act(async () => {
    fireEvent.click(screen.getByText("en/confirmed"));
    await saved;
  });
  expect(screen.getByText("de/confirmed")).toBeInTheDocument();
});

test("a refresh that landed while the save was in flight confirms nothing: the accepted pick stays held", async () => {
  // Hermes 9893: config B (still English: the write has not committed) lands mid-POST, the POST then
  // accepts German, and the save's own refresh fails. B predates the write and must not end the hold.
  let show: (c: AppConfig) => void = () => {};
  vi.mocked(api.setUiLanguage).mockImplementationOnce(async () => {
    show(cfg({ ui_language: "en" }));
    return { ui_language: "de" };
  });
  show = mountWithReload(cfg({ ui_language: "en" }), async () => false);
  await act(async () => {
    fireEvent.click(screen.getByText("en/confirmed"));
    await saved;
  });
  expect(screen.getByText("de/unconfirmed")).toBeInTheDocument();
});

test("Check again that lands is the server's answer, whatever it says", async () => {
  let landed = false;
  const show = mountWithReload(cfg({ ui_language: "en" }), async (s) => {
    if (!landed) return false;
    s(cfg({ ui_language: "en" })); // another device chose English after this save
    return true;
  });
  await act(async () => {
    fireEvent.click(screen.getByText("en/confirmed"));
    await saved;
  });
  expect(screen.getByText("de/unconfirmed")).toBeInTheDocument();
  // a config naming another language that this provider did not ask for confirms nothing
  act(() => show(cfg({ ui_language: "en" })));
  expect(screen.getByText("de/unconfirmed")).toBeInTheDocument();
  landed = true;
  await act(async () => {
    fireEvent.click(screen.getByText("recheck"));
    await rechecked;
  });
  expect(screen.getByText("en/confirmed")).toBeInTheDocument();
});

test("a confirmed pick is settled: a later config naming another language is followed", async () => {
  const show = mountWithReload(cfg({ ui_language: "en" }), async () => false);
  await act(async () => {
    fireEvent.click(screen.getByText("en/confirmed"));
    await saved;
  });
  act(() => show(cfg({ ui_language: "de" })));
  expect(screen.getByText("de/confirmed")).toBeInTheDocument();
  act(() => show(cfg({ ui_language: "en" })));
  expect(screen.getByText("en/confirmed")).toBeInTheDocument();
});

/** A reload whose answers the test hands out one at a time, in the order they were asked. */
function deferredReloads() {
  const waiting: Array<(fresh: boolean) => void> = [];
  const reload = () => new Promise<boolean>((resolve) => waiting.push(resolve));
  return { reload, settle: (fresh: boolean) => waiting.shift()?.(fresh), count: () => waiting.length };
}

test("a pick while a save is still settling is ignored: an older save never settles over a newer one", async () => {
  // Hermes 9904: German accepted, its read-back still out, then English. Saves are serialized, so
  // English is not sent until German has settled, and German's late read-back owns its own outcome.
  const r = deferredReloads();
  mountWithReload(cfg({ ui_language: "en" }), () => r.reload());
  await act(async () => {
    fireEvent.click(screen.getByText("en/confirmed"));
  });
  expect(r.count()).toBe(1); // German's POST was accepted; its read-back is out
  await act(async () => {
    fireEvent.click(screen.getByText("pick English"));
    await savedEn;
  });
  expect(api.setUiLanguage).toHaveBeenCalledTimes(1); // English was not sent
  await act(async () => {
    r.settle(false); // German's read-back comes back superseded
    await saved;
  });
  expect(screen.getByText("de/unconfirmed")).toBeInTheDocument();
  // settled: English is a real pick now
  vi.mocked(api.setUiLanguage).mockResolvedValue({ ui_language: "en" });
  await act(async () => {
    fireEvent.click(screen.getByText("pick English"));
  });
  expect(api.setUiLanguage).toHaveBeenLastCalledWith("en");
});

test("a Check again that started before a save cannot clear that save's hold", async () => {
  const r = deferredReloads();
  mountWithReload(cfg({ ui_language: "en" }), () => r.reload());
  await act(async () => {
    fireEvent.click(screen.getByText("en/confirmed"));
  });
  await act(async () => {
    r.settle(false); // German accepted, unconfirmed
    await saved;
  });
  expect(screen.getByText("de/unconfirmed")).toBeInTheDocument();
  await act(async () => {
    fireEvent.click(screen.getByText("recheck")); // its read is out ...
  });
  vi.mocked(api.setUiLanguage).mockResolvedValue({ ui_language: "auto" });
  await act(async () => {
    fireEvent.click(screen.getByText("pick Automatic")); // ... when another save starts
  });
  await act(async () => {
    r.settle(true); // the re-read lands (it predates that write)
    await rechecked;
  });
  await act(async () => {
    r.settle(false); // that save's own read-back fails
    await savedEn;
  });
  expect(screen.getByText("auto/unconfirmed")).toBeInTheDocument();
});
