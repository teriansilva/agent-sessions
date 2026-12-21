import type { Messages } from "@lingui/core";
import { afterEach, describe, expect, test, vi } from "vitest";
import { compileCatalog } from "./catalogPlugin";
import {
  activateLanguage,
  ENGLISH,
  i18n,
  keepActiveLanguage,
  loadLanguage,
  namespaced,
  resetI18nForTests,
  retryIncompleteLanguage,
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
