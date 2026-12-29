import { expect, test, vi } from "vitest";
import { api, type ApiFetch, FILE_BLOB_CAP, isApiTunneled, loginRedirectUrl, setApiFetch } from "./api";
import { appendSent, readSent } from "./sentHistory";

test("loginRedirectUrl encodes the current location as the next param", () => {
  expect(loginRedirectUrl({ pathname: "/s/claude/abc", search: "" })).toBe(
    "/login?next=%2Fs%2Fclaude%2Fabc",
  );
  expect(loginRedirectUrl({ pathname: "/s/claude/abc", search: "?x=1" })).toBe(
    "/login?next=%2Fs%2Fclaude%2Fabc%3Fx%3D1",
  );
  expect(loginRedirectUrl({ pathname: "/", search: "" })).toBe(
    "/login?next=%2F",
  );
});

// #619: sent prompt text must not outlive the session on a shared device. The cleanup has to live
// on the REAL sign-out path (api.logout), not only in the sentHistory helper.
test("logout clears the sent-message history", async () => {
  const csrf = document.createElement("meta");
  csrf.name = "csrf-token";
  csrf.content = "t";
  document.head.appendChild(csrf);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))),
  );
  const assign = vi.fn();
  vi.stubGlobal("location", { assign, pathname: "/", search: "" });

  appendSent({
    text: "a secret prompt",
    attachments: [],
    session: "claude:s1",
  });
  expect(readSent()).toHaveLength(1);

  await api.logout();

  expect(readSent()).toEqual([]);
  expect(assign).toHaveBeenCalledWith("/login");
  vi.unstubAllGlobals();
  csrf.remove();
});

// #1007 Phase 2: the map cancels its paging sequence through `api.sessions`' signal. The fetch
// binding is swappable at runtime (`setApiFetch` — the Home Free tunnel), so the signal must reach
// whichever implementation is bound WHEN THE REQUEST IS MADE. Callers without a signal keep
// the original request shape.
test("api.sessions hands its signal to the fetch bound at call time; without one the request is unchanged", async () => {
  const page = () =>
    Response.json({ sessions: [], next_offset: null, total: 0, facets: { projects: [], engines: [] } });
  const before = vi.fn<ApiFetch>(async () => page());
  const after = vi.fn<ApiFetch>(async () => page());
  const ctl = new AbortController();
  try {
    setApiFetch(before);
    await api.sessions({ limit: 200, offset: 0, archived: false }, { signal: ctl.signal });
    expect(before.mock.calls[0][1]?.signal).toBe(ctl.signal);

    // Swapped between two pages of one sequence: the next page must ride the NEW binding.
    setApiFetch(after);
    await api.sessions({ limit: 200, offset: 200, archived: false }, { signal: ctl.signal });
    expect(before).toHaveBeenCalledTimes(1);
    expect(after.mock.calls[0][1]?.signal).toBe(ctl.signal);

    // A caller can still omit the signal entirely.
    await api.sessions({ limit: 20, offset: 0 });
    expect(after.mock.calls[1][1]).toEqual({ credentials: "same-origin" });
  } finally {
    setApiFetch(null);
  }
});

// #1224: the mission turn's stream. The composer's tests mock this whole function, so its own
// contract — the last `turn` line is the result, an `error` line throws, a stream that ends
// without its turn is a cut, never a TypeError — is pinned here, against a real NDJSON body.
function ndjson(lines: unknown[], cut = false): Response {
  const body =
    lines.map((l) => JSON.stringify(l)).join("\n") + (cut ? "" : "\n");
  return new Response(body, {
    status: 200,
    headers: { "content-type": "application/x-ndjson" },
  });
}

test("missionMessageStream resolves with the turn line and hands every line before it to onEvent", async () => {
  const turn = { turn_id: "t1", state: "done", answer: "ok" };
  const fetch = vi.fn<ApiFetch>(async () =>
    ndjson([
      { type: "progress", step: "classify" },
      { type: "answer", final: false, answer: "early" },
      { type: "turn", status: 200, turn },
    ]),
  );
  const seen: unknown[] = [];
  try {
    setApiFetch(fetch);
    const out = await api.missionMessageStream(
      "msn 1",
      { message: "hi", turnId: "t1" },
      (ev) => seen.push(ev),
    );
    expect(out).toEqual(turn);
    expect(seen).toEqual([
      { type: "progress", step: "classify" },
      { type: "answer", final: false, answer: "early" },
    ]);
    expect(fetch.mock.calls[0][0]).toBe("/api/missions/msn%201/message/stream");
    expect(JSON.parse(String(fetch.mock.calls[0][1]?.body))).toEqual({
      message: "hi",
      turn_id: "t1",
    });
  } finally {
    setApiFetch(null);
  }
});

test("missionMessageStream: a stream that ends without its turn is a CUT, with its own words", async () => {
  try {
    setApiFetch(async () => ndjson([{ type: "progress", step: "classify" }]));
    await expect(
      api.missionMessageStream("m", { message: "hi", turnId: "t1" }, () => {}),
    ).rejects.toMatchObject({
      status: 502,
      message: "The connection dropped before the turn finished.",
    });
    // A half-written last line is the same cut, not a JSON parse error.
    setApiFetch(
      async () =>
        new Response('{"type": "progress", "step": "classify"}\n{"type": "tu', {
          status: 200,
        }),
    );
    await expect(
      api.missionMessageStream("m", { message: "hi", turnId: "t1" }, () => {}),
    ).rejects.toMatchObject({ status: 502 });
  } finally {
    setApiFetch(null);
  }
});

test("missionMessageStream: an error line and a refusal before the stream both throw their status", async () => {
  try {
    setApiFetch(async () =>
      ndjson([
        {
          type: "error",
          status: 502,
          detail: "the chat backend failed (ReviewError)",
        },
      ]),
    );
    await expect(
      api.missionMessageStream("m", { message: "hi", turnId: "t1" }, () => {}),
    ).rejects.toMatchObject({
      status: 502,
      message: "the chat backend failed (ReviewError)",
    });
    setApiFetch(async () =>
      Response.json(
        { detail: "a question is already running" },
        { status: 409 },
      ),
    );
    await expect(
      api.missionMessageStream("m", { message: "hi", turnId: "t1" }, () => {}),
    ).rejects.toMatchObject({
      status: 409,
      message: "a question is already running",
    });
  } finally {
    setApiFetch(null);
  }
});

test("fileBlob asks the server for no more than the tunnel carries, and refuses an over-cap body", async () => {
  // #1530 / Hermes 6644: `max` makes the server refuse BEFORE sending a byte, judged on the size at
  // open, so a file that grew since /read cannot fill the tunnel.
  const seen: string[] = [];
  const fetchStub: ApiFetch = async (input) => {
    seen.push(input);
    return new Response("x".repeat(10), { status: 200, headers: { "content-type": "image/png" } });
  };
  expect(isApiTunneled()).toBe(false);
  setApiFetch(fetchStub);
  try {
    expect(isApiTunneled()).toBe(true);
    const blob = await api.fileBlob("/home/u/a.png");
    expect(blob.size).toBe(10);
    expect(seen[0]).toBe(`/api/files/raw?path=%2Fhome%2Fu%2Fa.png&max=${FILE_BLOB_CAP}`);

    setApiFetch(async () =>
      new Response("too big", { status: 413, headers: { "content-type": "application/json" } }),
    );
    await expect(api.fileBlob("/home/u/big.webm")).rejects.toMatchObject({ status: 413 });
  } finally {
    setApiFetch(null);
  }
  expect(isApiTunneled()).toBe(false);
});

// A Needs-you dismissal names only what the row SHOWED (#1882): a decision or report that arrived
// after the operator looked must not be swept up by it, and a call that names nothing records none.
test("needsYouDismiss sends the decisions and report the row showed, and nothing it did not", async () => {
  const fetch = vi.fn<ApiFetch>(
    async () => new Response(JSON.stringify({ dismissed: true, rejected: false }), { status: 200 }),
  );
  try {
    setApiFetch(fetch);
    await api.needsYouDismiss("claude:s1", "act-a", { actionIds: ["act-a"], reportId: "rep-a" });
    await api.needsYouDismiss("claude:s1", undefined, { actionIds: [], reportId: null });
    await api.needsYouDismiss("claude:s1");
    const bodies = fetch.mock.calls.map((c) => JSON.parse(String(c[1]?.body)));
    expect(bodies).toEqual([
      { action_id: "act-a", shown_action_ids: ["act-a"], shown_report_id: "rep-a" },
      {},
      {},
    ]);
    expect(fetch.mock.calls[0][0]).toBe("/api/pulse/needs-you/claude%3As1/dismiss");
  } finally {
    setApiFetch(null);
  }
});

test("the bell wait adds the sidebar cursor only for a server that supports it (#2751)", async () => {
  const request = vi.fn<ApiFetch>(async () => Response.json({ notifications: [], unread: 0 }));
  const { signal } = new AbortController();
  try {
    setApiFetch(request);
    await api.notificationsWait("a+b", 25, signal);
    const old = "/api/pulse/notifications?wait=25&since=a%2Bb";
    expect(request.mock.calls[0][0]).toBe(old);
    await api.notificationsWait("a+b", 25, signal, "0000000000000abc");
    expect(request.mock.calls[1][0]).toBe(old + "&sessions_since=0000000000000abc");
    expect(request.mock.calls[1][1]?.signal).toBe(signal);
  } finally {
    setApiFetch(null);
  }
});

test("a page whose address is a credential names another place for sign-in to return to", async () => {
  const { setLoginReturn } = await import("./api");
  const assign = vi.fn();
  vi.stubGlobal("location", { pathname: "/artifacts/o/secret-token/", search: "", assign });
  setApiFetch(async () => new Response("{}", { status: 401 }));
  setLoginReturn("/artifacts/5449-5592-2107-4372/");
  await expect(api.config()).rejects.toThrow();
  expect(assign).toHaveBeenCalledWith(`/login?next=${encodeURIComponent("/artifacts/5449-5592-2107-4372/")}`);
  setLoginReturn(null);
  setApiFetch(null);
  vi.unstubAllGlobals();
});
