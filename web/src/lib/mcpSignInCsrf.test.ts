import { afterEach, expect, test, vi } from "vitest";

import { api, setCsrfToken } from "./api";

/* #2472: the sign-in return page posts on mount, straight after a full page load. The POST must
 * wait for the first CSRF token instead of going out with none and being refused. */

afterEach(() => vi.unstubAllGlobals());

test("completing a sign-in waits for the CSRF token and then sends it", async () => {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify({ server_id: null, outcome: "expired" }), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  const done = api.completeMcpSignIn({ state: "s".repeat(43), code: "c" });
  await new Promise((r) => setTimeout(r, 20));
  expect(fetchMock).not.toHaveBeenCalled(); // no token yet: nothing is sent
  setCsrfToken("token-123");
  await expect(done).resolves.toEqual({ server_id: null, outcome: "expired" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  expect(path).toBe("/api/mcp/oauth/callback");
  expect((init.headers as Record<string, string>)["X-CSRF-Token"]).toBe("token-123");
});
