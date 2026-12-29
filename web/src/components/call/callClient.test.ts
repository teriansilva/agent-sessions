/** The call state machine (#1397 P1): the microphone stays silent until the server says
 *  `connected`, every way a call ends stops the audio and closes the socket, interrupts flush the
 *  queued speech, and nothing reconnects on its own. */
import { beforeEach, describe, expect, test, vi } from "vitest";

import type { CallAudio } from "./callAudio";
import { CallClient, endedText, normalEnd, phaseAnnouncement, type CallDeps } from "./callClient";
import { operatorSocket } from "./operatorSocket";

class FakeAudio implements CallAudio {
  prepared = false;
  started = false;
  stopped = false;
  muted = false;
  played: ArrayBuffer[] = [];
  marks: { id: string; onPlayed: (id: string) => void }[] = [];
  flushes = 0;
  send: ((f: ArrayBuffer) => void) | null = null;
  fail: Error | null = null;
  async prepare() {
    if (this.fail) throw this.fail;
    this.prepared = true;
  }
  start(send: (f: ArrayBuffer) => void) {
    this.started = true;
    this.send = send;
  }
  setMuted(on: boolean) {
    this.muted = on;
  }
  play(pcm: ArrayBuffer) {
    this.played.push(pcm);
  }
  mark(id: string, onPlayed: (id: string) => void) {
    this.marks.push({ id, onPlayed });
  }
  flush() {
    this.flushes++;
  }
  stop() {
    this.stopped = true;
  }
  inputLevel() {
    return 0;
  }
  outputLevel() {
    return 0;
  }
}

class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  url: string;
  binaryType = "blob";
  sent: (string | ArrayBuffer)[] = [];
  closed: number | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  constructor(url: string) {
    this.url = url;
  }
  send(d: string | ArrayBuffer) {
    this.sent.push(d);
  }
  close(code: number) {
    this.closed = code;
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  msg(m: object | ArrayBuffer) {
    this.onmessage?.({ data: m instanceof ArrayBuffer ? m : JSON.stringify(m) });
  }
  drop(code = 1006, reason = "") {
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  json() {
    return this.sent.filter((s): s is string => typeof s === "string").map((s) => JSON.parse(s));
  }
}

let audio: FakeAudio;
let sock: FakeSocket;
let deps: CallDeps;

beforeEach(() => {
  vi.stubGlobal("WebSocket", { OPEN: 1 });
  audio = new FakeAudio();
  deps = {
    audio: () => audio,
    admit: vi.fn(async () => ({ id: "call1", conversation_id: "c".repeat(32) })),
    hangUp: vi.fn(async () => ({})),
    openSocket: vi.fn((url: string) => {
      sock = new FakeSocket(url);
      return sock as unknown as WebSocket;
    }),
    socket: operatorSocket,
    csrf: () => "tok",
    now: () => 1_000,
  };
});

async function dial(contact: string | null = "asia-woman") {
  const c = new CallClient(deps);
  await c.start({ contact });
  return c;
}

describe("starting", () => {
  test("acquires the mic first, admits, opens the socket and proves itself with the CSRF hello", async () => {
    const c = await dial();
    expect(audio.prepared).toBe(true);
    expect(deps.admit).toHaveBeenCalledWith({ contact: "asia-woman", conversation_id: null });
    expect(sock.url).toMatch(/\/ws\/voice\/call1$/);
    expect(sock.binaryType).toBe("arraybuffer");
    sock.open();
    expect(sock.json()).toEqual([{ t: "hello", csrf: "tok" }]);
    expect(c.snapshot.phase).toBe("dialing");
  });

  test("no audio is sent before the server says connected", async () => {
    const c = await dial();
    sock.open();
    expect(audio.started).toBe(false);
    sock.msg(new ArrayBuffer(4));
    expect(audio.played).toHaveLength(0);
    sock.msg({ t: "connected" });
    expect(audio.started).toBe(true);
    expect(c.snapshot.phase).toBe("connected");
    audio.send?.(new ArrayBuffer(640));
    expect(sock.sent.at(-1)).toBeInstanceOf(ArrayBuffer);
  });

  test("hanging up while the microphone prompt is open stays a hang-up (web review of #1640)", async () => {
    let grant!: () => void;
    audio.prepare = () => new Promise<void>((resolve) => (grant = resolve)).then(() => {
      throw new Error("this call's audio has ended"); // what the real audio does once stopped
    });
    const c = new CallClient(deps);
    const starting = c.start({ contact: "asia-woman" });
    c.end(); // Cancel while the browser asks for the microphone
    grant();
    await starting;
    expect(c.snapshot.phase).toBe("ended");
    expect(c.snapshot.ended?.reason).toBe("hung_up"); // never "the microphone could not start"
    expect(audio.stopped).toBe(true);
  });

  test("hanging up while the call is being admitted stays a hang-up", async () => {
    let fail!: (e: Error) => void;
    deps.admit = vi.fn(() => new Promise<never>((_, reject) => (fail = reject)));
    const c = new CallClient(deps);
    const starting = c.start({ contact: "asia-woman" });
    await vi.waitFor(() => expect(deps.admit).toHaveBeenCalled());
    c.end();
    fail(new Error("aborted"));
    await starting;
    expect(c.snapshot.ended?.reason).toBe("hung_up");
  });

  test("a socket that can't even open still ends the admitted call by id (#1640 review)", async () => {
    deps.openSocket = vi.fn(() => {
      throw new Error("blocked");
    });
    const c = await dial();
    expect(c.snapshot.ended?.reason).toBe("disconnected");
    expect(deps.hangUp).toHaveBeenCalledWith("call1"); // the server's one call slot frees now
  });

  test("a socket closed before the call connected ends the admitted call by id", async () => {
    const c = await dial();
    sock.drop(4403, "refused");
    expect(c.snapshot.phase).toBe("ended");
    expect(deps.hangUp).toHaveBeenCalledWith("call1");
  });

  test("a blocked microphone ends the call before anything is admitted", async () => {
    audio.fail = new DOMException("no", "NotAllowedError");
    const c = await dial();
    expect(deps.admit).not.toHaveBeenCalled();
    expect(c.snapshot.phase).toBe("ended");
    expect(c.snapshot.ended?.reason).toBe("mic_denied");
  });

  test("a refused admission keeps the server's reason and stops the mic", async () => {
    deps.admit = vi.fn(async () => {
      throw new Error("calls over Home Free are not available yet");
    });
    const c = await dial();
    expect(c.snapshot.ended).toEqual({
      reason: "refused",
      detail: "calls over Home Free are not available yet",
      endpoint: "",
    });
    expect(audio.stopped).toBe(true);
  });

  test("no contact (HQ Off) admits without one", async () => {
    await dial(null);
    expect(deps.admit).toHaveBeenCalledWith({ conversation_id: null });
  });
});

describe("during the call", () => {
  async function connected() {
    const c = await dial();
    sock.open();
    sock.msg({ t: "connected" });
    return c;
  }

  test("HQ's captions are queued, then spoken; an interrupt flushes audio and cuts the rest", async () => {
    const c = await connected();
    sock.msg({ t: "caption", who: "you", id: "u1", text: "How is api rebase?" });
    sock.msg({ t: "caption", who: "hq", id: "h1", text: "It finished.", kind: "answer" });
    sock.msg({ t: "caption", who: "hq", id: "h2", text: "Two tests fail.", kind: "answer" });
    expect(c.snapshot.captions.map((x) => x.status)).toEqual([undefined, "queued", "queued"]);
    sock.msg({ t: "speaking", on: true });
    expect(c.snapshot.captions[1].status).toBe("speaking");
    sock.msg({ t: "speaking", on: false });
    expect(c.snapshot.captions[1].status).toBe("spoken");
    sock.msg({ t: "speaking", on: true });
    sock.msg({ t: "interrupt" });
    expect(audio.flushes).toBe(1);
    expect(c.snapshot.captions[2].status).toBe("cut");
    expect(c.snapshot.hqSpeaking).toBe(false);
  });

  test("speech audio plays only while connected", async () => {
    await connected();
    sock.msg(new ArrayBuffer(8));
    expect(audio.played).toHaveLength(1);
  });

  test("mute tells the audio and the server", async () => {
    const c = await connected();
    c.setMuted(true);
    expect(audio.muted).toBe(true);
    expect(sock.json().at(-1)).toEqual({ t: "mute", on: true });
    expect(c.snapshot.muted).toBe(true);
  });

  test("turn messages bump the card read", async () => {
    const c = await connected();
    sock.msg({ t: "turn", turn: { turn_id: "t1", status: "done" } });
    expect(c.snapshot.turnSeq).toBe(1);
    expect(c.snapshot.lastTurnId).toBe("t1");
  });

  test("captions are bounded", async () => {
    const c = await connected();
    for (let i = 0; i < 100; i++) sock.msg({ t: "caption", who: "you", id: `u${i}`, text: "x" });
    expect(c.snapshot.captions.length).toBe(40);
  });
});

describe("ending", () => {
  test("hanging up says so on the socket, stops the audio and closes", async () => {
    const c = await dial();
    sock.open();
    sock.msg({ t: "connected" });
    c.end();
    expect(sock.json().at(-1)).toEqual({ t: "end" });
    expect(audio.stopped).toBe(true);
    expect(sock.closed).toBe(1000);
    expect(c.snapshot.ended?.reason).toBe("hung_up");
  });

  test("hanging up before the socket opened ends the admitted call by id", async () => {
    const c = await dial();
    c.end();
    expect(deps.hangUp).toHaveBeenCalledWith("call1");
  });

  test("the server's ended names the endpoint that failed", async () => {
    const c = await dial();
    sock.open();
    sock.msg({ t: "connected" });
    sock.msg({ t: "ended", reason: "tts_failed", detail: "gone", endpoint: "tts" });
    expect(c.snapshot.ended).toEqual({ reason: "tts_failed", detail: "gone", endpoint: "tts" });
    expect(audio.stopped).toBe(true);
    expect(endedText(c.snapshot.ended!, { stt: "a:1", tts: "gpu-1.lan:8880" })).toBe(
      "gpu-1.lan:8880 (text-to-speech) stopped answering.",
    );
  });

  test("a dropped socket ends the call and nothing reconnects", async () => {
    const c = await dial();
    sock.open();
    sock.msg({ t: "connected" });
    sock.drop();
    expect(c.snapshot.ended?.reason).toBe("disconnected");
    expect(deps.openSocket).toHaveBeenCalledTimes(1);
    expect(audio.stopped).toBe(true);
  });

  test("the Home Free refusal code reads as such", async () => {
    const c = await dial();
    sock.drop(4409, "not over Home Free");
    expect(c.snapshot.ended?.reason).toBe("home_free");
  });

  test("messages after the end are ignored, and reset returns to idle", async () => {
    const c = await dial();
    sock.open();
    sock.msg({ t: "ended", reason: "idle" });
    sock.msg({ t: "caption", who: "hq", id: "late", text: "late" });
    expect(c.snapshot.captions).toHaveLength(0);
    c.reset();
    expect(c.snapshot.phase).toBe("idle");
  });
});

describe("spoken confirmation (#1397 P2)", () => {
  async function connected() {
    const c = await dial();
    sock.open();
    sock.msg({ t: "connected" });
    return c;
  }

  test("said puts a marker behind the queued speech; played goes back only when it is reached", async () => {
    await connected();
    sock.msg(new ArrayBuffer(8));
    sock.msg({ t: "said", id: "s1" });
    expect(audio.marks.map((m) => m.id)).toEqual(["s1"]);
    expect(sock.json().some((m) => m.t === "played")).toBe(false);
    audio.marks[0].onPlayed("s1");
    expect(sock.json().at(-1)).toEqual({ t: "played", id: "s1" });
  });

  test("no marker before connected, and no ack once the call ended", async () => {
    const c = await dial();
    sock.open();
    sock.msg({ t: "said", id: "early" });
    expect(audio.marks).toHaveLength(0);
    sock.msg({ t: "connected" });
    sock.msg({ t: "said", id: "s1" });
    const sent = sock.sent.length;
    c.end();
    audio.marks[0].onPlayed("s1");
    expect(sock.sent.slice(sent).map((x) => JSON.parse(x as string).t)).toEqual(["end"]);
  });

  test("a challenge names its cards and its window; [] clears it", async () => {
    const c = await connected();
    sock.msg({ t: "challenge", cards: ["p1", "p2"], expires_s: 20 });
    expect(c.snapshot.challenge).toEqual({ cards: ["p1", "p2"], expiresAt: 21_000 });
    sock.msg({ t: "challenge", cards: [] });
    expect(c.snapshot.challenge).toBeNull();
  });

  test("a batch challenge says so, and an unknown outcome is kept apart (#2389)", async () => {
    const c = await connected();
    sock.msg({ t: "challenge", cards: ["p1", "p2"], expires_s: 20, batch: true, turn: "t9" });
    expect(c.snapshot.challenge).toEqual({ cards: ["p1", "p2"], expiresAt: 21_000, batch: true, turn: "t9" });
    sock.msg({ t: "settled", card: "p2", ok: false, status: 0, unknown: true });
    expect(c.snapshot.settled.p2).toEqual({ ok: false, status: 0, unknown: true });
  });

  test("settled records the route's answer, then the end state after a 202, and re-reads the cards", async () => {
    const c = await connected();
    sock.msg({ t: "settled", card: "p1", ok: true, status: 202 });
    expect(c.snapshot.settled.p1).toEqual({ ok: true, status: 202 });
    expect(c.snapshot.cardSeq).toBe(1);
    sock.msg({ t: "settled", card: "p1", final: "started" });
    expect(c.snapshot.settled.p1).toEqual({ ok: true, status: 202, final: "started" });
    expect(c.snapshot.cardSeq).toBe(2);
  });

  test("a tap on a card says card_decided and closes its spoken window", async () => {
    const c = await connected();
    sock.msg({ t: "challenge", cards: ["p1"], expires_s: 20 });
    c.cardDecided("p1");
    expect(sock.json().at(-1)).toEqual({ t: "card_decided", id: "p1" });
    expect(c.snapshot.challenge).toBeNull();
  });

  test("What needs me? asks the server, only while connected", async () => {
    const c = await dial();
    sock.open();
    c.askNeedsYou();
    expect(sock.json().some((m) => m.t === "needs_you")).toBe(false);
    sock.msg({ t: "connected" });
    c.askNeedsYou();
    expect(sock.json().at(-1)).toEqual({ t: "needs_you" });
  });

  test("an ended call drops its challenge", async () => {
    const c = await connected();
    sock.msg({ t: "challenge", cards: ["p1"], expires_s: 20 });
    sock.drop();
    expect(c.snapshot.challenge).toBeNull();
  });
});

test("the live region says the phase, not the captions", async () => {
  const c = await dial();
  expect(phaseAnnouncement(c.snapshot, "General Hana Seo")).toBe("Calling HQ, General Hana Seo.");
  sock.open();
  sock.msg({ t: "connected" });
  sock.msg({ t: "caption", who: "hq", id: "h", text: "anything" });
  expect(phaseAnnouncement(c.snapshot, "General Hana Seo")).toBe("Connected to HQ, General Hana Seo.");
});

test("HQ ending the call and no answer are ends the operator chose, not drops (#1668)", () => {
  const hosts = { stt: "", tts: "" };
  expect(endedText({ reason: "hq_ended", detail: "", endpoint: "" }, hosts)).toBe("HQ ended the call.");
  expect(endedText({ reason: "no_answer", detail: "", endpoint: "" }, hosts)).toBe("No answer — the call ended.");
  expect(normalEnd("hung_up")).toBe(true);
  expect(normalEnd("hq_ended")).toBe(true);
  expect(normalEnd("no_answer")).toBe(true);
  expect(normalEnd("tts_failed")).toBe(false);
  expect(normalEnd("worker_failed")).toBe(false);
});

describe("the running turn and its Stop (#2076)", () => {
  test("progress opens the working band with the step and the steps done; the turn's end closes it", async () => {
    const c = await dial();
    sock.open();
    sock.msg({ t: "connected" });
    expect(c.snapshot.work).toBeNull();
    sock.msg({ t: "state", state: "thinking" });
    sock.msg({ t: "progress", step: "thinking", steps: 0 });
    expect(c.snapshot.work).toEqual({ step: "thinking", steps: 0, since: 1_000, stopping: false });
    sock.msg({ t: "progress", step: "session_status", steps: 6 });
    expect(c.snapshot.work).toMatchObject({ step: "session_status", steps: 6, since: 1_000 });
    // HQ saying a status line does not close the band: the turn is still running.
    sock.msg({ t: "state", state: "speaking" });
    expect(c.snapshot.work).not.toBeNull();
    // An older server sends no count: the last one known stays.
    sock.msg({ t: "progress", step: "list_sessions" });
    expect(c.snapshot.work?.steps).toBe(6);
    sock.msg({ t: "turn", turn: { turn_id: "t1", status: "done" } });
    expect(c.snapshot.work).toBeNull();
  });

  test("Stop asks the server to stop the turn — never to end the call", async () => {
    const c = await dial();
    sock.open();
    sock.msg({ t: "connected" });
    c.stopTurn(); // nothing running: nothing is sent
    expect(sock.json().some((m) => m.t === "stop")).toBe(false);
    sock.msg({ t: "progress", step: "session_status", steps: 2 });
    c.stopTurn();
    expect(sock.json().filter((m) => m.t === "stop")).toHaveLength(1);
    expect(sock.json().some((m) => m.t === "end")).toBe(false);
    expect(c.snapshot.work?.stopping).toBe(true);
    expect(c.snapshot.phase).toBe("connected");
    sock.msg({ t: "turn", turn: { turn_id: "t1", status: "stopped" } });
    expect(c.snapshot.work).toBeNull();
    expect(c.snapshot.phase).toBe("connected");
  });
});

describe("a call to a session a peer shares (#2518 P4)", () => {
  const party = {
    key: "peer:m5tr2kxwq7ahd3ny6bpev4czj2osu7fl/codex-api:0d0f6a52-1111-4222-8333-444455556666",
    title: "Tune the render queue",
    engine: "Codex",
    project: "gpu-box",
    voice: "sol",
    voice_shared: false,
    bypass: false,
    remote: true,
  };

  test("there is no HQ on it, from the admission on and after a re-description", async () => {
    deps.admit = vi.fn(async () => ({ id: "call1", conversation_id: "c".repeat(32), party }));
    const c = new CallClient(deps);
    await c.start({ contact: null, party: party.key });
    expect(c.snapshot.party).toEqual(party);
    expect(c.snapshot.hqReachable).toBe(false);
    sock.open();
    sock.msg({ t: "connected" });
    sock.msg({ t: "party", party: { ...party, voice: "atlas" }, hq: true, update: true });
    expect(c.snapshot.party?.voice).toBe("atlas");
    expect(c.snapshot.hqReachable).toBe(false);
  });

  test("the share ending says why the call ended", () => {
    const hosts = { stt: "", tts: "" };
    expect(endedText({ reason: "share_ended", detail: "", endpoint: "" }, hosts)).toBe(
      "The session isn't shared with you for sending any more, so the call ended.",
    );
  });
});

describe("a call to an API session (#2341)", () => {
  const party = {
    key: "claude-api:11111111-2222-4333-8444-555555555555",
    title: "docs-refresh",
    engine: "Claude",
    project: "agent-sessions",
    voice: "sol",
    voice_shared: false,
    bypass: true,
  };

  test("admits with the party and shows it from the admission on", async () => {
    deps.admit = vi.fn(async () => ({ id: "call1", conversation_id: "c".repeat(32), party }));
    const c = new CallClient(deps);
    await c.start({ contact: "asia-woman", party: party.key });
    expect(deps.admit).toHaveBeenCalledWith({
      contact: "asia-woman",
      conversation_id: null,
      party: party.key,
    });
    expect(c.snapshot.party).toEqual(party);
    expect(phaseAnnouncement(c.snapshot, "General Tanaka")).toBe("Calling docs-refresh.");
  });

  test("the session's lines are captions that play like HQ's; a party change clears the work band", async () => {
    deps.admit = vi.fn(async () => ({ id: "call1", conversation_id: "c".repeat(32), party }));
    const c = new CallClient(deps);
    await c.start({ contact: null, party: party.key });
    sock.open();
    sock.msg({ t: "connected" });
    sock.msg({ t: "caption", who: "session", id: "s1", text: "Both pass now." });
    expect(c.snapshot.captions.at(-1)).toMatchObject({ who: "session", status: "queued" });
    sock.msg({ t: "speaking", on: true });
    expect(c.snapshot.captions.at(-1)?.status).toBe("speaking");
    sock.msg({ t: "progress", step: "Running a command.", steps: 1 });
    expect(c.snapshot.work?.step).toBe("Running a command.");
    sock.msg({ t: "leg_turn", state: "completed" });
    expect(c.snapshot.work).toBeNull();
    sock.msg({ t: "progress", step: "Reading files.", steps: 2 });
    sock.msg({ t: "party", party: null, hq: true });
    expect(c.snapshot.party).toBeNull();
    expect(c.snapshot.work).toBeNull();
    expect(c.snapshot.requestedParty).toBeNull();
  });

  test("a session turn with no tool yet has Stop: the work-start opens the band (review 9031 P2)", async () => {
    deps.admit = vi.fn(async () => ({ id: "call1", conversation_id: "c".repeat(32), party }));
    const c = new CallClient(deps);
    await c.start({ contact: null, party: party.key });
    sock.open();
    sock.msg({ t: "connected" });
    sock.msg({ t: "state", state: "thinking" });
    sock.msg({ t: "progress", step: "Working on it." }); // the server's work-start: no tools yet
    expect(c.snapshot.work).toMatchObject({ step: "Working on it.", steps: 0, stopping: false });
    c.stopTurn();
    expect(sock.json().filter((m) => m.t === "stop")).toHaveLength(1);
    expect(c.snapshot.work?.stopping).toBe(true);
    sock.msg({ t: "leg_turn", state: "interrupted" });
    expect(c.snapshot.work).toBeNull();
  });

  test("a voice pick mid-turn keeps the band and Stop; a real switch still clears them (review 9091)", async () => {
    deps.admit = vi.fn(async () => ({ id: "call1", conversation_id: "c".repeat(32), party }));
    const c = new CallClient(deps);
    await c.start({ contact: null, party: party.key });
    sock.open();
    sock.msg({ t: "connected" });
    sock.msg({ t: "party", party, hq: true });
    sock.msg({ t: "state", state: "thinking" });
    sock.msg({ t: "progress", step: "Working on it." }); // a tool-free turn
    // `set_voice`: the same session, its new voice, marked an update.
    sock.msg({ t: "party", party: { ...party, voice: "nova" }, hq: true, update: true });
    expect(c.snapshot.party?.voice).toBe("nova");
    expect(c.snapshot.work).toMatchObject({ step: "Working on it." });
    c.stopTurn();
    expect(sock.json().filter((m) => m.t === "stop")).toHaveLength(1);
    // An update naming ANOTHER party is no update: treated as the switch it is.
    sock.msg({ t: "party", party: { ...party, key: "codex-api:other" }, hq: true, update: true });
    expect(c.snapshot.work).toBeNull();
    sock.msg({ t: "progress", step: "Working on it." });
    sock.msg({ t: "party", party: null, hq: true });
    expect(c.snapshot.work).toBeNull();
  });

  test("Back to HQ is one message on a session leg, and nothing on HQ's", async () => {
    deps.admit = vi.fn(async () => ({ id: "call1", conversation_id: "c".repeat(32), party }));
    const c = new CallClient(deps);
    await c.start({ contact: null, party: party.key });
    sock.open();
    sock.msg({ t: "connected" });
    c.backToHq();
    expect(sock.json().filter((m) => m.t === "back")).toHaveLength(1);
    sock.msg({ t: "party", party: null });
    c.backToHq();
    expect(sock.json().filter((m) => m.t === "back")).toHaveLength(1);
  });

  test("a session that can't take calls ends with its fixed line, and Call again keeps the party", async () => {
    deps.admit = vi.fn(async () => {
      throw Object.assign(new Error("docs-refresh can't take calls right now."), {
        record: { code: "unavailable", detail: "docs-refresh can't take calls right now." },
      });
    });
    const c = new CallClient(deps);
    await c.start({ contact: null, party: party.key });
    expect(c.snapshot.ended?.reason).toBe("unavailable");
    expect(endedText(c.snapshot.ended!, { stt: "", tts: "" })).toBe(
      "docs-refresh can't take calls right now.",
    );
    expect(c.snapshot.requestedParty).toBe(party.key);
    expect(normalEnd("unavailable")).toBe(false);
  });
});
