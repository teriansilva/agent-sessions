import { describe, expect, test } from "vitest";

import type { Room, RoomDispatch, RoomMember } from "../../types/rooms";
import {
  addressable,
  approvalsLine,
  botStatus,
  dispatchLine,
  insertMention,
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

  test("completing the partial mention replaces it", () => {
    expect(insertMention("hi @pi", 6, "pixel")).toEqual({ text: "hi @pixel ", caret: 10 });
    expect(insertMention("hi @pi there", 6, "pixel")).toEqual({
      text: "hi @pixel there",
      caret: 10,
    });
  });
  test("with no partial it is inserted at the caret, spaced", () => {
    expect(insertMention("", 0, "pixel")).toEqual({ text: "@pixel ", caret: 7 });
    expect(insertMention("look", 4, "pixel")).toEqual({ text: "look @pixel ", caret: 12 });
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
