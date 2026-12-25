/** A paired instance's own bots in a room (#2597): the host's view of them and the owner's. */
import { expect, test } from "vitest";

import type {
  PeerBot,
  PeerBotTurn,
  PeerBotsRead,
  RemoteRoomMember,
  RemoteRoomMessage,
  Room,
  RoomDispatch,
  RoomMember,
} from "../../types/rooms";
import {
  addMyBot,
  addressableBots,
  myBotLine,
  myBotTurnLine,
  remoteAuthor,
  remoteMemberLine,
} from "./peerRoomModel";
import {
  addressable,
  dispatchLine,
  instanceOf,
  nickProblem,
  peerBotLine,
  peerBots,
  peerLine,
} from "./roomModel";

const member = (over: Partial<RoomMember>): RoomMember =>
  ({ id: "m", kind: "bot", nickname: "x", joined: 1, left: null, ...over }) as RoomMember;
const PEER = member({
  id: "m-peer",
  kind: "peer",
  nickname: "Stephan's lab",
  peer_name: "Stephan's lab",
  access: { state: "live", expires_at: 100, bots: 3 },
});
const SCOUT = member({
  id: "m-scout",
  kind: "peer_bot",
  nickname: "scout",
  owner: "m-peer",
  answers_to: "everyone",
});
const QUIET = member({
  id: "m-quiet",
  kind: "peer_bot",
  nickname: "quiet",
  owner: "m-peer",
  answers_to: "only_me",
});
const room = (members: RoomMember[]) => ({ id: "r", members }) as unknown as Room;
const dispatch = (state: RoomDispatch["state"], over: Partial<RoomDispatch> = {}) =>
  ({ id: "d", seq: 1, target: "m-scout", state, reason: null, ...over }) as RoomDispatch;

// ── the host ──

test("the host addresses a peer's bot only when it answers everyone", () => {
  const r = room([PEER, SCOUT, QUIET]);
  expect(peerBots(r).map((m) => m.nickname)).toEqual(["scout", "quiet"]);
  expect(addressable(r).map((m) => m.nickname)).toEqual(["scout"]);
  expect(nickProblem("Scout", r)).toBe("@Scout is already in this room.");
});

test("a peer's bot is named by its owner's instance, in full", () => {
  const r = room([PEER, SCOUT]);
  expect(instanceOf(SCOUT, r)).toBe("Stephan's lab");
  expect(instanceOf(member({ owner: "gone" }), r)).toBe("a paired instance");
  expect(peerBotLine(SCOUT, "Stephan's lab", [])).toBe(
    "bot of Stephan's lab · runs there · answers everyone",
  );
  expect(peerBotLine(QUIET, "Stephan's lab", [dispatch("pending", { target: "m-quiet" })])).toBe(
    "waiting for Stephan's lab · bot of Stephan's lab · runs there · answers only its owner",
  );
  expect(peerLine(PEER, () => "Jan 11", 1)).toBe("peer · until Jan 11 · 1 of 3 bots");
  expect(peerLine({ ...PEER, access: { state: "live" } }, () => "", 0)).toBe("peer");
});

test("a message to a peer's bot waits for its instance and is never sent again from here", () => {
  expect(dispatchLine(dispatch("pending"), "scout", "Stephan's lab")).toMatchObject({
    label: "Waiting for Stephan's lab",
    text: "Waiting for Stephan's lab to take it · scout runs there.",
    action: null,
  });
  expect(dispatchLine(dispatch("not_sent", { reason: "busy" }), "scout", "Stephan's lab")?.action).toBeNull();
  // A bot of this instance still offers Send again.
  expect(dispatchLine(dispatch("not_sent", { reason: "busy" }), "pixel")?.action).toBe("send-again");
  expect(dispatchLine(dispatch("answered"), "scout", "Stephan's lab")).toBeNull();
});

// ── the owner (the receiving side) ──

const bot = (over: Partial<PeerBot> = {}): PeerBot => ({
  id: "b1",
  peer_id: "p",
  room_id: "r",
  nickname: "scout",
  engine: "claude-api",
  cwd: "/w",
  specialist: null,
  answers_to: "only_me",
  handle: "5".repeat(16),
  session_key: "claude-api:1",
  joined: 1,
  left: null,
  synced: true,
  ...over,
});
const read = (over: Partial<PeerBotsRead> = {}): PeerBotsRead => ({
  allowed: 3,
  host_needs_update: false,
  bots: [],
  turns: [],
  ...over,
});

test("Add my bot follows what the host allows", () => {
  expect(addMyBot(null, "Marcus' BattleLab").can).toBe(false);
  expect(addMyBot(read({ bots: [bot()] }), "H")).toEqual({ can: true, hint: "1 of 3 allowed", note: "" });
  expect(addMyBot(read({ allowed: 1, bots: [bot()] }), "H").can).toBe(false);
  // A bot that left no longer counts.
  expect(addMyBot(read({ allowed: 1, bots: [bot({ left: 2 })] }), "H").can).toBe(true);
  expect(addMyBot(read({ allowed: 0 }), "H").note).toBe(
    "H hasn't allowed bots from paired instances in this room. You can still read, write and address its bots.",
  );
  expect(addMyBot(read({ allowed: null, host_needs_update: true }), "H").note).toMatch(
    /^H needs an update/,
  );
  expect(addMyBot(read({ allowed: null }), "H")).toMatchObject({ can: false });
});

test("a refused answer says it was not posted; the newest turn wins", () => {
  const turn = (over: Partial<PeerBotTurn>): PeerBotTurn => ({
    dispatch: "d",
    bot: "b1",
    state: "answered",
    reason: null,
    reported: null,
    turn: null,
    created: 1,
    updated: 1,
    ...over,
  });
  expect(myBotTurnLine([], bot())).toBeNull();
  expect(
    myBotTurnLine(
      [turn({ updated: 5, reported: "refused", reason: "redaction could not run" }), turn({ updated: 2 })],
      bot(),
    ),
  ).toEqual({
    label: "Not posted",
    tone: "warn",
    text: "Its answer stays in @scout's session here; nothing was posted: redaction could not run",
  });
  expect(myBotTurnLine([turn({ state: "sent" }), turn({ bot: "other", updated: 9 })], bot())?.label).toBe(
    "Working",
  );
  // Finished here is not posted there: only the host's confirmation says "posted".
  expect(myBotTurnLine([turn({ reported: "answered" })], bot())?.text).toBe("Its answer was posted to the room.");
  expect(myBotTurnLine([turn({ reported: null })], bot())).toMatchObject({ label: "Posting", tone: "hud" });
  expect(myBotTurnLine([turn({ reported: "sent" })], bot())).toMatchObject({ label: "Posting" });
  expect(
    myBotTurnLine([turn({ reported: "sent", reason: "not posted yet: redaction could not run (RuntimeError)" })], bot()),
  ).toEqual({
    label: "Not posted yet",
    tone: "warn",
    text: "Its answer waits in its session here: not posted yet: redaction could not run (RuntimeError)",
  });
  expect(myBotLine(bot({ handle: null, answers_to: "everyone" }))).toBe(
    "joining the room · runs here · answers everyone",
  );
});

test("my own bot is mine, named, and always mine to address", () => {
  const mine: RemoteRoomMember = {
    handle: "5".repeat(16),
    kind: "bot",
    name: "scout",
    mine: true,
    answers_everyone: false,
  };
  const theirs: RemoteRoomMember = { handle: "6".repeat(16), kind: "bot", name: "quill", answers_everyone: false };
  expect(addressableBots([mine, theirs]).map((m) => m.name)).toEqual(["scout"]);
  expect(remoteMemberLine(mine)).toBe("your bot · runs here · answers only you");
  const msg = { author: { kind: "bot", name: "scout", mine: true } } as RemoteRoomMessage;
  expect(remoteAuthor(msg, "H")).toBe("scout");
  expect(remoteAuthor({ author: { kind: "peer", name: "S", mine: true } } as RemoteRoomMessage, "H")).toBe(
    "You",
  );
});
