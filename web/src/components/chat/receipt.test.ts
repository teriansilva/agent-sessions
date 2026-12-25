import { expect, test } from "vitest";
import { chatReceipt, outboxReceipt, remoteReceipt, roomReceipt, turnReceipt } from "./receipt";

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
