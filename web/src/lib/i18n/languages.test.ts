import { afterEach, describe, expect, test, vi } from "vitest";
import * as langs from "./languages";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("the shipped languages", () => {
  test("English ships, first, in its own name", () => {
    expect(langs.LANGUAGES[0]).toEqual({ code: "en", name: "English", beta: false });
    expect(langs.isShipped("en")).toBe(true);
    expect(langs.isShipped("xx")).toBe(false);
    expect(langs.isLanguageChoice("auto")).toBe(true);
    expect(langs.isLanguageChoice("xx")).toBe(false);
    expect(langs.isLanguageChoice(null)).toBe(false);
  });

  test("auto follows the browser among what ships, else English", () => {
    expect(langs.resolveLanguage("auto", ["de-AT", "en-GB"])).toBe("en");
    expect(langs.resolveLanguage("auto", ["fr"])).toBe("en");
    expect(langs.resolveLanguage("auto", [])).toBe("en");
    expect(langs.resolveLanguage("en", ["de"])).toBe("en");
    expect(langs.resolveLanguage("klingon")).toBe("en");
  });

  test("the device cache keeps only a valid choice", () => {
    expect(langs.readStoredLanguage()).toBeNull();
    langs.storeLanguage("auto");
    expect(langs.readStoredLanguage()).toBe("auto");
    localStorage.setItem(langs.LANGUAGE_STORAGE_KEY, "klingon");
    expect(langs.readStoredLanguage()).toBeNull();
  });
});

describe("bestMatch", () => {
  test("exact, then the primary subtag, then a regional variant (as the server does)", () => {
    const rows = [
      { code: "en", name: "English", beta: false },
      { code: "de", name: "Deutsch", beta: true },
      { code: "pt-BR", name: "Português (Brasil)", beta: true },
    ];
    vi.spyOn(langs.LANGUAGES, "find").mockImplementation((fn) => rows.find(fn as never));
    expect(langs.bestMatch(["de-AT", "en"])).toBe("de");
    expect(langs.bestMatch(["pt"])).toBe("pt-BR");
    expect(langs.bestMatch(["PT-br"])).toBe("pt-BR");
    expect(langs.bestMatch(["fr", "ja"])).toBeNull();
  });
});
