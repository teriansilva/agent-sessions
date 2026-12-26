/** Public link… for a room (#2527 P5): the dialog says exactly which bots a visitor can wake
 *  (the server's rule), a "Can write" link needs the risk accepted, the Earlier messages choice
 *  is sent, and the link is shown once. */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { MemoryRouter } from "react-router-dom";

import type { Room, RoomMember } from "../../types/rooms";
import { RoomLinkDialog } from "./RoomLinkDialog";

vi.mock("../../lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/api")>();
  return {
    ...real,
    api: {
      roomShares: vi.fn(() => Promise.resolve({ available: true, reason: null, shares: [] })),
      createRoomShare: vi.fn(),
      revokeShare: vi.fn(() => Promise.resolve({ revoked: true })),
    },
  };
});
import { api } from "../../lib/api";
const mocked = vi.mocked(api);

const bot = (id: string, over: Partial<RoomMember>): RoomMember =>
  ({ id, kind: "bot", nickname: id, joined: 1, left: null, session_key: `claude:${id}`, answers_to: "everyone", skip_approvals: false, ...over }) as RoomMember;

function room(members: RoomMember[], over: Partial<Room> = {}): Room {
  return {
    id: "0123456789abcdef0123456789abcdef",
    title: "Checkout redesign",
    created: 1,
    archived: null,
    last_seq: 12,
    last_message: null,
    members: [{ id: "m_me", kind: "operator", nickname: "You", joined: 1, left: null }, ...members],
    dispatches: [],
    guardrails: "",
    ...over,
  } as unknown as Room;
}

const SHARE = {
  share_id: "s1",
  session_key: "",
  kind: "room" as const,
  room_id: "0123456789abcdef0123456789abcdef",
  mode: "send" as const,
  title: "Checkout redesign",
  has_password: false,
  expires_at: null,
  created_at: 1,
  revoked_at: null,
  revoked_reason: null,
  open_count: 0,
  last_opened_at: null,
};

afterEach(() => vi.clearAllMocks());

const show = (r: Room) =>
  render(
    <MemoryRouter>
      <RoomLinkDialog room={r} onClose={() => undefined} />
    </MemoryRouter>,
  );

test("the wake list names the bots that answer visitors, and why the others don't", async () => {
  show(
    room([
      bot("manni", {}),
      bot("hans", { skip_approvals: true }),
      bot("rita", { answers_to: "only_me" }),
    ]),
  );
  await userEvent.click(screen.getByTestId("room-link-mode-send"));
  expect(screen.getByTestId("room-link-wake").textContent).toContain("Visitors can wake @manni");
  expect(screen.getByTestId("room-link-wake").textContent).not.toContain("hans");
  expect(screen.getByTestId("room-link-skips").textContent).toContain(
    "@hans skips approvals, so it never takes a visitor’s turn",
  );
  expect(screen.getByTestId("room-link-only-me").textContent).toContain("@rita answers only you");
});

test("with no bot that answers visitors, it says they can only talk with people", async () => {
  show(room([bot("rita", { answers_to: "only_me" })]));
  await userEvent.click(screen.getByTestId("room-link-mode-send"));
  expect(screen.getByTestId("room-link-wake").textContent).toContain("can only talk with people");
});

test("a Can write link needs the risk accepted, and sends the history choice", async () => {
  mocked.createRoomShare.mockResolvedValueOnce({ share: SHARE, url: "https://lab.example/p/TOKEN" });
  show(room([bot("manni", {})]));
  await waitFor(() => expect(mocked.roomShares).toHaveBeenCalled());
  await userEvent.click(screen.getByTestId("room-link-mode-send"));
  const create = screen.getByTestId("room-link-create");
  await waitFor(() => expect(create).toBeDisabled());
  await userEvent.click(screen.getByTestId("room-link-history-all"));
  await userEvent.click(screen.getByTestId("room-link-risk").querySelector("input")!);
  await waitFor(() => expect(create).toBeEnabled());
  await userEvent.click(create);
  await waitFor(() => expect(mocked.createRoomShare).toHaveBeenCalledTimes(1));
  const body = mocked.createRoomShare.mock.calls[0][0];
  expect(body).toMatchObject({ room_id: SHARE.room_id, mode: "send", history: true, accept_risk: true });
  expect(body).not.toHaveProperty("guardrails");
  expect(await screen.findByTestId("room-link-url")).toHaveValue("https://lab.example/p/TOKEN");
});

test("a view link needs no risk; the URL is shown once and the list follows", async () => {
  mocked.createRoomShare.mockResolvedValueOnce({
    share: { ...SHARE, mode: "view" },
    url: "https://lab.example/p/TOKEN",
  });
  mocked.roomShares
    .mockResolvedValueOnce({ available: true, reason: null, shares: [] })
    .mockResolvedValueOnce({ available: true, reason: null, shares: [{ ...SHARE, mode: "view" }] });
  show(room([]));
  const create = screen.getByTestId("room-link-create");
  await waitFor(() => expect(create).toBeEnabled());
  await userEvent.click(create);
  expect(mocked.createRoomShare.mock.calls[0][0]).toMatchObject({ mode: "view", history: false });
  expect(mocked.createRoomShare.mock.calls[0][0]).not.toHaveProperty("accept_risk");
  expect(await screen.findByTestId("room-link-url")).toBeInTheDocument();
  expect(await screen.findByTestId("room-link-row")).toBeInTheDocument();
  expect(screen.queryByTestId("room-link-create")).toBeNull();
});
