import type { Messages } from "@lingui/core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { compileCatalog } from "./catalogPlugin";
import { registerEnglish } from "./englishRegistry";
import {
  activateLanguage,
  activatePseudoLocale,
  ENGLISH,
  i18n,
  keepActiveLanguage,
  loadLanguage,
  loadLanguagesWhole,
  namespaced,
  resetI18nForTests,
  retryIncompleteLanguage,
  SEEN_STORAGE_KEY,
  sectionOf,
  setNeutralWording,
  t,
} from "./runtime";

const compiled = (m: Record<string, string>) => compileCatalog(m) as Messages;

afterEach(() => resetI18nForTests());

/** A fake set of lazy catalog files, every one of which can be made to fail. */
function files(spec: Record<string, Record<string, string> | Error>) {
  const calls: string[] = [];
  const out: Record<string, () => Promise<Messages>> = {};
  for (const [path, v] of Object.entries(spec)) {
    out[path] = () => {
      calls.push(path);
      return v instanceof Error ? Promise.reject(v) : Promise.resolve(compiled(v));
    };
  }
  return { out, calls };
}

describe("the runtime", () => {
  test("English is active at import, synchronously", () => {
    expect(i18n.locale).toBe("en");
    expect(i18n.messages).toBe(ENGLISH);
  });

  test("namespaces prefix their keys with the file's name", () => {
    expect(namespaced({ "../../locales/de/shell.json": { a: "x" }, "./de/hq.json": { b: "y" } })).toEqual({
      "shell.a": "x",
      "hq.b": "y",
    });
  });

  test("a language is laid over English and labels the page", async () => {
    const { out } = files({
      "../../locales/de/shell.json": { hello: "Hallo {name}" },
      "../../locales/fr/shell.json": { hello: "Bonjour {name}" },
    });
    await activateLanguage("de", out);
    expect(i18n.locale).toBe("de");
    expect(t("shell.hello", { name: "Ada" })).toBe("Hallo Ada");
    expect(document.documentElement.lang).toBe("de");
  });

  test("a namespace that fails to load is English, and is tried again on the next navigation", async () => {
    vi.stubGlobal("console", { ...console, warn: () => {} });
    const ok = { "../../locales/de/a.json": { x: "Eins" } };
    const first = files({ ...ok, "../../locales/de/b.json": new Error("offline") });
    const loaded = await loadLanguage("de", first.out);
    expect(loaded.complete).toBe(false);
    expect(loaded.messages).toEqual({ "a.x": expect.anything() });

    await activateLanguage("de", first.out);
    expect(i18n.locale).toBe("de");
    // nothing from the missing namespace is blank or a key: English (or the id when English
    // lacks it too, which CI refuses before it ships)
    expect(t("a.x")).toBe("Eins");

    // the retry reaches for the real (lazy) files, of which this test has none: it only has to
    // try, and not throw
    expect(() => retryIncompleteLanguage()).not.toThrow();
    vi.unstubAllGlobals();
  });

  test("a newer choice wins over a slower older one", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: Record<string, () => Promise<Messages>> = {
      "../../locales/de/a.json": async () => {
        await gate;
        return compiled({ x: "Deutsch" });
      },
    };
    const pending = activateLanguage("de", slow);
    await activateLanguage("en");
    release();
    await pending;
    expect(i18n.locale).toBe("en");
    expect(document.documentElement.lang).toBe("en");
  });

  test("a loaded language is not fetched again", async () => {
    const { out, calls } = files({ "../../locales/de/a.json": { x: "Eins" } });
    await activateLanguage("de", out);
    await activateLanguage("en");
    await activateLanguage("de", out);
    expect(calls).toEqual(["../../locales/de/a.json"]);
    expect(i18n.locale).toBe("de");
  });

  test("the neutral wording prefers the sibling key and re-renders", async () => {
    const { out } = files({
      "../../locales/de/a.json": { squad: "Trupp", squad_neutral: "Team", only: "Nur" },
    });
    await activateLanguage("de", out);
    const changes = vi.fn();
    const off = i18n.on("change", changes);
    setNeutralWording(true);
    expect(changes).toHaveBeenCalledTimes(1);
    expect(t("a.squad")).toBe("Team");
    expect(t("a.only")).toBe("Nur");
    setNeutralWording(true);
    expect(changes).toHaveBeenCalledTimes(1);
    setNeutralWording(false);
    expect(t("a.squad")).toBe("Trupp");
    off();
  });
});

describe("keeping the active language (a worker's first control)", () => {
  test("asks for the active language's catalogs again, only that language's, and changes nothing", async () => {
    const { out, calls } = files({
      "../../locales/de/a.json": { x: "Eins" },
      "../../locales/de/b.json": new Error("offline"),
      "../../locales/fr/a.json": { x: "Un" },
    });
    vi.stubGlobal("console", { ...console, warn: () => {} });
    await activateLanguage("de", out);
    calls.length = 0;
    await expect(keepActiveLanguage(out)).resolves.toBeUndefined();
    expect(calls.sort()).toEqual(["../../locales/de/a.json", "../../locales/de/b.json"]);
    expect(t("a.x")).toBe("Eins");
  });

  test("English has nothing to keep", async () => {
    const { out, calls } = files({ "../../locales/de/a.json": { x: "Eins" } });
    await keepActiveLanguage(out);
    expect(calls).toEqual([]);
  });
});

describe("compileCatalog", () => {
  test("names the file and key of a message that does not compile", () => {
    expect(() => compileCatalog({ ok: "x", bad: "{n, plural, one {x}" }, "de/a.json")).toThrow(
      /de\/a\.json: "bad" does not compile/,
    );
  });

  test("refuses what is not a flat object of strings", () => {
    expect(() => compileCatalog([], "f")).toThrow(/JSON object/);
    expect(() => compileCatalog({ a: { b: "c" } }, "f")).toThrow(/"a" is not a string/);
  });
});

describe("the pseudo-locale", () => {
  test("takes over and holds against later language choices", async () => {
    const { activatePseudoLocale } = await import("./runtime");
    await activatePseudoLocale();
    expect(i18n.locale).toBe("en-XA");
    expect(document.documentElement.lang).toBe("en-XA");
    await activateLanguage("en");
    expect(i18n.locale).toBe("en-XA");
  });
});

describe("namespaces per screen (#2814)", () => {
  beforeEach(() => loadLanguagesWhole(false));
  afterEach(() => {
    loadLanguagesWhole(true);
    history.replaceState(null, "", "/");
  });

  const german = () =>
    files({
      "../../locales/de/app.json": { title: "Titel" },
      "../../locales/de/shell.json": { nav: "Navigation" },
      "../../locales/de/files.json": { open: "Öffnen" },
      "../../locales/de/settings.json": { save: "Speichern" },
      "../../locales/de/broken.json": new Error("offline"),
      "../../locales/fr/files.json": { open: "Ouvrir" },
    });
  const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

  test("a switch loads the core and what this page used; another namespace loads on first use", async () => {
    const { out, calls } = german();
    t("files.open"); // this page showed the files panel in English
    await activateLanguage("de", out);
    expect(calls.sort()).toEqual(["../../locales/de/app.json", "../../locales/de/files.json", "../../locales/de/shell.json"]);
    expect(t("files.open")).toBe("Öffnen");

    const changes = vi.fn();
    const off = i18n.on("change", changes);
    expect(t("settings.save")).toBe("settings.save"); // English has no such key here: the id
    await tick();
    expect(calls).toContain("../../locales/de/settings.json");
    expect(t("settings.save")).toBe("Speichern");
    expect(changes).toHaveBeenCalledTimes(1);
    t("settings.save");
    expect(calls.filter((c) => c.endsWith("settings.json"))).toHaveLength(1);
    off();
  });

  test("namespaces that arrive together re-render once", async () => {
    const { out } = german();
    await activateLanguage("de", out);
    const changes = vi.fn();
    const off = i18n.on("change", changes);
    t("files.open");
    t("settings.save");
    await tick();
    expect(changes).toHaveBeenCalledTimes(1);
    expect([t("files.open"), t("settings.save")]).toEqual(["Öffnen", "Speichern"]);
    off();
  });

  test("a namespace that fails on first use stays English until the next navigation tries it again", async () => {
    let fail = true;
    const out: Record<string, () => Promise<Messages>> = {
      "../../locales/de/app.json": async () => compiled({ title: "Titel" }),
      "../../locales/de/files.json": async () => {
        if (fail) throw new Error("offline");
        return compiled({ open: "Öffnen" });
      },
    };
    await activateLanguage("de", out);
    t("files.open");
    await tick();
    expect(t("files.open")).toBe("files.open");
    fail = false;
    t("files.open"); // a render alone does not ask again
    await tick();
    expect(t("files.open")).toBe("files.open");
    retryIncompleteLanguage();
    await tick();
    expect(t("files.open")).toBe("Öffnen");
  });

  test("a boot loads what this device used before in the same section, and remembers new ones", async () => {
    history.replaceState(null, "", "/settings/appearance");
    localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify({ settings: ["settings"], s: ["files"] }));
    const { out, calls } = german();
    await activateLanguage("de", out);
    expect(calls.sort()).toEqual(["../../locales/de/app.json", "../../locales/de/settings.json", "../../locales/de/shell.json"]);

    t("files.open");
    await tick(1100);
    expect(JSON.parse(localStorage.getItem(SEEN_STORAGE_KEY)!)).toEqual({ settings: ["settings", "files"], s: ["files"] });
  });

  test("what is remembered is checked: anything but namespace names is dropped", async () => {
    localStorage.setItem(SEEN_STORAGE_KEY, JSON.stringify({ "": ["files", "../x", 3, "settings"], other: "files" }));
    const { out, calls } = german();
    await activateLanguage("de", out);
    expect(calls.sort()).toEqual([
      "../../locales/de/app.json",
      "../../locales/de/files.json",
      "../../locales/de/settings.json",
      "../../locales/de/shell.json",
    ]);
    localStorage.setItem(SEEN_STORAGE_KEY, "not json");
    expect(sectionOf("/s/claude/1")).toBe("s");
    expect(sectionOf("/")).toBe("");
  });

  test("the worker's first control asks again only for what this page loaded or tried", async () => {
    vi.stubGlobal("console", { ...console, warn: () => {} });
    const { out, calls } = german();
    await activateLanguage("de", out);
    t("broken.x");
    await tick();
    calls.length = 0;
    await keepActiveLanguage(out);
    expect(calls.sort()).toEqual(["../../locales/de/app.json", "../../locales/de/broken.json", "../../locales/de/shell.json"]);
    vi.unstubAllGlobals();
  });

  test("English and the pseudo-locale load nothing on first use", async () => {
    const { out, calls } = german();
    t("files.open");
    await activateLanguage("de", out);
    await activateLanguage("en", out);
    calls.length = 0;
    t("settings.save");
    await tick();
    expect(calls).toEqual([]);
  });
});

test("a component test loads languages whole and remembers nothing, so a namespace's first use arms no timer", () => {
  // `afterEach` reset the remembering, so without this rule the first use would arm its 1 s save,
  // which a fake-timer test counts as its own (`PulseSettings.test.tsx`'s timer count).
  vi.useFakeTimers();
  try {
    t("files.open");
    expect(vi.getTimerCount()).toBe(0);
    expect(localStorage.getItem(SEEN_STORAGE_KEY)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

describe("English that arrives with a screen's chunk (#2614 L1)", () => {
  beforeEach(() => loadLanguagesWhole(false));
  afterEach(() => loadLanguagesWhole(true));
  const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

  test("English is the one object Lingui holds, and a late namespace joins it in place", () => {
    registerEnglish("lateEn", compiled({ hello: "Hello" }));
    expect(i18n.messages).toBe(ENGLISH);
    expect(t("lateEn.hello")).toBe("Hello");
  });

  test("under another language it fills only what that language lacks, and a screen that asked re-renders", async () => {
    await activateLanguage("de", files({ "../../locales/de/lateDe.json": { own: "Eigen" } }).out);
    expect(t("lateDe.own")).toBe("lateDe.own"); // asked before anything arrived
    expect(t("lateDe.other")).toBe("lateDe.other");
    await tick();
    expect(t("lateDe.own")).toBe("Eigen");
    const changes = vi.fn();
    const off = i18n.on("change", changes);
    registerEnglish("lateDe", compiled({ own: "Own", other: "Other" }));
    await tick();
    expect([t("lateDe.own"), t("lateDe.other")]).toEqual(["Eigen", "Other"]);
    expect(changes).toHaveBeenCalledTimes(1);
    off();
  });

  test("under the pseudo-locale it arrives transformed", async () => {
    await activatePseudoLocale();
    registerEnglish("latePseudo", compiled({ word: "Settings" }));
    const shown = t("latePseudo.word");
    expect(shown).not.toBe("latePseudo.word");
    expect(shown).not.toBe("Settings");
  });

  test("a namespace registers once", () => {
    registerEnglish("lateOnce", compiled({ a: "First" }));
    registerEnglish("lateOnce", compiled({ a: "Second" }));
    expect(t("lateOnce.a")).toBe("First");
  });
});
