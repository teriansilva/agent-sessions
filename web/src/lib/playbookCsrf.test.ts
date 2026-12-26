import { afterEach, expect, test, vi } from "vitest";

import { api, setCsrfToken } from "./api";

/* A playbook write can be started the moment its page has painted: the Playbook tab's status read
 * can land before ConfigProvider's first /api/config answer, and a Resume tapped then went out
 * with no token and was refused "bad csrf". Every deployment write waits for the first token. */

afterEach(() => vi.unstubAllGlobals());

test("playbook deployment writes wait for the CSRF token and then send it", async () => {
  const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const inputs = { revision: "r", destination: "/d", project_id: "p-1", bindings: [], assignments: {} };
  const calls = [
    api.resumePlaybookOperation("p-1", "apply", "op-1"),
    api.resumePlaybookOperation("p-1", "bind", "op-1"),
    api.resumePlaybookOperation("p-1", "remove", "op-1"),
    api.reviewPlaybook("pb", inputs),
    api.confirmPlaybook("pb", inputs, "digest", []),
    api.createPlaybookTarget("pb", inputs, "receipt"),
    api.bindPlaybook("p-1", "pb", inputs, "receipt", "op-1"),
    api.applyPlaybook("p-1", "receipt", "op-1"),
    api.reviewPlaybookRemoval("p-1"),
    api.removePlaybookDeployment("p-1", "digest", "op-1"),
    api.reviewPlaybookFleet("pb"),
    api.updatePlaybookFleet("pb", "digest", "op-1"),
  ];
  await new Promise((r) => setTimeout(r, 20));
  expect(fetchMock).not.toHaveBeenCalled(); // no token yet: nothing is sent
  setCsrfToken("token-123");
  await Promise.all(calls);
  expect(fetchMock).toHaveBeenCalledTimes(calls.length);
  for (const [, init] of fetchMock.mock.calls as unknown as [string, RequestInit][]) {
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("token-123");
  }
});
