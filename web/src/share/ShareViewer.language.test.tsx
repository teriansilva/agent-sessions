import { I18nProvider } from "@lingui/react";
import { act, render, screen } from "@testing-library/react";
import { compileMessage } from "@lingui/message-utils/compileMessage";
import { afterEach, expect, test, vi } from "vitest";
import { resetI18nForTests } from "../lib/i18n/runtime";
import { i18n, startVisitorLanguage } from "../lib/i18n/viewer";
import { ShareViewer } from "./ShareViewer";

// A failed unlock shows this page's own words (#2614 L1, Hermes 10566): they are kept as a message
// id, so the visitor's language landing after the failure still changes the error already shown,
// with no second request and nothing for the visitor to do.

afterEach(() => {
  resetI18nForTests();
  document.documentElement.lang = "en";
  window.history.replaceState(null, "", "/");
  vi.unstubAllGlobals();
});

test("the offline error of a failed first unlock follows the language that lands after it", async () => {
  window.history.replaceState(null, "", `/p/${"A".repeat(43)}`);
  const fetch = vi.fn(() => Promise.reject(new TypeError("Failed to fetch")));
  vi.stubGlobal("fetch", fetch);
  render(
    <I18nProvider i18n={i18n}>
      <ShareViewer />
    </I18nProvider>,
  );
  expect(await screen.findByRole("heading", { name: /^Can’t reach this .+ right now\.$/ })).toBeTruthy();
  const calls = fetch.mock.calls.length;

  await act(async () => {
    await startVisitorLanguage(["publicPage"], ["de-DE"], {
      "de/publicPage.json": () => Promise.resolve({ unreachable: compileMessage("{product} ist gerade nicht erreichbar.") }),
    });
  });
  expect(screen.getByRole("heading", { name: /^.+ ist gerade nicht erreichbar\.$/ })).toBeTruthy();
  expect(fetch.mock.calls.length).toBe(calls);
});
