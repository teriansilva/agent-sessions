/** A message the UI keeps to show later (an outcome, a notice, an error) reads in the language
 *  active when it is SHOWN, not the one it was made in (#2614, review on #2815): a mounted
 *  sidebar's re-cluster notice and a session brief's failed review follow a language switch. Text
 *  someone else wrote (a server's reason) is shown as it came. */
import { I18nProvider } from "@lingui/react";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, expect, test, vi } from "vitest";
import { ClusterHead } from "../../components/sidebar/ClusterHead";
import { useSessionBrief } from "../../components/terminal/useSessionBrief";
import { api, ApiError } from "../api";
import { activateLanguage, i18n, resetI18nForTests, t } from "./runtime";
import { keep, said } from "./said";

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return { ...actual, api: { clusters: vi.fn(), recluster: vi.fn(), reviewNow: vi.fn() } };
});

afterEach(() => resetI18nForTests());

const wrap = ({ children }: { children: ReactNode }) => <I18nProvider i18n={i18n}>{children}</I18nProvider>;

test("said: a server's words as they came, a kept message (and one inside another) in the active language", async () => {
  expect(said(t, "endpoint returned HTTP 502")).toBe("endpoint returned HTTP 502");
  expect(said(t, null)).toBe("");
  const m = keep("sidebar.clusterHead.reclusterFailed", { error: keep("sidebar.clusterHead.endpointFailed") });
  expect(said(t, m)).toBe("HQ could not re-cluster: the AI endpoint failed.");
  await activateLanguage("de");
  expect(said(t, m)).toBe("HQ konnte nicht neu gruppieren: der KI-Endpunkt ist fehlgeschlagen.");
});

test("a mounted sidebar's re-cluster notice follows a language switch", async () => {
  vi.mocked(api.clusters).mockResolvedValue({
    clusters: [],
    sweeps: {},
    unreadable: false,
    settings: { enabled: true, agent_tool: true, interval_minutes: 30, configured: true },
  });
  vi.mocked(api.recluster).mockResolvedValue({ projects: [{ project_id: "p-a", status: "ok" }], deferred: 0 } as never);
  render(
    <ClusterHead
      cluster={{ id: "tc_0a1b2c3d4e5f", title: "Login flow", kept: false, project_id: "p-a", count: 3 }}
      clusterId="tc_0a1b2c3d4e5f"
      projectName="alpha"
      configured
      onSelect={() => {}}
    />,
    { wrapper: wrap },
  );
  await userEvent.click(screen.getByTestId("cluster-head-menu"));
  await userEvent.click(screen.getByRole("menuitem", { name: "Re-cluster alpha now" }));
  expect(await screen.findByText("HQ looked at this project again.")).toBeVisible();
  await act(() => activateLanguage("de"));
  expect(await screen.findByText("HQ hat sich dieses Projekt noch einmal angesehen.")).toBeVisible();
});

test("a session brief's failed review follows a language switch", async () => {
  vi.mocked(api.reviewNow).mockRejectedValue(new ApiError(500, "boom"));
  const { result } = renderHook(() => useSessionBrief("claude:abc", {}), { wrapper: wrap });
  await act(() => result.current.reviewNow());
  await waitFor(() => expect(result.current.error).toBe("Review failed — showing the last result."));
  await act(() => activateLanguage("de"));
  expect(result.current.error).toBe("Prüfung fehlgeschlagen – das letzte Ergebnis wird angezeigt.");
});
