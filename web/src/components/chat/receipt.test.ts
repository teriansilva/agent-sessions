import { expect, test } from "vitest";
import {
  type Reader,
  chatReceipt,
  otherReaders,
  outboxReceipt,
  readerRows,
  remoteReceipt,
  roomReceipt,
  turnReceipt,
  visitorReceipt,
} from "./receipt";

test.each([
  ["queued", "sent"],
  ["delivering", "sent"],
  ["delivered", "delivered"],
  ["running", "read"],
  ["awaiting_approval", "read"],
  ["completed", "read"],
  ["failed", "sent"],
  ["interrupted", "sent"],
  ["uncertain", "unknown"],
  ["unavailable", "unknown"],
  ["something new", "unknown"],
])("a turn that is %s reads %s", (state, want) => {
  expect(turnReceipt({ state, reply: null, tools: [] })).toBe(want);
});

test("a turn that ended badly was read only when the agent did something with it", () => {
  expect(turnReceipt({ state: "failed", reply: "I tried" })).toBe("read");
  expect(turnReceipt({ state: "interrupted", reply: null, tools: [{}] })).toBe("read");
});

test("proven not sent wins over the state; waiting behind the agent's own turn is not read", () => {
  expect(turnReceipt({ state: "failed", not_sent: { code: "worker_ended" } })).toBe("failed");
  expect(turnReceipt({ state: "running" }, true)).toBe("delivered");
});

test("a message in this browser", () => {
  expect(outboxReceipt({ phase: "waiting", recorded: false })).toBe("pending");
  expect(outboxReceipt({ phase: "sending", recorded: false })).toBe("pending");
  expect(outboxReceipt({ phase: "sending", recorded: true })).toBe("sent");
  expect(outboxReceipt({ phase: "refused", recorded: false })).toBe("failed");
  expect(outboxReceipt({ phase: "unknown", recorded: false })).toBe("unknown");
});

test("a message to a paired instance", () => {
  expect(["sending", "sent", "queued", "not_sent", "unconfirmed", "new"].map(remoteReceipt)).toEqual([
    "pending", "sent", "sent", "failed", "unknown", "unknown",
  ]);
});

test("a room message: every addressed bot, some, none, and other people", () => {
  expect(roomReceipt([], false)).toBe("sent");
  expect(roomReceipt([], true)).toBe("sent");
  expect(roomReceipt(["pending", "queued"], false)).toBe("sent");
  expect(roomReceipt(["sent", "queued"], false)).toBe("delivered");
  expect(roomReceipt(["answered", "not_sent"], false)).toBe("delivered");
  expect(roomReceipt(["answered", "working"], false)).toBe("read");
  expect(roomReceipt(["answered"], true)).toBe("delivered");
  // A bot that failed or lost track proves nothing, and the message is still in the room.
  expect(roomReceipt(["failed"], false)).toBe("sent");
  expect(roomReceipt(["uncertain"], false)).toBe("sent");
});

test("a message to an HTTP chat agent is picked up only once the endpoint did something", () => {
  expect(chatReceipt({ status: "pending", reply: null, tools: [] })).toBe("sent");
  expect(chatReceipt({ status: "pending", tools: [{}] })).toBe("read");
  expect(chatReceipt({ status: "pending", proposals: [{}] })).toBe("read");
  expect(chatReceipt({ status: "awaiting_approval" })).toBe("read");
  expect(chatReceipt({ status: "done", reply: null })).toBe("read");
  expect(chatReceipt({ status: "failed", reply: null })).toBe("sent");
  expect(chatReceipt({ status: "failed", tools: [{}] })).toBe("read");
  expect(chatReceipt({ status: "brand_new", reply: "x" })).toBe("unknown");
});

const reader = (over: Partial<Reader>): Reader => ({
  id: "p1", kind: "peer", name: "Jana", seq: 0, at: null, from: 1, left: false, ...over,
});

test("a room message, once it is known who read it", () => {
  const read = reader({ seq: 5 });
  const not = reader({ id: "p2", name: "Tom", seq: 4 });
  expect(roomReceipt([], true, 5, [read])).toBe("read");
  expect(roomReceipt([], true, 5, [read, not])).toBe("delivered");
  expect(roomReceipt([], true, 5, [not])).toBe("sent");
  expect(roomReceipt(["answered"], true, 5, [read])).toBe("read");
  expect(roomReceipt(["queued"], true, 5, [read])).toBe("delivered");
  // A bot that failed before it started has not read it.
  expect(roomReceipt(["answered", "not_sent"], true, 5, [read])).toBe("delivered");
  // Someone whose build can't tell keeps it from "everyone".
  expect(roomReceipt([], true, 5, [read, reader({ id: "p3", seq: null })])).toBe("delivered");
  // Someone who can't read this message, or left, is not waited for.
  expect(roomReceipt([], true, 5, [read, reader({ id: "p3", from: 6 })])).toBe("read");
  expect(roomReceipt([], true, 5, [read, { ...not, left: true }])).toBe("read");
  // A visitor counts as a reader, but nobody waits for one, and alone they are not "everyone".
  const guest = reader({ id: "v", kind: "visitor", name: "Lea", seq: 5 });
  expect(roomReceipt([], true, 5, [read, { ...guest, seq: 0 }])).toBe("read");
  expect(roomReceipt([], true, 5, [guest])).toBe("delivered");
  // Nobody else here and no bot asked: it is just in the room.
  expect(roomReceipt([], false, 5, [])).toBe("sent");
});

test("the reader list: who read, who did not, who can't tell, who left", () => {
  const rows = readerRows(
    5,
    [
      reader({ seq: 5, at: 100 }),
      reader({ id: "p2", name: "Tom", seq: 9, at: 200 }),
      reader({ id: "p3", name: "Ann", seq: 1 }),
      reader({ id: "p4", name: "Old", seq: null }),
      reader({ id: "p5", name: "Gone", seq: 6, left: true }),
      reader({ id: "p6", name: "Gone too", seq: 2, left: true }),
      reader({ id: "p7", name: "Later", from: 6 }),
      reader({ id: "v1", kind: "visitor", name: "Lea", seq: 5 }),
      reader({ id: "v2", kind: "visitor", name: "Max", seq: 1 }),
    ],
    [{ key: "d", name: "pixel", state: "answered" }, { key: "e", name: "scout", state: "not_sent" }],
    (r) => r.name ?? "Host",
  );
  expect(rows.map((r) => [r.name, r.state, r.note, r.at])).toEqual([
    ["Jana", "read", "read", 100],
    ["Tom", "read", "read", null], // the time is of a later message
    ["Ann", "sent", "none", null],
    ["Old", "unknown", "unknown", null],
    ["Gone", "read", "left", null],
    ["Lea", "read", "read", null],
    ["pixel", "read", "answered", null],
    ["scout", "sent", "not_sent", null],
  ]);
});

test("a visitor's own message: the host, their bots, and never a claim about people they can't see", () => {
  const reads = (seq: number, bots: { seq: number; started: number; of: number }[] = [], bots_from = 0) => ({
    tag: "t", more: 0, people: [reader({ id: "host", kind: "host", seq })], bots, bots_from,
  });
  expect(visitorReceipt(5, null, false)).toBe("sent");
  expect(visitorReceipt(5, reads(4), false)).toBe("sent");
  expect(visitorReceipt(5, reads(5), false)).toBe("read");
  expect(visitorReceipt(5, reads(5), true)).toBe("delivered");
  expect(visitorReceipt(5, reads(5, [{ seq: 5, started: 1, of: 2 }]), false)).toBe("delivered");
  expect(visitorReceipt(5, reads(5, [{ seq: 5, started: 2, of: 2 }]), false)).toBe("read");
  expect(visitorReceipt(5, reads(0, [{ seq: 5, started: 1, of: 1 }]), false)).toBe("delivered");
  // An old message whose bots are no longer listed.
  expect(visitorReceipt(5, reads(9, [], 6), false)).toBe("delivered");
});

test("whoever wrote a message is no reader of it; a turn without an author is the owner's", () => {
  const people = [
    reader({ id: "host", kind: "host", name: null }),
    reader({ id: "a", kind: "visitor", name: "Alex" }),
    reader({ id: "b", kind: "peer", name: "Alex" }),
  ];
  const ids = (author: Parameters<typeof otherReaders>[1]) => otherReaders(people, author).map((r) => r.id);
  expect(ids(null)).toEqual(["a", "b"]);
  expect(ids({ via: "public_link", name: "Alex" })).toEqual(["host", "b"]);
  expect(ids({ via: "peer", name: "Alex" })).toEqual(["host", "a"]);
  expect(ids({ via: "unknown", name: null })).toEqual(["a", "b"]);
});
