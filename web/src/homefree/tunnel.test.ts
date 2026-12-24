import { expect, test, vi } from "vitest";

import { type TermStatus, TermSocket } from "../lib/termSocket";
import { api, setApiFetch } from "../lib/api";
import { Mux, type Stream, StreamReset } from "./mux";
import {
  type CloseEventLike,
  createTunnel,
  MuxWebSocket,
  type Tunnel,
} from "./tunnel";

const te = new TextEncoder();
const td = new TextDecoder();

// ---- in-test agent responder: speaks P2's appproxy.py wire over a responder mux ----

interface Agent {
  tunnel: Tunnel;
}

/** Wire a browser tunnel to an agent responder that handles each opened stream. The two
 *  muxes feed each other directly (the E2E crypto is tested in handshake.test.ts). */
function wire(
  handle: (info: Record<string, unknown>, s: Stream) => Promise<void>,
): Agent {
  // Holder so `send` can reference the responder mux before it's constructed (no `let`).
  const ref: { agent: Mux | null } = { agent: null };
  const tunnel = createTunnel((f) => ref.agent?.feed(f));
  ref.agent = new Mux({
    isInitiator: false,
    onSend: (f) => tunnel.feed(f),
    onStream: (s) => {
      const info = JSON.parse(td.decode(s.openInfo)) as Record<string, unknown>;
      void handle(info, s);
    },
  });
  return { tunnel };
}

async function drain(s: Stream): Promise<Uint8Array> {
  const chunks: number[] = [];
  for (;;) {
    const p = await s.read();
    if (p.length === 0) break;
    for (const b of p) chunks.push(b);
  }
  return Uint8Array.from(chunks);
}

/** Reply to an HTTP stream with the P2 framing: `u32 meta_len | meta_json | body` + END. */
async function httpReply(
  s: Stream,
  status: number,
  headers: [string, string][],
  body: Uint8Array,
): Promise<void> {
  const meta = te.encode(JSON.stringify({ status, headers }));
  const lenPrefix = new Uint8Array(4);
  new DataView(lenPrefix.buffer).setUint32(0, meta.length, false);
  await s.write(lenPrefix);
  await s.write(meta);
  if (body.length) await s.write(body);
  await s.end();
}

/** A WS message frame as the wire carries it: `type(u8) · len(u32) · payload`. */
function wsFrame(mtype: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(5 + payload.length);
  out[0] = mtype;
  new DataView(out.buffer).setUint32(1, payload.length, false);
  out.set(payload, 5);
  return out;
}

/** An agent→browser CLOSE frame (type 2): `u16 code + utf8 reason`. */
function wsCloseFrame(code: number, reason: string): Uint8Array {
  const r = te.encode(reason);
  const payload = new Uint8Array(2 + r.length);
  new DataView(payload.buffer).setUint16(0, code, false);
  payload.set(r, 2);
  return wsFrame(2, payload);
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
const opened = (ws: MuxWebSocket): Promise<void> =>
  new Promise((res) => {
    ws.onopen = () => res();
  });

// ---------------------------------- tunnelFetch ----------------------------------

test("tunnelFetch round-trips a GET: path + headers to the agent, Response back", async () => {
  let info: Record<string, unknown> = {};
  let body = new Uint8Array(0);
  const { tunnel } = wire(async (i, s) => {
    info = i;
    body = await drain(s);
    await httpReply(
      s,
      200,
      [["content-type", "application/json"]],
      te.encode('{"ok":true}'),
    );
  });

  const resp = await tunnel.fetch("/api/sessions", {
    headers: { Cookie: "session=abc", "X-CSRF-Token": "tok" },
    credentials: "same-origin",
  });

  expect(resp.status).toBe(200);
  expect(await resp.json()).toEqual({ ok: true });
  expect(info.k).toBe("http");
  expect(info.method).toBe("GET");
  expect(info.path).toBe("/api/sessions");
  const hdrs = info.headers as Record<string, string>;
  expect(hdrs.cookie).toBe("session=abc"); // preserved (lowercased by the Request)
  expect(hdrs["x-csrf-token"]).toBe("tok");
  expect(body.length).toBe(0); // GET has no body
});

test("tunnelFetch sends a POST body + CSRF and returns the status/body", async () => {
  let info: Record<string, unknown> = {};
  let body = new Uint8Array(0);
  const { tunnel } = wire(async (i, s) => {
    info = i;
    body = await drain(s);
    await httpReply(s, 201, [], te.encode("created"));
  });

  const resp = await tunnel.fetch("/api/sessions/x/metadata", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-CSRF-Token": "tok" },
    body: JSON.stringify({ project: "p" }),
  });

  expect(resp.status).toBe(201);
  expect(await resp.text()).toBe("created");
  expect(td.decode(body)).toBe('{"project":"p"}');
  expect((info.headers as Record<string, string>)["x-csrf-token"]).toBe("tok");
});

test("tunnelFetch serializes a FormData/multipart upload with its boundary Content-Type", async () => {
  let info: Record<string, unknown> = {};
  let body = new Uint8Array(0);
  const { tunnel } = wire(async (i, s) => {
    info = i;
    body = await drain(s);
    await httpReply(
      s,
      200,
      [],
      te.encode('{"path":"/u/pasted","name":"pasted"}'),
    );
  });

  // A string form field (not a Blob) so the serialization is realm-independent in the
  // jsdom/undici test env — the FormData → Request.arrayBuffer() path is identical for a
  // File upload; only jsdom's Blob ↔ undici realm mismatch (not the tunnel) differs there.
  const fd = new FormData();
  fd.append("file", "the-file-bytes");
  const resp = await tunnel.fetch("/api/upload", {
    method: "POST",
    headers: { "X-CSRF-Token": "tok" },
    body: fd,
  });

  expect(resp.status).toBe(200);
  const ct = (info.headers as Record<string, string>)["content-type"];
  expect(ct).toMatch(/^multipart\/form-data; boundary=/); // boundary carried to the agent
  const text = td.decode(body);
  expect(text).toContain('name="file"'); // real multipart body serialized end-to-end
  expect(text).toContain("the-file-bytes");
  expect((info.headers as Record<string, string>)["x-csrf-token"]).toBe("tok");
});

test("tunnelFetch rejects when the agent resets the stream (app down / disallowed)", async () => {
  const { tunnel } = wire(async (_i, s) => {
    s.reset();
  });
  await expect(tunnel.fetch("/api/x")).rejects.toThrow(/reset/);
});

test("tunnelFetch rejects a truncated response (meta length never arrives)", async () => {
  const { tunnel } = wire(async (_i, s) => {
    await drain(s);
    await s.end(); // EOF with no meta at all
  });
  await expect(tunnel.fetch("/api/x")).rejects.toThrow(/meta length/);
});

test("tunnelFetch persists the box Set-Cookie and re-attaches it (session/CSRF continuity)", async () => {
  const seenCookies: (string | undefined)[] = [];
  const { tunnel } = wire(async (info, s) => {
    await drain(s);
    seenCookies.push((info.headers as Record<string, string>).cookie);
    // The first response mints a session cookie (as AUTH_MODE=none does on /api/config).
    const setCookie: [string, string][] =
      seenCookies.length === 1
        ? [
            [
              "set-cookie",
              "agent_sessions=SID9; Path=/; HttpOnly; SameSite=Lax",
            ],
          ]
        : [];
    await httpReply(s, 200, setCookie, te.encode("{}"));
  });

  await tunnel.fetch("/api/config", { credentials: "same-origin" });
  await tunnel.fetch("/api/prefs", {
    method: "POST",
    headers: { "X-CSRF-Token": "tok" },
    body: "{}",
  });

  expect(seenCookies[0]).toBeUndefined(); // first request: no cookie yet
  expect(seenCookies[1]).toContain("agent_sessions=SID9"); // jar re-attached it (same session → CSRF holds)
});

test("MuxWebSocket carries the tunnel session cookie on the WS upgrade after login", async () => {
  let wsInfo: Record<string, unknown> = {};
  const { tunnel } = wire(async (info, s) => {
    if (info.k === "http") {
      await drain(s);
      await httpReply(
        s,
        200,
        [["set-cookie", "agent_sessions=SID9; Path=/"]],
        te.encode("{}"),
      );
      return;
    }
    wsInfo = info;
    await drain(s);
    await s.end();
  });

  await tunnel.fetch("/api/config"); // mints the session cookie into the tunnel jar
  const ws = tunnel.wsFactory("/ws/term/claude:abc");
  await opened(ws);
  await tick();
  expect((wsInfo.headers as Record<string, string>).cookie).toContain(
    "agent_sessions=SID9",
  );
  ws.close();
});

test("switching sessions reuses the tunnel session cookie — no re-auth (#595 P5)", async () => {
  const wsCookies: (string | undefined)[] = [];
  const { tunnel } = wire(async (info, s) => {
    if (info.k === "http") {
      await drain(s);
      await httpReply(
        s,
        200,
        [["set-cookie", "agent_sessions=SID9; Path=/"]],
        te.encode("{}"),
      );
      return;
    }
    wsCookies.push((info.headers as Record<string, string>).cookie);
    await drain(s);
    await s.end();
  });

  await tunnel.fetch("/api/config"); // ConfigContext boot → mints the session (no login prompt)
  for (const sid of ["claude:one", "opencode:two"]) {
    const ws = tunnel.wsFactory(`/ws/term/${sid}`); // open / switch to another session
    await opened(ws);
    await tick();
    ws.close();
    await tick();
  }
  // Both terminal sockets carried the SAME session cookie — the app never re-prompts.
  expect(wsCookies.length).toBe(2);
  expect(wsCookies.every((c) => c?.includes("agent_sessions=SID9"))).toBe(true);
});

// --------------------------------- MuxWebSocket ---------------------------------

test("MuxWebSocket round-trips text + binary messages (echo)", async () => {
  const { tunnel } = wire(async (info, s) => {
    if (info.k !== "ws") return;
    for (;;) {
      const p = await s.read();
      if (p.length === 0) {
        await s.end();
        break;
      }
      await s.write(p); // byte-for-byte echo preserves framing
    }
  });

  const ws = tunnel.wsFactory("/ws/term/claude:abc");
  ws.binaryType = "arraybuffer";
  await opened(ws);
  const got: (string | ArrayBuffer)[] = [];
  ws.onmessage = (ev) => got.push(ev.data);

  ws.send("hello");
  ws.send(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
  await tick();

  expect(got[0]).toBe("hello");
  expect(new Uint8Array(got[1] as ArrayBuffer)).toEqual(
    new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
  );
});

test("MuxWebSocket reassembles coalesced and fragmented frames into whole messages", async () => {
  const big = Uint8Array.from({ length: 40000 }, (_, i) => i & 0xff); // > MAX_CHUNK (16 KB)
  const { tunnel } = wire(async (info, s) => {
    if (info.k !== "ws") return;
    // Two text frames in ONE write (must not coalesce into one message)…
    await s.write(
      concat([wsFrame(0, te.encode("aa")), wsFrame(0, te.encode("bb"))]),
    );
    // …and one large binary frame the mux will fragment across DATA frames.
    await s.write(wsFrame(1, big));
    await s.end();
  });

  const ws = tunnel.wsFactory("/ws/x");
  ws.binaryType = "arraybuffer";
  await opened(ws);
  const got: (string | ArrayBuffer)[] = [];
  ws.onmessage = (ev) => got.push(ev.data);
  await tick();
  await tick();

  expect(got[0]).toBe("aa");
  expect(got[1]).toBe("bb");
  expect(new Uint8Array(got[2] as ArrayBuffer)).toEqual(big);
});

test("MuxWebSocket fires a clean onclose when the browser closes (P2 END round-trip)", async () => {
  const { tunnel } = wire(async (info, s) => {
    if (info.k !== "ws") return;
    await drain(s); // read until the browser half-closes, then end back (P2 behaviour)
    await s.end();
  });

  const ws = tunnel.wsFactory("/ws/x");
  await opened(ws);
  const closed = new Promise<CloseEventLike>((res) => {
    ws.onclose = res;
  });
  ws.close();
  const ev = await closed;
  expect(ev.wasClean).toBe(true);
  expect(ev.code).toBe(1000);
});

test("MuxWebSocket fires a non-clean onclose when the agent resets the WS stream", async () => {
  const { tunnel } = wire(async (info, s) => {
    if (info.k !== "ws") return;
    await tick();
    s.reset();
  });

  const ws = tunnel.wsFactory("/ws/x");
  await opened(ws);
  const ev = await new Promise<CloseEventLike>((res) => {
    ws.onclose = res;
  });
  expect(ev.wasClean).toBe(false);
  expect(ev.code).toBe(1006);
});

test("MuxWebSocket surfaces a proxied close code (4401) instead of a generic close", async () => {
  const { tunnel } = wire(async (info, s) => {
    if (info.k !== "ws") return;
    await s.write(wsCloseFrame(4401, "session expired"));
    await s.end();
  });

  const ws = tunnel.wsFactory("/ws/term/x");
  await opened(ws);
  const ev = await new Promise<CloseEventLike>((res) => {
    ws.onclose = res;
  });
  expect(ev.code).toBe(4401);
  expect(ev.reason).toBe("session expired");
});

test("a proxied terminal 4401 reaches TermSocket as a no-retry rejected state (not 1000/1006)", async () => {
  const { tunnel } = wire(async (info, s) => {
    if (info.k !== "ws") return;
    await s.write(wsCloseFrame(4401, "")); // /ws/term deliberate auth reject
    await s.end();
  });

  const statuses: TermStatus[] = [];
  const ts = new TermSocket(
    (have) => `/ws/term/x?have=${have}`,
    { onOutput: () => {}, onStatus: (s) => statuses.push(s) },
    (url) => tunnel.wsFactory(url) as unknown as WebSocket,
  );
  ts.connect();
  await tick();
  await tick();
  await tick();

  // NO_RETRY(4401) → a terminal "rejected" state, and it stays there (no reconnecting).
  expect(statuses.some((s) => s.kind === "rejected")).toBe(true);
  expect(statuses.at(-1)?.kind).toBe("rejected");
  expect(statuses.some((s) => s.kind === "reconnecting")).toBe(false);
  ts.close();
});

// --------------------------------- lifecycle ---------------------------------

test("createTunnel.close() fails in-flight requests so no promise dangles", async () => {
  const { tunnel } = wire(async () => {
    /* never respond — the request hangs until the tunnel tears down */
  });
  const p = tunnel.fetch("/api/hang");
  await tick();
  tunnel.close();
  await expect(p).rejects.toThrow();
});

function concat(parts: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const p of parts) n += p.length;
  const out = new Uint8Array(n);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

// ------------------------- early response mid-upload (#807) -------------------------
//
// The deadlock this exists to stop: `tunnelFetch` used to write the ENTIRE request body and END
// before it started reading response metadata, while the mux grants only INITIAL_WINDOW (256 KiB)
// of send credit. A proxy that answers early — the appproxy body cap synthesizing a 413 — stops
// consuming, the window never reopens, and the browser sits blocked in `write` forever, never
// reaching the read that would have told it to stop. Resetting the stream wakes the writer but is
// mapped to a generic network failure, which is exactly the unnamed error #807 forbids.

/** An agent that reads ONE chunk, then answers `status` without draining the rest — the shape of
 *  a proxy refusing an over-cap body. It deliberately does not replenish the send window. */
function refuseEarly(status: number, detail: string) {
  return wire(async (_i, s) => {
    await s.read();
    await httpReply(
      s,
      status,
      [["content-type", "application/json"]],
      te.encode(JSON.stringify({ detail })),
    );
  });
}

/** Reject if `p` has not settled within `ms` — "resolves promptly" is the actual claim, and a
 *  bare `await` on a deadlocked promise fails as a suite-level timeout instead of a test. */
function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timed out: ${what}`)), ms)),
  ]);
}

test("an early 413 reaches the caller when the body is MORE than one flow-control window", async () => {
  const { tunnel } = refuseEarly(413, "request body is larger than 32 bytes");
  // 1 MiB against a 256 KiB window: the writer MUST block, which is the whole point of the case.
  const body = new Uint8Array(1024 * 1024);
  const resp = await within(
    tunnel.fetch("/api/files/upload", { method: "POST", body }),
    4000,
    "an over-cap upload hung instead of resolving with its 413",
  );
  expect(resp.status).toBe(413);
  expect((await resp.json()).detail).toContain("larger than");
});

test("the early refusal is a NAMED status, never a transport failure", async () => {
  const { tunnel } = refuseEarly(413, "too big");
  const resp = await within(
    tunnel.fetch("/api/files/upload", { method: "POST", body: new Uint8Array(600 * 1024) }),
    4000,
    "hung",
  );
  // A `TypeError: tunnel: stream reset` here would mean the proxy reset instead of answering —
  // indistinguishable from a broken tunnel, which is what makes it the wrong mechanism.
  expect(resp.ok).toBe(false);
  expect(resp.status).toBe(413);
});

test("a body under one window still round-trips normally", async () => {
  // The concurrent pumping must not change the ordinary case: the agent drains everything and
  // answers after END, exactly as before.
  const { tunnel } = wire(async (_i, s) => {
    const got = await drain(s);
    await httpReply(s, 200, [], te.encode(JSON.stringify({ bytes: got.length })));
  });
  const resp = await within(
    tunnel.fetch("/api/files/upload", { method: "POST", body: new Uint8Array(1000) }),
    4000,
    "hung",
  );
  expect(resp.status).toBe(200);
  expect((await resp.json()).bytes).toBe(1000);
});

test("a large body the agent DOES drain arrives whole", async () => {
  // Proves `cancelSend` only fires after an envelope — a slow-but-honest agent must still
  // receive every byte, or the fix would silently truncate real uploads.
  const { tunnel } = wire(async (_i, s) => {
    const got = await drain(s);
    await httpReply(s, 200, [], te.encode(JSON.stringify({ bytes: got.length })));
  });
  const n = 900 * 1024;
  const resp = await within(
    tunnel.fetch("/api/files/upload", { method: "POST", body: new Uint8Array(n) }),
    8000,
    "hung",
  );
  expect((await resp.json()).bytes).toBe(n);
});

// ------------------------------ cancellation (#1007) ------------------------------
//
// A real `fetch` honours `init.signal`; `tunnelFetch` ignored it, so in Home Free app mode every
// caller that cancels — the map abandoning its paging sequence on navigate-away, `uploadBlob`
// dropping a scrolled-away image — waited for its request to complete anyway. An abort now rejects
// the call at once and RESETs the stream. That is a browser-side release only: the agent's request
// to the app, and any session scan the app runs in a worker thread for it, still finish.

/** An agent that takes the request and never answers, exposing the stream so the test can see
 *  what the browser did to it. */
function silentAgent() {
  const seen: { stream: Stream | null; opened: number } = { stream: null, opened: 0 };
  const { tunnel } = wire(async (_i, s) => {
    seen.opened += 1;
    await drain(s); // the GET's END
    seen.stream = s;
  });
  return { tunnel, seen };
}

/** How a rejected request settled: `"AbortError"` for a cancellation, otherwise the error itself
 *  (so a request that never settled reads as the `within` timeout, not as a bare "Error"). */
const settledAs = (e: unknown) =>
  (e as { name?: string }).name === "AbortError" ? "AbortError" : String(e);

/** After the request's END was drained, a further read is a clean EOF (empty) — unless the
 *  browser reset the stream, in which case it throws. */
const agentReadAfterEnd = (s: Stream) =>
  s.read().then(
    () => "eof",
    (e: unknown) => (e instanceof StreamReset ? "reset" : `error: ${String(e)}`),
  );

test("tunnelFetch honours an abort in flight: rejects with AbortError and RESETs the stream (#1007)", async () => {
  const { tunnel, seen } = silentAgent();
  const ctl = new AbortController();
  const p = tunnel.fetch("/api/sessions?limit=200&offset=0", { signal: ctl.signal });
  const outcome = within(p, 2000, "the aborted request never settled").then(
    () => "resolved",
    settledAs,
  );
  await vi.waitFor(() => expect(seen.stream).not.toBeNull());

  ctl.abort();
  expect(await outcome).toBe("AbortError");
  await tick();
  expect(await agentReadAfterEnd(seen.stream!)).toBe("reset");
});

test("tunnelFetch opens no stream for an already-aborted signal (#1007)", async () => {
  const { tunnel, seen } = silentAgent();
  const ctl = new AbortController();
  ctl.abort();
  const outcome = await within(
    tunnel.fetch("/api/sessions?limit=200&offset=200", { signal: ctl.signal }),
    2000,
    "the pre-aborted request never settled",
  ).then(
    () => "resolved",
    settledAs,
  );
  await tick();
  expect(outcome).toBe("AbortError");
  expect(seen.opened).toBe(0);
});

test("the map's signal survives the setApiFetch swap: api.sessions → tunnel → stream RESET (#1007)", async () => {
  // The real binding path, not the adapter alone: `api.sessions` with a signal, while the tunnel
  // is the installed fetch — exactly what `homefree/appMount.ts` sets up.
  const { tunnel, seen } = silentAgent();
  const ctl = new AbortController();
  setApiFetch(tunnel.fetch);
  try {
    const outcome = within(
      api.sessions({ limit: 200, offset: 400, archived: false }, { signal: ctl.signal }),
      2000,
      "the aborted api.sessions call never settled",
    ).then(
      () => "resolved",
      settledAs,
    );
    await vi.waitFor(() => expect(seen.stream).not.toBeNull());

    ctl.abort();
    expect(await outcome).toBe("AbortError");
    await tick();
    expect(await agentReadAfterEnd(seen.stream!)).toBe("reset");
  } finally {
    setApiFetch(null);
  }
});

test("a live fetch hands over each part as it arrives, and leaving resets the stream", async () => {
  const parts: Stream[] = [];
  const { tunnel } = wire(async (_info, s) => {
    await drain(s);
    parts.push(s);
    const meta = te.encode(JSON.stringify({ status: 200, headers: [["content-type", "application/x-ndjson"]] }));
    const len = new Uint8Array(4);
    new DataView(len.buffer).setUint32(0, meta.length, false);
    await s.write(len);
    await s.write(meta);
    await s.write(te.encode("progress\n"));
  });
  const path = "/api/missions/msn_1/message/stream";
  const r = await tunnel.liveFetch(path, { method: "POST", body: "{}" });
  const reader = r.body!.getReader();
  // The turn is still running: nothing has ended the stream yet.
  expect(td.decode((await reader.read()).value)).toBe("progress\n");
  await parts[0].write(te.encode("turn\n"));
  await parts[0].end();
  expect(td.decode((await reader.read()).value)).toBe("turn\n");
  expect((await reader.read()).done).toBe(true);

  const stop = new AbortController();
  const second = await tunnel.liveFetch(path, { method: "POST", body: "{}", signal: stop.signal });
  const open = second.body!.getReader();
  await open.read();
  const rest = open.read();
  stop.abort();
  await expect(rest).rejects.toThrow(/abort/i);
  // The other side learns the reader left.
  await new Promise((go) => setTimeout(go));
  await expect(parts[1].read()).rejects.toBeInstanceOf(StreamReset);
});
