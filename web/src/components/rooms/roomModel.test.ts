import { describe, expect, test } from "vitest";

import type { Room, RoomDispatch, RoomMember } from "../../types/rooms";
import {
  addressable,
  approvalsLine,
  botStatus,
  dispatchLine,
  dropMention,
  fileName,
  mentioned,
  recipients,
  sendLabel,
  addressedLine,
  botTone,
  backgroundCandidates,
  backgroundViews,
  liveViews,
  toolsLine,
  mentionAt,
  mergeDispatches,
  mergeMessages,
  replaceAt,
  settled,
  nickProblem,
  roomFacts,
  suggest,
} from "./roomModel";

const bot = (nickname: string, over: Partial<RoomMember> = {}): RoomMember => ({
  id: `m-${nickname}`,
  kind: "bot",
  nickname,
  joined: 1,
  left: null,
  session_key: `agent:${nickname}`,
  answers_to: "everyone",
  ...over,
});
const room = (members: RoomMember[], over: Partial<Room> = {}): Room => ({
  id: "r",
  title: "Checkout",
  created: 1,
  archived: null,
  last_seq: 0,
  last_message: null,
  members: [{ id: "me", kind: "operator", nickname: "You", joined: 1, left: null }, ...members],
  ...over,
});
const d = (over: Partial<RoomDispatch>): RoomDispatch => ({
  id: "d1",
  seq: 1,
  target: "m-pixel",
  state: "pending",
  recorded: false,
  turn_state: null,
  reason: null,
  reply_seq: null,
  created: 1,
  updated: 1,
  ...over,
});

describe("nicknames", () => {
  test.each([
    ["quill", null],
    ["", null],
    ["a b", "1 to 32"],
    ["-x", "1 to 32"],
    ["HQ", "reserved"],
    ["Pixel", "already in this room"],
  ])("%s", (nick, problem) => {
    const got = nickProblem(nick, room([bot("pixel")]));
    if (problem === null) expect(got).toBeNull();
    else expect(got).toContain(problem);
  });

  test("a bot that left frees its nickname", () => {
    expect(nickProblem("pixel", room([bot("pixel", { left: 5 })]))).toBeNull();
  });
});

test("only a bot with a session, still in the room, can be addressed", () => {
  const r = room([bot("pixel"), bot("new", { session_key: null }), bot("gone", { left: 3 })]);
  expect(addressable(r).map((m) => m.nickname)).toEqual(["pixel"]);
});

test("a room's facts line", () => {
  expect(roomFacts(room([]))).toBe("Only you · empty");
  expect(roomFacts(room([bot("a"), bot("b")], { last_message: 1000 }), 1120)).toBe(
    "You · 2 bots · last message 2 min ago",
  );
  expect(roomFacts(room([bot("a")], { last_message: 1000 }), 1010)).toBe(
    "You · 1 bot · last message just now",
  );
});

describe("what a message to a bot says", () => {
  test("answered says nothing: the answer is the bot's own message", () => {
    expect(dispatchLine(d({ state: "answered" }), "pixel")).toBeNull();
  });
  test.each([
    [{ state: "pending" }, "Sending", null],
    [{ state: "queued" }, "Queued", null],
    [{ state: "sent" }, "Working", null],
    [{ state: "sent", turn_state: "awaiting_approval" }, "Needs you", null],
    [{ state: "not_sent", reason: "the agent is signed out" }, "Not sent", "send-again"],
    [{ state: "not_sent", reason: "left" }, "Not sent", null],
    [{ state: "uncertain" }, "Uncertain", "check"],
    [{ state: "interrupted" }, "Stopped", null],
    [{ state: "failed" }, "Failed", null],
  ] as const)("%j → %s", (over, label, action) => {
    const line = dispatchLine(d(over as Partial<RoomDispatch>), "pixel");
    expect(line?.label).toBe(label);
    expect(line?.action).toBe(action);
    expect(line?.text).toContain("pixel");
  });
  test("a refusal shows the server's reason", () => {
    expect(dispatchLine(d({ state: "not_sent", reason: "the agent is signed out" }), "quill")?.text).toBe(
      "quill did not get this message: the agent is signed out",
    );
  });
});

test("a bot's status in the members panel", () => {
  const pixel = bot("pixel");
  expect(botStatus(bot("new", { session_key: null }), [])).toBe("Starting…");
  expect(botStatus(pixel, [])).toBe("Ready");
  expect(botStatus(pixel, [d({ state: "sent" })])).toBe("Working");
  expect(botStatus(pixel, [d({ state: "sent", turn_state: "awaiting_approval" })])).toBe(
    "Asks you before a tool",
  );
  expect(botStatus(pixel, [d({ state: "sent", target: "m-other" })])).toBe("Ready");
});

describe("mention completion", () => {
  test.each([
    ["@", 1, { start: 0, query: "" }],
    ["hi @pi", 6, { start: 3, query: "pi" }],
    ["hi @Pi", 6, { start: 3, query: "pi" }],
    ["mail@pixel", 10, null],
    ["@@pi", 4, null],
    ["hi @pi x", 8, null],
    ["hello", 5, null],
  ])("%s at %i", (text, caret, expected) => {
    expect(mentionAt(text, caret)).toEqual(expected);
  });

  test("picking a bot for the partial mention takes the partial out of the text", () => {
    expect(dropMention("hi @pi", 6)).toEqual({ text: "hi ", caret: 3 });
    expect(dropMention("hi @pi there", 6)).toEqual({ text: "hi there", caret: 3 });
    expect(dropMention("hello", 5)).toEqual({ text: "hello", caret: 5 });
  });
  test("suggestions are every bot, or those the partial starts", () => {
    const all = [bot("pixel"), bot("quill"), bot("Pilot")];
    expect(suggest(all, null).length).toBe(3);
    expect(suggest(all, "").length).toBe(3);
    expect(suggest(all, "pi").map((m) => m.nickname)).toEqual(["pixel", "Pilot"]);
    expect(suggest(all, "x")).toEqual([]);
  });
});

test("a poll merges by sequence number and by dispatch id, newest read wins", () => {
  const m = (seq: number, text = "t") => ({ seq, author: "me", text, ts: seq, dispatch: null });
  expect(mergeMessages([m(1), m(2)], [m(2, "again"), m(3)]).map((x) => [x.seq, x.text])).toEqual([
    [1, "t"],
    [2, "again"],
    [3, "t"],
  ]);
  const have = { d1: d({ state: "sent", updated: 5 }) };
  expect(mergeDispatches(have, [d({ state: "pending", updated: 4 })]).d1.state).toBe("sent");
  expect(mergeDispatches(have, [d({ state: "answered", updated: 6 })]).d1.state).toBe("answered");
});

test("an unfinished dispatch the server no longer lists has ended, reply on screen or not", () => {
  const have = { d1: d({ state: "sent" }), d2: d({ id: "d2", state: "answered" }) };
  expect(settled(have, [d({ state: "sent" })])).toEqual([]);
  expect(settled(have, []).map((x) => x.id)).toEqual(["d1"]);
});

test("one message's dispatches read again: ended rows replace ours, vanished rows go", () => {
  const have = {
    d1: d({ state: "sent", updated: 5 }),
    d2: d({ id: "d2", state: "sent", updated: 5 }),
    d3: d({ id: "d3", seq: 9, state: "sent", updated: 5 }),
  };
  const out = replaceAt(have, 1, [d({ state: "failed", updated: 6 })]);
  expect(out.d1.state).toBe("failed");
  expect(out.d2).toBeUndefined(); // its bot left: the server has no such row any more
  expect(out.d3.state).toBe("sent"); // another message's dispatch is not touched
  // A Send again that returned after this read was started is not undone by it.
  expect(replaceAt({ d1: d({ state: "pending", updated: 9 }) }, 1, [d({ state: "failed", updated: 6 })]).d1.state).toBe("pending");
});

test("how a bot treats tool requests is what its session says, and unknown is said", () => {
  const m = { id: "m", kind: "bot", nickname: "pixel", joined: 1, left: null } as const;
  expect(approvalsLine({ ...m, skip_approvals: true })).toBe("skips approvals");
  expect(approvalsLine({ ...m, skip_approvals: false })).toBe("asks you before tools");
  expect(approvalsLine({ ...m, skip_approvals: null })).toBe("approvals unknown");
  expect(approvalsLine(m)).toBe("asks you before tools");
});

describe("who a message goes to (#2547)", () => {
  const all = [bot("pixel"), bot("quill"), bot("Pilot")];
  test("a typed @nick names a bot whatever its case, each once, in the order typed", () => {
    expect(mentioned("@quill then @PIXEL and @quill again", all)).toEqual(["m-quill", "m-pixel"]);
    expect(mentioned("mail@pixel.example and @@pixel and @nobody", all)).toEqual([]);
  });
  test("a letter of any script before the @ makes it no mention, as on the server", () => {
    // Hermes on #2571: JavaScript's \w is ASCII only, Python's is not. "café@pixel" must not
    // promise a recipient the server will not dispatch to.
    expect(mentioned("café@pixel и@quill 名@Pilot", all)).toEqual([]);
    expect(mentioned("café @pixel", all)).toEqual(["m-pixel"]);
    expect(mentionAt("café@pi", 7)).toBeNull();
    expect(mentionAt("café @pi", 8)).toEqual({ start: 5, query: "pi" });
  });
  test("an upload's name keeps everything after its timestamp, a leading number included", () => {
    expect(fileName("20261208-101500-plan.pdf")).toBe("plan.pdf");
    expect(fileName("20261208-101500-123-plan.pdf")).toBe("123-plan.pdf");
  });
  test("the picked bots come first, then the ones the text names, each once", () => {
    expect(recipients(["m-quill"], "@pixel and @quill", all)).toEqual(["m-quill", "m-pixel"]);
  });
  test("a picked bot that can't be addressed any more is not counted", () => {
    expect(recipients(["m-gone", "m-pixel"], "", all)).toEqual(["m-pixel"]);
  });
  test("the send button says what will happen", () => {
    expect(sendLabel(0)).toBe("Post as a note");
    expect(sendLabel(1)).toBe("Send to 1 bot");
    expect(sendLabel(3)).toBe("Send to 3 bots");
  });
  test("a stored message says who it went to when its text does not", () => {
    const names = new Map(all.map((m) => [m.id, m]));
    const msg = { seq: 1, author: "me", ts: 1, dispatch: null };
    expect(addressedLine({ ...msg, text: "go", addressed: ["m-pixel", "m-quill"] }, names)).toBe(
      "to @pixel @quill",
    );
    expect(addressedLine({ ...msg, text: "@pixel go", addressed: ["m-pixel", "m-quill"] }, names)).toBe(
      "to @quill",
    );
    expect(addressedLine({ ...msg, text: "@pixel go", addressed: ["m-pixel"] }, names)).toBeNull();
    expect(addressedLine({ ...msg, text: "note", addressed: null }, names)).toBeNull();
    expect(addressedLine({ ...msg, text: "old row" }, names)).toBeNull();
  });
  test("the dot says what a bot is doing for this room", () => {
    expect(botTone(bot("pixel", { session_key: null }), [])).toBe("starting");
    expect(botTone(bot("pixel"), [])).toBe("ready");
    expect(botTone(bot("pixel"), [d({ state: "queued" })])).toBe("working");
    expect(botTone(bot("pixel"), [d({ state: "sent", turn_state: "awaiting_approval" })])).toBe(
      "needs",
    );
    expect(botTone(bot("pixel"), [d({ state: "sent", target: "m-quill" })])).toBe("ready");
  });
});

describe("which bots are shown live (#2547)", () => {
  const members = new Map(
    ["pixel", "quill", "ledger", "atlas"].map((n) => [`m-${n}`, bot(n)] as const),
  );
  test("one view per bot session: the turn it works on before one that waits", () => {
    const out = liveViews(
      [
        d({ id: "q", seq: 1, state: "queued", turn: "t-queued" }),
        d({ id: "s", seq: 2, state: "sent", turn: "t-sent" }),
      ],
      members,
    );
    expect([...out]).toEqual([["s", { key: "agent:pixel", turn: "t-sent" }]]);
  });
  test("at most three sessions, oldest message first; the rest keep their status line", () => {
    const open = ["pixel", "quill", "ledger", "atlas"].map((n, i) =>
      d({ id: `d${i}`, seq: 4 - i, target: `m-${n}`, state: "sent", turn: `t${i}` }),
    );
    expect([...liveViews(open, members).keys()]).toEqual(["d3", "d2", "d1"]);
    expect(liveViews(open, members, 1).size).toBe(1);
  });
  test("nothing to show for a message still on its way, not sent, or with no turn named", () => {
    const open = [
      d({ id: "a", state: "pending", turn: "t" }),
      d({ id: "b", state: "not_sent", turn: "t" }),
      d({ id: "c", state: "uncertain", turn: "t" }),
      d({ id: "e", state: "sent" }),
      d({ id: "f", state: "sent", turn: "t", target: "m-nobody" }),
    ];
    expect(liveViews(open, members).size).toBe(0);
  });
});

describe("background work after an answer (#2547)", () => {
  const members = new Map(
    ["pixel", "quill", "ledger", "atlas", "gone"].map(
      (n) => [`m-${n}`, bot(n, n === "gone" ? { left: 5 } : {})] as const,
    ),
  );
  const answer = (seq: number, nick: string, background = true) => ({
    seq,
    author: `m-${nick}`,
    text: "done",
    ts: seq,
    dispatch: `d${seq}`,
    tools: { count: 1, more: false, ...(background ? { background } : {}) },
  });
  const none = new Set<number>();
  test("only a bot's newest answer counts, never one per historical answer", () => {
    const messages = [answer(2, "pixel"), answer(4, "pixel", false), answer(6, "quill")];
    // pixel's newest answer left nothing running: its older one is history.
    expect(backgroundCandidates(messages, members, [], none)).toEqual([
      { seq: 6, key: "agent:quill" },
    ]);
  });
  test("released, working on a new message, gone or without a session: not watched", () => {
    const messages = [answer(2, "pixel"), answer(3, "quill"), answer(4, "gone"), answer(5, "atlas")];
    const open = [d({ target: "m-quill", state: "sent" })];
    expect(backgroundCandidates(messages, members, open, new Set([2]))).toEqual([
      { seq: 5, key: "agent:atlas" },
    ]);
    const noSession = new Map([["m-atlas", bot("atlas", { session_key: null })]]);
    expect(backgroundCandidates([answer(5, "atlas")], noSession, [], none)).toEqual([]);
  });
  test("a later message that was refused or is not delivered yet does not end the watching", () => {
    // Hermes on #2577: a refused message stays open for Send again. No turn of it runs in the
    // session, so nothing else would show the watcher that is still running.
    const messages = [answer(2, "pixel")];
    for (const state of ["not_sent", "uncertain", "pending"] as const)
      expect(
        backgroundCandidates(messages, members, [d({ target: "m-pixel", state })], none),
      ).toEqual([{ seq: 2, key: "agent:pixel" }]);
    for (const state of ["sent", "queued"] as const)
      expect(
        backgroundCandidates(messages, members, [d({ target: "m-pixel", state })], none),
      ).toEqual([]);
  });
  test("live turns win the slots; the rest wait, oldest answer first", () => {
    const cands = backgroundCandidates(
      [answer(2, "pixel"), answer(3, "quill"), answer(4, "ledger"), answer(5, "atlas")],
      members,
      [],
      none,
    );
    const free = backgroundViews(cands, new Map());
    expect([...free.watched.keys()]).toEqual([2, 3, 4]);
    expect([...free.waiting]).toEqual([5]);
    const live = new Map([
      ["dA", { key: "agent:other-1", turn: "t" }],
      ["dB", { key: "agent:other-2", turn: "t" }],
    ]);
    const shared = backgroundViews(cands, live);
    expect([...shared.watched.keys()]).toEqual([2]);
    expect([...shared.waiting]).toEqual([3, 4, 5]);
    // A session a live turn already reads needs no second reader and takes no extra slot.
    const own = backgroundViews(cands, new Map([["dA", { key: "agent:pixel", turn: "t" }]]));
    expect([...own.watched.keys()]).toEqual([3, 4]);
    expect([...own.waiting]).toEqual([5]);
  });
});

test("a bot's answer says how many commands and tools its turn ran", () => {
  const m = { seq: 2, author: "m-pixel", text: "done", ts: 1, dispatch: "d1" };
  expect(toolsLine({ ...m, tools: { count: 12, more: false } })).toBe("12 commands & tools");
  expect(toolsLine({ ...m, tools: { count: 40, more: true } })).toBe("Latest 40 commands & tools");
  expect(toolsLine({ ...m, tools: null })).toBeNull();
  expect(toolsLine(m)).toBeNull();
});
