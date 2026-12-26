/** The peer room's pure model (#2594): the outbox's storage, merging by number and by mark. */
import { beforeEach, expect, test } from "vitest";

import type { RemoteRoomDispatch } from "../../types/rooms";
import {
  mergeRemoteDispatches,
  mergeRemoteMessages,
  newMessageKey,
  readOutbox,
  remoteDispatchLine,
  writeOutbox,
} from "./peerRoomModel";

beforeEach(() => window.sessionStorage.clear());

test("a message key is 32 hex characters and new each time", () => {
  const a = newMessageKey();
  expect(a).toMatch(/^[0-9a-f]{32}$/);
  expect(newMessageKey()).not.toBe(a);
});

test("the outbox round-trips; a sending entry reads back unconfirmed; junk is dropped", () => {
  writeOutbox("p", "r", [
    { key: "k".repeat(16), text: "t", to: [], toNames: [], ts: 1, state: "sending" },
  ]);
  expect(readOutbox("p", "r")).toEqual([
    { key: "k".repeat(16), text: "t", to: [], toNames: [], ts: 1, state: "unconfirmed" },
  ]);
  window.sessionStorage.setItem("rooms.outbox.p.r", JSON.stringify([{ key: "x" }, 5]));
  expect(readOutbox("p", "r")).toEqual([]);
  window.sessionStorage.setItem("rooms.outbox.p.r", "{not json");
  expect(readOutbox("p", "r")).toEqual([]);
  writeOutbox("p", "r", []);
  expect(window.sessionStorage.getItem("rooms.outbox.p.r")).toBeNull();
});

test("messages merge by number, in order", () => {
  const m = (seq: number, text = "") => ({
    seq,
    ts: seq,
    author: { kind: "host" as const, name: null, mine: false },
    text,
    to: [],
    files: [],
    reply: false,
  });
  const out = mergeRemoteMessages([m(3), m(1)], [m(2), m(3, "again")]);
  expect(out.map((x) => [x.seq, x.text])).toEqual([
    [1, ""],
    [2, ""],
    [3, "again"],
  ]);
});

test("a dispatch change with a lower mark never wins", () => {
  const d = (state: RemoteRoomDispatch["state"], mark: number): RemoteRoomDispatch => ({
    seq: 4,
    bot: "1".repeat(16),
    state,
    reply_seq: null,
    mark,
  });
  let have = mergeRemoteDispatches({}, [d("answered", 9)]);
  have = mergeRemoteDispatches(have, [d("working", 3)]);
  expect(Object.values(have).map((x) => x.state)).toEqual(["answered"]);
  expect(remoteDispatchLine("answered")).toBeNull();
  expect(remoteDispatchLine("not_sent")?.label).toBe("Not sent");
});
