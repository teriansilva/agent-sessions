import { afterEach, expect, test, vi } from "vitest";
import { bootLanguage } from "./boot";
import { LANGUAGE_STORAGE_KEY } from "./languages";

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

test("English boots synchronously (no wait before the first render) and labels the page", () => {
  document.documentElement.lang = "";
  expect(bootLanguage()).toBeNull();
  expect(document.documentElement.lang).toBe("en");
});

test("a cached auto that resolves to English boots synchronously too", () => {
  localStorage.setItem(LANGUAGE_STORAGE_KEY, "auto");
  vi.spyOn(navigator, "languages", "get").mockReturnValue(["fr-FR"]);
  expect(bootLanguage()).toBeNull();
  expect(document.documentElement.lang).toBe("en");
});
