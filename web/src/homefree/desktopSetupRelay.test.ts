// @vitest-environment node
//
// The Windows setup wizard's relay check (desktop/ui/relay.js, #2078) against an in-process relay
// and agent: the real ALTCHA solver, handshake, mux and tunnel run; only `fetch`, `WebSocket` and
// the timers are replaced.

import { sha256 } from "@noble/hashes/sha2.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  CODES,
  RELAY_ORIGIN,
  RETRY_DELAYS,
  STAGES,
  checkRelay,
} from "../../../desktop/ui/relay.js";
import tauriConf from "../../../desktop/setup/tauri.conf.json";
import type { SocketLike } from "./connect";
import { Responder, derivePsk } from "./handshake";
import { Mux, type Stream } from "./mux";

const NAME = "viper-1234";
const KEY = "abcdefghijklmnopqrstuvwxyz234567";
const LOGIN = { name: NAME, password: KEY };
const te = new TextEncoder();
const realSetTimeout = globalThis.setTimeout;

interface Sock extends SocketLike {
  peer: Sock | null;
  closed: boolean;
  url: string;
}

function makeSock(): Sock {
  return {
    binaryType: "arraybuffer",
    readyState: 0,
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    peer: null,
    closed: false,
    url: "",
    send(data) {
      const peer = this.peer;
      queueMicrotask(() => peer?.onmessage?.({ data }));
    },
    close() {
      if (this.closed) return;
      this.closed = true;
      const peer = this.peer;
      queueMicrotask(() => {
        this.onclose?.();
        if (peer && !peer.closed) {
          peer.closed = true;
          peer.onclose?.();
        }
      });
    },
  };
}

// The relay/agent end of a socket as an awaitable queue.
function channel(ws: Sock) {
  const queue: (string | Uint8Array | null)[] = [];
  const waiters: ((v: string | Uint8Array | null) => void)[] = [];
  const push = (v: string | Uint8Array | null) => {
    const w = waiters.shift();
    if (w) w(v);
    else queue.push(v);
  };
  ws.onmessage = (ev) => {
    const d = ev.data;
    push(
      typeof d === "string"
        ? d
        : d instanceof Uint8Array
          ? d
          : new Uint8Array(d as ArrayBuffer),
    );
  };
  ws.onclose = () => push(null);
  const recv = () =>
    queue.length
      ? Promise.resolve(queue.shift() ?? null)
      : new Promise<string | Uint8Array | null>((r) => waiters.push(r));
  return {
    recv,
    recvBinary: async () => (await recv()) as Uint8Array,
    send: (d: string | Uint8Array) => ws.send(d),
    close: () => ws.close(),
  };
}

type Behaviour = (ws: Sock) => Promise<void> | void;

async function serveHttp(s: Stream, status: number, body: string, paths: string[]) {
  paths.push(JSON.parse(new TextDecoder().decode(s.openInfo)).path);
  for (;;) if ((await s.read()).length === 0) break;
  const meta = te.encode(
    JSON.stringify({ status, headers: [["content-type", "application/json"]] }),
  );
  const len = new Uint8Array(4);
  new DataView(len.buffer).setUint32(0, meta.length, false);
  await s.write(len);
  await s.write(meta);
  await s.write(te.encode(body));
  await s.end();
}

/** Pairs, runs the agent's side of the handshake with `key`, then answers HTTP streams. */
function agent(
  relay: Relay,
  opts: { key?: string; status?: number; body?: string; dropAfterHandshake?: boolean } = {},
): Behaviour {
  return async (ws) => {
    const chan = channel(ws);
    relay.hellos.push(JSON.parse((await chan.recv()) as string));
    chan.send(JSON.stringify({ t: "paired", deadline: 1_000_000_000, ttl: 14400 }));
    const res = new Responder(await derivePsk(opts.key ?? KEY));
    chan.send(await res.respond(await chan.recvBinary()));
    let transport;
    try {
      transport = await res.finish(await chan.recvBinary());
    } catch {
      return chan.close(); // the real agent drops a session whose handshake fails
    }
    await transport.decrypt(await chan.recvBinary()); // the app advert
    if (opts.dropAfterHandshake) return chan.close();
    let chain: Promise<void> = Promise.resolve();
    const mux = new Mux({
      isInitiator: false,
      onSend: (f) => {
        chain = chain.then(async () => chan.send(await transport.encrypt(f)));
      },
      onStream: (s) =>
        void serveHttp(s, opts.status ?? 200, opts.body ?? '{"ok":true}', relay.paths),
    });
    for (;;) {
      const f = await chan.recv();
      if (f == null) break;
      if (f instanceof Uint8Array) mux.feed(await transport.decrypt(f));
    }
  };
}

/** The relay's own refusal: one error frame, then it closes. */
function refuse(relay: Relay, code: string): Behaviour {
  return async (ws) => {
    const chan = channel(ws);
    relay.hellos.push(JSON.parse((await chan.recv()) as string));
    chan.send(JSON.stringify({ t: "error", code }));
    chan.close();
  };
}

class Relay {
  sockets: Sock[] = [];
  hellos: { t: string; captcha: string }[] = [];
  paths: string[] = [];
  fetched: { url: string; init: RequestInit }[] = [];
  /** Most client sockets that were open at the same moment. */
  peak = 0;
  challenge: () => Response | Promise<Response> = () => Response.json(goodChallenge());
  /** One behaviour per attempt; the last one repeats. `"fail"` never opens. */
  script: (Behaviour | "fail")[] = [];

  install() {
    return installGlobals(this);
  }
  open() {
    return this.sockets.filter((s) => !s.closed).length;
  }
}

function installGlobals(relay: Relay) {
  {
    vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
      relay.fetched.push({ url: String(url), init });
      init.signal?.throwIfAborted();
      return relay.challenge();
    });
    vi.stubGlobal(
      "WebSocket",
      class {
        constructor(url: string) {
          const client = makeSock();
          const server = makeSock();
          client.peer = server;
          server.peer = client;
          server.readyState = 1;
          client.url = url;
          const n = relay.sockets.push(client);
          relay.peak = Math.max(relay.peak, relay.open());
          const step = relay.script[Math.min(n, relay.script.length) - 1];
          queueMicrotask(() => {
            if (client.closed) return;
            if (step === "fail" || !step) return void client.onerror?.();
            void Promise.resolve(step(server)).catch(() => {});
            client.readyState = 1;
            client.onopen?.();
          });
          return client;
        }
      },
    );
  }
}

function hex(u: Uint8Array) {
  return [...u].map((b) => b.toString(16).padStart(2, "0")).join("");
}
function goodChallenge(maxnumber = 50) {
  return {
    algorithm: "SHA-256",
    challenge: hex(sha256(te.encode("salt7"))),
    salt: "salt",
    signature: "sig",
    maxnumber,
  };
}

/** Run a check to its end under fake timers, letting WebCrypto's real callbacks through. */
async function run(p: Promise<void>, stepMs = 500) {
  let state: { ok: true } | { ok: false; err: { code?: string; message: string } } | null =
    null;
  p.then(
    () => (state = { ok: true }),
    (err) => (state = { ok: false, err }),
  );
  for (let i = 0; i < 400 && state === null; i++) {
    // WebCrypto settles in real time: give it some before the fake clock moves, so a loaded
    // runner cannot make the fake deadline arrive first.
    await new Promise((r) => realSetTimeout(r, 3));
    await vi.advanceTimersByTimeAsync(stepMs);
  }
  if (state === null) throw new Error("the check never settled");
  return state as { ok: true } | { ok: false; err: { code?: string; message: string } };
}
async function code(p: Promise<void>, stepMs?: number) {
  const r = await run(p, stepMs);
  return r.ok ? "ok" : r.err.code;
}

let relay: Relay;
let stages: string[];
const report = (s: string) => stages.push(s);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  relay = new Relay();
  relay.install();
  stages = [];
});
afterEach(async () => {
  await new Promise((r) => setImmediate(r));
  // Every path leaves nothing behind: no open socket, no pending timer.
  expect(relay.open()).toBe(0);
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("checkRelay", () => {
  it("reports every stage once, in order, and proves /healthz through the tunnel", async () => {
    const logs = ["log", "info", "warn", "error", "debug"].map((m) =>
      vi.spyOn(console, m as "log").mockImplementation(() => {}),
    );
    relay.script = [agent(relay)];
    expect(await code(checkRelay(LOGIN, report))).toBe("ok");
    expect(stages).toEqual([...STAGES]);
    expect(stages).toEqual(["registering", "connecting", "paired", "secured", "verified"]);
    expect(relay.paths).toEqual(["/healthz"]);
    expect(relay.sockets[0].url).toBe(
      `wss://relay.battlelab.superstatus.io/relay/ws?role=viewer&name=${NAME}`,
    );
    expect(relay.fetched[0].url).toBe(`${RELAY_ORIGIN}/altcha/challenge`);
    expect(relay.fetched[0].init).toMatchObject({ credentials: "omit", redirect: "error" });
    // The relay sees the console key and a solved challenge. Never the password.
    expect(JSON.parse(atob(relay.hellos[0].captcha)).number).toBe(7);
    expect(JSON.stringify([relay.hellos, relay.fetched, relay.sockets[0].url])).not.toContain(KEY);
    for (const spy of logs) expect(spy).not.toHaveBeenCalled();
  });

  it("uses the one relay origin the setup page's CSP allows", () => {
    const csp = tauriConf.app.security.csp;
    expect(csp).toContain(` ${RELAY_ORIGIN} `);
    expect(csp).toContain(` ${RELAY_ORIGIN.replace(/^https/, "wss")};`);
  });

  it("accepts a password shown in groups", async () => {
    relay.script = [agent(relay)];
    const grouped = KEY.replace(/(.{4})/g, "$1 ");
    expect(await code(checkRelay({ name: NAME, password: grouped }, report))).toBe("ok");
  });

  it("waits for the agent to register: an offline answer is retried, stages are not repeated", async () => {
    relay.script = [refuse(relay, "offline"), refuse(relay, "offline"), agent(relay)];
    expect(await code(checkRelay(LOGIN, report))).toBe("ok");
    expect(stages).toEqual([...STAGES]);
    expect(relay.sockets).toHaveLength(3);
    expect(relay.fetched).toHaveLength(3); // a challenge is single-use
    expect(relay.peak).toBe(1);
  });

  it.each([
    ["offline", "agent_offline"],
    ["busy", "busy"],
    ["agent_unreachable", "agent_offline"],
  ])("gives up after bounded retries when the relay keeps answering %s", async (answer, want) => {
    relay.script = [refuse(relay, answer)];
    expect(await code(checkRelay(LOGIN, report))).toBe(want);
    expect(relay.sockets).toHaveLength(RETRY_DELAYS.length + 1);
    expect(relay.peak).toBe(1);
    expect(stages).toEqual(["registering", "connecting"]);
  });

  it("names the agent, not the clock, when time runs out while it is still offline", async () => {
    relay.script = [refuse(relay, "offline")];
    expect(await code(checkRelay(LOGIN, report, { timeoutMs: 6000 }))).toBe("agent_offline");
  });

  it.each([
    ["the challenge cannot be fetched", (r: Relay) => (r.challenge = () => Promise.reject(new TypeError("Failed to fetch")))],
    ["the socket never opens", (r: Relay) => (r.script = ["fail"])],
    ["the relay is paused", (r: Relay) => (r.script = [refuse(r, "paused")])],
    ["the relay closes without an answer", (r: Relay) => (r.script = [(ws) => ws.close()])],
  ])("relay_unreachable: %s", async (_label, arrange) => {
    arrange(relay);
    expect(await code(checkRelay(LOGIN, report))).toBe("relay_unreachable");
    expect(relay.sockets.length).toBeLessThanOrEqual(1); // not retried
    expect(stages).not.toContain("paired");
  });

  it.each([
    ["HTTP 500", (r: Relay) => (r.challenge = () => new Response("no", { status: 500 }))],
    ["HTTP 429", (r: Relay) => (r.challenge = () => Response.json({ error: "rate_limited" }, { status: 429 }))],
    ["not JSON", (r: Relay) => (r.challenge = () => new Response("<html>"))],
    ["an oversized maxnumber", (r: Relay) => (r.challenge = () => Response.json(goodChallenge(1_000_001)))],
    ["another algorithm", (r: Relay) => (r.challenge = () => Response.json({ ...goodChallenge(), algorithm: "SHA-1" }))],
    ["no solution in range", (r: Relay) => (r.challenge = () => Response.json(goodChallenge(3)))],
    ["the relay rejects the solution", (r: Relay) => (r.script = [refuse(r, "captcha_failed")])],
    ["the relay limits viewers", (r: Relay) => (r.script = [refuse(r, "rate_limited")])],
  ])("challenge: %s", async (_label, arrange) => {
    arrange(relay);
    expect(await code(checkRelay(LOGIN, report))).toBe("challenge");
    expect(relay.sockets.length).toBeLessThanOrEqual(1);
  });

  it("handshake: the agent holds another password", async () => {
    relay.script = [agent(relay, { key: "zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz" })];
    expect(await code(checkRelay(LOGIN, report))).toBe("handshake");
    expect(stages).toEqual(["registering", "connecting", "paired"]);
    expect(relay.sockets).toHaveLength(1);
  });

  it.each([
    [{ name: NAME, password: "short" }],
    [{ name: "Not A Name", password: KEY }],
    [null],
  ])("handshake: an unusable login never reaches the network", async (login) => {
    expect(await code(checkRelay(login as typeof LOGIN, report))).toBe("handshake");
    expect(relay.fetched).toHaveLength(0);
    expect(stages).toEqual([]);
  });

  it.each([
    ["the app answers 503", { status: 503, body: '{"detail":"down"}' }],
    ["the answer is not the health document", { body: '{"ok":false}' }],
    ["the session ends after the handshake", { dropAfterHandshake: true }],
  ])("health: %s", async (_label, opts) => {
    relay.script = [agent(relay, opts)];
    expect(await code(checkRelay(LOGIN, report))).toBe("health");
    expect(stages).toEqual(["registering", "connecting", "paired", "secured"]);
  });

  it("timeout: a relay that never answers ends at the deadline", async () => {
    relay.script = [() => {}];
    const result = await run(checkRelay(LOGIN, report, { timeoutMs: 4000 }));
    expect(result).toMatchObject({ ok: false, err: { code: "timeout" } });
    expect(stages).toEqual(["registering", "connecting"]);
  });

  it("aborted: the caller's signal ends a check in flight and one not yet started", async () => {
    relay.script = [() => {}];
    const ctl = new AbortController();
    const pending = checkRelay(LOGIN, report, { signal: ctl.signal });
    await vi.advanceTimersByTimeAsync(100);
    expect(relay.open()).toBe(1);
    ctl.abort();
    expect(await code(pending)).toBe("aborted");
    expect(relay.open()).toBe(0);
    const before = relay.fetched.length;
    expect(await code(checkRelay(LOGIN, report, { signal: ctl.signal }))).toBe("aborted");
    expect(relay.fetched).toHaveLength(before);
  });

  it("a second check cancels the first and never overlaps it", async () => {
    relay.script = [() => {}, agent(relay)];
    const first = checkRelay(LOGIN, () => {});
    await vi.advanceTimersByTimeAsync(100);
    expect(relay.open()).toBe(1);
    const second = checkRelay(LOGIN, report);
    const [a, b] = await Promise.all([code(first), code(second)]);
    expect([a, b]).toEqual(["aborted", "ok"]);
    expect(relay.peak).toBe(1);
    expect(stages).toEqual([...STAGES]);
  });

  it("a failing report callback does not end the check, and every error carries a known code", async () => {
    relay.script = [agent(relay)];
    expect(
      await code(
        checkRelay(LOGIN, () => {
          throw new Error("display");
        }),
      ),
    ).toBe("ok");
    relay.script = ["fail"];
    const failed = await run(checkRelay(LOGIN, report));
    expect(failed.ok).toBe(false);
    if (!failed.ok) {
      expect(CODES).toContain(failed.err.code);
      expect(failed.err.message).not.toContain(KEY);
      expect(failed.err.message).not.toContain(NAME);
    }
  });
});
