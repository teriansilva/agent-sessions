/** A failed workflows read is kept as a message and put into words at render (#2614, Hermes 10405
 *  on #2839): the read fallback follows a language switch while the error stays shown, and the
 *  server's own words stay as they came. */
import { I18nProvider } from "@lingui/react";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, expect, test } from "vitest";
import { ApiError } from "../../lib/api";
import { keep } from "../../lib/i18n/said";
import { activateLanguage, i18n, resetI18nForTests } from "../../lib/i18n/runtime";
import { useRead } from "./useWorkflows";

const wrap = ({ children }: { children: ReactNode }) => <I18nProvider i18n={i18n}>{children}</I18nProvider>;

afterEach(() => resetI18nForTests());

test("a failed read says the fallback, and says it again in the language switched to", async () => {
  const { result } = renderHook(
    () => useRead("definitions", () => Promise.reject(new ApiError(500, "")), keep("newProject.workflows.readFailed")),
    { wrapper: wrap },
  );
  await waitFor(() => expect(result.current.error).toBe("Couldn’t read the workflows"));
  expect(result.current.data).toBeNull();
  await act(() => activateLanguage("de"));
  expect(result.current.error).toBe("Die Workflows konnten nicht gelesen werden");
});

test("the server's own words are kept as they came across a language switch", async () => {
  const { result } = renderHook(
    () => useRead("definitions", () => Promise.reject(new ApiError(500, "disk full")), keep("newProject.workflows.readFailed")),
    { wrapper: wrap },
  );
  await waitFor(() => expect(result.current.error).toBe("disk full"));
  await act(() => activateLanguage("de"));
  expect(result.current.error).toBe("disk full");
});

test("a read that succeeds has no error", async () => {
  const { result } = renderHook(
    () => useRead("definitions", () => Promise.resolve({ definitions: [] }), keep("newProject.workflows.readFailed")),
    { wrapper: wrap },
  );
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(result.current.error).toBe("");
  expect(result.current.data).toEqual({ definitions: [] });
});
