import { expect, test } from "vitest";

import { isPeerRoomId, roomLink } from "./roomLink";

const RID = "0123456789abcdef0123456789abcdef";
// A real peer id: lowercase base32 (federation/identity.peer_id), never hex. "a".repeat(32)
// passes a hex check too, which hid #2527's wrong pattern.
const PEER = "id3mzf6b6e53lnobgrpbehb4mddxdhd6";

test("a room hosted here opens at /rooms/<id>", () => {
  expect(roomLink(RID)).toBe(`/rooms/${RID}`);
  expect(isPeerRoomId(RID)).toBe(false);
});

test("a room on a paired instance opens as that host's room", () => {
  expect(roomLink(`peer/${PEER}/${RID}`)).toBe(`/rooms/peer/${PEER}/${RID}`);
  expect(isPeerRoomId(`peer/${PEER}/${RID}`)).toBe(true);
});

test("anything else leads nowhere", () => {
  const bad = [
    null,
    undefined,
    "",
    "peer",
    `peer/${PEER}`,
    `peer/x/${RID}`,
    `peer/${PEER}/${RID}/x`,
    `../${RID}`,
    `peer/${PEER}/${RID.toUpperCase()}`,
    // A hex string is no peer id (base32 has no 0, 1, 8 or 9).
    `peer/${RID}/${RID}`,
  ];
  for (const id of bad) expect(roomLink(id)).toBeNull();
});
