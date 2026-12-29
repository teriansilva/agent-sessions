/** The map's failed first read is put into words at render (#2614 L1): the error follows a
 *  language switch while it stays shown, with no second read. */
import { I18nProvider } from "@lingui/react";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { ConfigCtx } from "../app/config";
import { OverviewSessionsProvider } from "../app/OverviewSessionsContext";
import { api } from "../lib/api";
import { activateLanguage, i18n, resetI18nForTests } from "../lib/i18n/runtime";
import type { AppConfig } from "../types/api";
import { useOverviewSessions } from "./useOverviewSessions";

vi.mock("../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/api")>();
  return { ...actual, api: { ...actual.api, sessions: vi.fn() } };
});

const cfg = { project_roots: [], folder_exclusions: [] } as unknown as AppConfig;
const wrap = ({ children }: { children: ReactNode }) => (
  <I18nProvider i18n={i18n}>
    <ConfigCtx.Provider value={cfg}>
      <OverviewSessionsProvider>{children}</OverviewSessionsProvider>
    </ConfigCtx.Provider>
  </I18nProvider>
);

afterEach(() => resetI18nForTests());

test("a cold failure's error reads in the language switched to", async () => {
  const sessions = vi.mocked(api.sessions);
  sessions.mockRejectedValue(new Error("network"));
  const { result } = renderHook(() => useOverviewSessions(), { wrapper: wrap });
  await waitFor(() => expect(result.current.error).toBe("Couldn’t load sessions."));
  const reads = sessions.mock.calls.length;
  await act(() => activateLanguage("de"));
  expect(result.current.error).toBe("Sitzungen konnten nicht geladen werden.");
  expect(sessions.mock.calls.length).toBe(reads);
});
