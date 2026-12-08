/** Add a bot (#2527 P1): one operation id per bot. An outcome that is not known to be "nothing
 *  was stored" keeps the id and the request as sent, so Try again completes the same bot; only
 *  a refusal made before the bot was recorded starts a new operation (Hermes on PR #2535). */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

import type { Room, RoomMember } from "../../types/rooms";
import { AddBot } from "./AddBot";

vi.mock("../../lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/api")>();
  return { ...real, api: { addRoomBot: vi.fn(), specialists: vi.fn(() => new Promise(() => {})) } };
});
vi.mock("../../app/config", () => ({
  useConfig: () => ({ default_project: "/w/shop", new_session_engines: ["claude-api"] }),
}));
vi.mock("../../app/engineRoster", () => ({
  useEngineRoster: () => ({ engines: [], loaded: true }),
  clientChoices: () => ({ api: ["claude-api"], terminal: [], unready: [], preselect: "claude-api" }),
  engineLabel: (id: string) => id,
}));
import { ApiError, api } from "../../lib/api";
const mocked = vi.mocked(api);

const ROOM = {
  id: "0123456789abcdef0123456789abcdef",
  title: "Landing page",
  created: 1,
  archived: null,
  last_seq: 0,
  last_message: null,
  members: [{ id: "m_me", kind: "operator", nickname: "You", joined: 1, left: null }],
  dispatches: [],
} as unknown as Room;
const PIXEL = { id: "m_pixel", kind: "bot", nickname: "pixel" } as unknown as RoomMember;

afterEach(() => vi.clearAllMocks());

async function fill(onAdded = vi.fn()) {
  render(<AddBot room={ROOM} onAdded={onAdded} onCancel={() => undefined} />);
  await userEvent.type(screen.getByTestId("bot-nickname"), "pixel");
  return onAdded;
}
const sent = (n: number) => mocked.addRoomBot.mock.calls[n][1];

test("a lost answer keeps the operation: Try again sends the same request, fields locked", async () => {
  const onAdded = await fill();
  mocked.addRoomBot.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await userEvent.click(screen.getByTestId("bot-add"));
  expect(await screen.findByRole("alert")).toHaveTextContent("may already be in the room");
  expect(screen.getByTestId("bot-fields")).toBeDisabled();
  expect(screen.getByTestId("bot-add")).toHaveTextContent("Try again");
  // The server recorded the bot the first time: the same id returns that member.
  mocked.addRoomBot.mockResolvedValueOnce(PIXEL);
  await userEvent.click(screen.getByTestId("bot-add"));
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith(PIXEL));
  expect(sent(1)).toEqual(sent(0));
});

test("a bot recorded whose session did not start keeps its operation too", async () => {
  await fill();
  mocked.addRoomBot.mockRejectedValueOnce(
    new ApiError(409, "The session did not start.", { detail: "x", member: PIXEL }),
  );
  await userEvent.click(screen.getByTestId("bot-add"));
  await screen.findByRole("alert");
  mocked.addRoomBot.mockRejectedValueOnce(new ApiError(502, "bad gateway"));
  await userEvent.click(screen.getByTestId("bot-add"));
  await waitFor(() => expect(mocked.addRoomBot).toHaveBeenCalledTimes(2));
  expect(sent(1).operation_id).toBe(sent(0).operation_id);
});

test("a refusal that recorded nothing is a new operation, and the form stays editable", async () => {
  await fill();
  mocked.addRoomBot.mockRejectedValueOnce(new ApiError(409, "a room holds at most 8 bots"));
  await userEvent.click(screen.getByTestId("bot-add"));
  expect(await screen.findByRole("alert")).toHaveTextContent("a room holds at most 8 bots");
  expect(screen.getByTestId("bot-fields")).not.toBeDisabled();
  mocked.addRoomBot.mockResolvedValueOnce(PIXEL);
  await userEvent.click(screen.getByTestId("bot-add"));
  await waitFor(() => expect(mocked.addRoomBot).toHaveBeenCalledTimes(2));
  expect(sent(1).operation_id).not.toBe(sent(0).operation_id);
});

test("Start over is the operator's explicit new operation", async () => {
  await fill();
  mocked.addRoomBot.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  await userEvent.click(screen.getByTestId("bot-add"));
  await userEvent.click(await screen.findByRole("button", { name: "Start over" }));
  expect(screen.getByTestId("bot-fields")).not.toBeDisabled();
  mocked.addRoomBot.mockResolvedValueOnce(PIXEL);
  await userEvent.click(screen.getByTestId("bot-add"));
  await waitFor(() => expect(mocked.addRoomBot).toHaveBeenCalledTimes(2));
  expect(sent(1).operation_id).not.toBe(sent(0).operation_id);
});
