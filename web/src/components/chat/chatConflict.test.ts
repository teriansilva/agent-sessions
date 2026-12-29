/** The chat pane reads a 409 by its code (#2942), in any language; an older server sends none,
 *  and then its English words decide, for one release. */
import { expect, test } from "vitest";
import { chatConflict } from "./chatConflict";

test("by code, whatever the words", () => {
  expect(chatConflict("läuft bereits", "in_flight")).toEqual({ held: true, busy: false });
  for (const code of ["in_flight_elsewhere", "awaiting_reply", "awaiting_decision"]) {
    expect(chatConflict("eine andere Nachricht wartet", code)).toEqual({ held: false, busy: true });
  }
  expect(chatConflict("schon erledigt", "already_done")).toEqual({ held: false, busy: false });
  expect(chatConflict("in_flight", "already_done")).toEqual({ held: false, busy: false });
});

test("an older server's English", () => {
  expect(chatConflict("in_flight", undefined)).toEqual({ held: true, busy: false });
  expect(chatConflict("in_flight — another worker owns this conversation", undefined)).toEqual({ held: false, busy: true });
  expect(chatConflict("another message is still waiting for its reply", undefined).busy).toBe(true);
  expect(chatConflict("a file change is awaiting your decision", undefined).busy).toBe(true);
  expect(chatConflict("already done", undefined)).toEqual({ held: false, busy: false });
});
