import { expect, test } from "vitest";

import { isPeerRoomId, roomLink } from "./roomLink";

const RID = "0123456789abcdef0123456789abcdef";
const PEER = "a".repeat(32);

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
  ];
  for (const id of bad) expect(roomLink(id)).toBeNull();
});
