/** One room (#2527 P1): the transcript shows what became of a message per addressed bot, Send
 *  again and Check again are the only resends and each is one request, a bot's own "@" addresses
 *  nobody, the chips insert a nickname, and an archived room is read-only. */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";

import { ApiError } from "../lib/api";
import { ROOM_ROUTE, roomPath } from "../lib/routes";
import type { Room, RoomDispatch, RoomMessage, RoomPage } from "../types/rooms";
import RoomView from "./Room";

vi.mock("../lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/api")>();
  return {
    ...real,
    api: {
      room: vi.fn(),
      roomMessages: vi.fn(),
      postRoomMessage: vi.fn(),
      patchRoom: vi.fn(),
      deleteRoom: vi.fn(),
      patchRoomBot: vi.fn(),
      removeRoomBot: vi.fn(),
      roomSendAgain: vi.fn(),
      roomCheckAgain: vi.fn(),
    },
  };
});
import { api } from "../lib/api";
const mocked = vi.mocked(api);

const RID = "0123456789abcdef0123456789abcdef";
const ME = "m_me";
const PIXEL = "m_pixel";

const room = (over: Partial<Room> = {}): Room => ({
  id: RID,
  title: "Landing page",
  created: 1_800_000_000,
  archived: null,
  last_seq: 0,
  last_message: null,
  members: [
    { id: ME, kind: "operator", nickname: "You", joined: 1, left: null },
    {
      id: PIXEL,
      kind: "bot",
      nickname: "pixel",
      joined: 2,
      left: null,
      engine: "claude",
      cwd: "/w/shop",
      session_key: "claude:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4001",
      answers_to: "everyone",
      specialist: null,
    },
  ],
  dispatches: [],
  ...over,
});
const msg = (seq: number, author: string, text: string, dispatch: string | null = null): RoomMessage => ({
  seq,
  author,
  text,
  ts: 1_800_000_000 + seq,
  dispatch,
});
const disp = (over: Partial<RoomDispatch> = {}): RoomDispatch => ({
  id: "d_1",
  seq: 1,
  target: PIXEL,
  state: "sent",
  recorded: false,
  turn_state: null,
  reason: null,
  reply_seq: null,
  created: 1,
  updated: 1,
  ...over,
});
const pageOf = (messages: RoomMessage[], dispatches: RoomDispatch[] = []): RoomPage => ({
  messages,
  dispatches,
  last_seq: messages.at(-1)?.seq ?? 0,
  more_before: false,
  open: dispatches.filter((d) => !["answered", "failed", "interrupted"].includes(d.state)),
});

function open(r: Room, p: RoomPage) {
  mocked.room.mockResolvedValue(r);
  mocked.roomMessages.mockResolvedValue(p);
  return render(
    <MemoryRouter initialEntries={[roomPath(RID)]}>
      <Routes>
        <Route path={ROOM_ROUTE} element={<RoomView />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => vi.clearAllMocks());

test("an empty room says so and offers to add a bot", async () => {
  open(room({ members: [room().members[0]] }), pageOf([]));
  expect(await screen.findByTestId("room-empty")).toHaveTextContent("Nobody else is here yet");
  expect(screen.getByTestId("room-add")).toBeInTheDocument();
  expect(screen.queryByRole("group", { name: "Address a bot" })).toBeNull();
});

test("a posted message is sent once and shows the bot working under it", async () => {
  open(room(), pageOf([]));
  await screen.findByTestId("room-empty");
  mocked.postRoomMessage.mockResolvedValue({
    message: msg(1, ME, "@pixel what would you change?"),
    dispatches: [disp()],
  });
  await userEvent.click(screen.getByRole("button", { name: "@pixel" }));
  const box = screen.getByTestId("room-box");
  expect(box).toHaveValue("@pixel ");
  await userEvent.type(box, "what would you change?{Enter}");
  await waitFor(() => expect(mocked.postRoomMessage).toHaveBeenCalledTimes(1));
  expect(mocked.postRoomMessage).toHaveBeenCalledWith(RID, "@pixel what would you change?");
  const article = (await screen.findByText("@pixel what would you change?")).closest("article")!;
  expect(article.querySelector('[data-dispatch="sent"]')).not.toBeNull();
  expect(box).toHaveValue("");
});

test("Not sent offers Send again: one request, and nothing is resent by itself", async () => {
  const refused = disp({ state: "not_sent", reason: "The session is stopped." });
  open(room({ dispatches: [refused] }), pageOf([msg(1, ME, "@pixel hello")], [refused]));
  const row = await waitFor(() => {
    const el = document.querySelector('[data-dispatch="not_sent"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(mocked.roomSendAgain).not.toHaveBeenCalled();
  mocked.roomSendAgain.mockResolvedValue(disp({ state: "sent" }));
  await userEvent.click(within(row).getByRole("button", { name: "Send again" }));
  expect(mocked.roomSendAgain).toHaveBeenCalledTimes(1);
  expect(mocked.roomSendAgain).toHaveBeenCalledWith(RID, "d_1");
  await waitFor(() => expect(document.querySelector('[data-dispatch="sent"]')).not.toBeNull());
});

test("Uncertain offers Check again, never Send again", async () => {
  const unsure = disp({ state: "uncertain" });
  open(room({ dispatches: [unsure] }), pageOf([msg(1, ME, "@pixel hello")], [unsure]));
  const row = await waitFor(() => {
    const el = document.querySelector('[data-dispatch="uncertain"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(within(row).queryByRole("button", { name: "Send again" })).toBeNull();
  mocked.roomCheckAgain.mockResolvedValue(unsure);
  await userEvent.click(within(row).getByRole("button", { name: "Check again" }));
  expect(mocked.roomCheckAgain).toHaveBeenCalledWith(RID, "d_1");
  expect(await screen.findByText(/Still unknown/)).toBeInTheDocument();
});

test("a bot's answer is its own message, and the finished dispatch leaves no status row", async () => {
  const done = disp({ state: "answered", reply_seq: 2 });
  open(
    room(),
    pageOf([msg(1, ME, "@pixel hello"), msg(2, PIXEL, "Shorten the headline. @quill agrees?", "d_1")], [done]),
  );
  expect(await screen.findByText("Shorten the headline. @quill agrees?")).toBeInTheDocument();
  expect(document.querySelector("[data-dispatch]")).toBeNull();
  expect(mocked.postRoomMessage).not.toHaveBeenCalled();
});

test("an archived room is read-only: no composer, no Add a bot; Restore and Delete instead", async () => {
  open(room({ archived: 1_800_000_500 }), pageOf([msg(1, ME, "notes")]));
  expect(await screen.findByText(/This room is archived/)).toBeInTheDocument();
  expect(screen.queryByTestId("room-box")).toBeNull();
  expect(screen.queryByTestId("room-add")).toBeNull();
  expect(screen.getByRole("button", { name: "Restore" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
});

test("removing a bot asks first and says its session stays", async () => {
  open(room(), pageOf([]));
  await userEvent.click(await screen.findByRole("button", { name: "Remove from room" }));
  const dialog = await screen.findByRole("dialog");
  expect(dialog).toHaveTextContent("Its session stays in Sessions");
  expect(mocked.removeRoomBot).not.toHaveBeenCalled();
  mocked.removeRoomBot.mockResolvedValue(undefined as never);
  await userEvent.click(within(dialog).getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(mocked.removeRoomBot).toHaveBeenCalledWith(RID, PIXEL));
});

test("a room that is gone says so", async () => {
  mocked.room.mockRejectedValue(new ApiError(404, "no such room"));
  mocked.roomMessages.mockRejectedValue(new ApiError(404, "no such room"));
  render(
    <MemoryRouter initialEntries={[roomPath(RID)]}>
      <Routes>
        <Route path={ROOM_ROUTE} element={<RoomView />} />
      </Routes>
    </MemoryRouter>,
  );
  expect(await screen.findByTestId("room-missing")).toBeInTheDocument();
});

// ── Polling, as the real server answers it (Hermes on PR #2535) ─────────────────────────────
// `after` returns at most 50 messages in order, and `last_seq` is the ROOM's newest, not the
// page's. `before` + `limit` returns the page that ends just under it, with the dispatches of
// the messages on that page only.
function serve(store: { messages: RoomMessage[]; dispatches: RoomDispatch[] }) {
  mocked.roomMessages.mockImplementation(async (_id, at = {}) => {
    const all = store.messages;
    const limit = at.limit ?? 50;
    const rows =
      at.after !== undefined
        ? all.filter((m) => m.seq > at.after!).slice(0, limit)
        : all.filter((m) => m.seq < (at.before ?? Infinity)).slice(-limit);
    const lo = rows[0]?.seq ?? 0;
    const hi = rows.at(-1)?.seq ?? -1;
    return {
      messages: rows,
      dispatches: store.dispatches.filter((d) => d.seq >= lo && d.seq <= hi),
      last_seq: all.at(-1)?.seq ?? 0,
      more_before: lo > 1,
      open: store.dispatches.filter((d) => !["answered", "failed", "interrupted"].includes(d.state)),
    };
  });
}
const mount = (rid = RID) =>
  render(
    <MemoryRouter initialEntries={[roomPath(rid)]}>
      <Link to={roomPath(OTHER)}>other room</Link>
      <Routes>
        <Route path={ROOM_ROUTE} element={<RoomView />} />
      </Routes>
    </MemoryRouter>,
  );
const OTHER = "fedcba9876543210fedcba9876543210";
/** One poll, now: the page polls on its timer and when the tab becomes visible. */
const poll = () => act(async () => void document.dispatchEvent(new Event("visibilitychange")));
const afters = () =>
  mocked.roomMessages.mock.calls.map((c) => c[1]?.after).filter((a) => a !== undefined);

test("a backlog is drained page by page: the cursor never jumps to the room's newest", async () => {
  const store = { messages: [msg(1, ME, "first")], dispatches: [] as RoomDispatch[] };
  serve(store);
  mocked.room.mockResolvedValue(room());
  mount();
  await screen.findByText("first");
  for (let n = 2; n <= 101; n++) store.messages.push(msg(n, ME, `note ${n}`));
  await poll();
  expect(await screen.findByText("note 101")).toBeInTheDocument();
  expect(screen.getByText("note 52")).toBeInTheDocument();
  expect(afters()).toEqual([1, 51]);
  await poll();
  expect(afters().at(-1)).toBe(101);
});

test("posting does not move the cursor past what others wrote meanwhile", async () => {
  const store = { messages: [msg(1, ME, "first")], dispatches: [] as RoomDispatch[] };
  serve(store);
  mocked.room.mockResolvedValue(room());
  mount();
  await screen.findByText("first");
  store.messages.push(msg(2, PIXEL, "written by someone else"), msg(3, ME, "mine"));
  mocked.postRoomMessage.mockResolvedValue({ message: msg(3, ME, "mine"), dispatches: [] });
  await userEvent.type(screen.getByTestId("room-box"), "mine{Enter}");
  await screen.findByText("mine");
  expect(screen.queryByText("written by someone else")).toBeNull();
  await poll();
  expect(await screen.findByText("written by someone else")).toBeInTheDocument();
  expect(afters()).toEqual([1]);
});

test("a polled answer settles its dispatch: the message and the bot stop saying Working", async () => {
  const store = {
    messages: [msg(1, ME, "@pixel hello")],
    dispatches: [disp({ state: "sent" })],
  };
  serve(store);
  mocked.room.mockResolvedValue(room());
  mount();
  await waitFor(() => expect(document.querySelector('[data-dispatch="sent"]')).not.toBeNull());
  // The answer arrives: the poll's page holds the reply only, and no dispatch of message 1.
  store.messages.push(msg(2, PIXEL, "Shorten it.", "d_1"));
  store.dispatches = [disp({ state: "answered", reply_seq: 2, updated: 2 })];
  await poll();
  await screen.findByText("Shorten it.");
  await waitFor(() => expect(document.querySelector("[data-dispatch]")).toBeNull());
  expect(mocked.roomMessages).toHaveBeenCalledWith(RID, { before: 2, limit: 1 });
});

test("an old message that failed is read where it stands, outside the newest page", async () => {
  const store = {
    messages: [msg(1, ME, "@pixel hello")],
    dispatches: [disp({ state: "sent" })],
  };
  serve(store);
  mocked.room.mockResolvedValue(room());
  mount();
  await waitFor(() => expect(document.querySelector('[data-dispatch="sent"]')).not.toBeNull());
  for (let n = 2; n <= 80; n++) store.messages.push(msg(n, ME, `note ${n}`));
  store.dispatches = [disp({ state: "failed", reason: "The agent stopped.", updated: 2 })];
  await poll();
  await waitFor(() => expect(document.querySelector('[data-dispatch="failed"]')).not.toBeNull());
  expect(document.querySelector('[data-dispatch="sent"]')).toBeNull();
});

test("another room starts empty, and a late read of the room before is dropped", async () => {
  let late!: (p: RoomPage) => void;
  mocked.room.mockImplementation(async (id) => room({ id, title: id === RID ? "Room A" : "Room B" }));
  mocked.roomMessages.mockImplementation((id, at = {}) => {
    if (id === RID && at.after !== undefined) return new Promise<RoomPage>((r) => (late = r));
    return Promise.resolve(
      id === RID ? pageOf([msg(1, ME, "only in A")]) : { ...pageOf([msg(2, ME, "only in B")]), more_before: false },
    );
  });
  mount();
  await screen.findByText("only in A");
  await userEvent.type(screen.getByTestId("room-box"), "a draft for A");
  document.dispatchEvent(new Event("visibilitychange")); // A's poll is on its way
  await waitFor(() => expect(late).toBeDefined());
  await userEvent.click(screen.getByRole("link", { name: "other room" }));
  expect(await screen.findByText("only in B")).toBeInTheDocument();
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Room B");
  expect(screen.queryByText("only in A")).toBeNull();
  expect(screen.getByTestId("room-box")).toHaveValue("");
  await act(async () => late(pageOf([msg(1, ME, "only in A"), msg(9, ME, "late from A")])));
  expect(screen.queryByText("late from A")).toBeNull();
  // B's poll starts from B's own last message, not from A's.
  await poll();
  expect(mocked.roomMessages.mock.calls.filter((c) => c[0] === OTHER && c[1]?.after !== undefined).map((c) => c[1]?.after)).toEqual([2]);
});

test("a send that is acknowledged late clears what was sent, not what was typed since", async () => {
  open(room(), pageOf([]));
  await screen.findByTestId("room-empty");
  let ack!: (v: { message: RoomMessage; dispatches: RoomDispatch[] }) => void;
  mocked.postRoomMessage.mockImplementation(() => new Promise((r) => (ack = r)));
  const box = screen.getByTestId("room-box");
  await userEvent.type(box, "first thought{Enter}");
  await waitFor(() => expect(mocked.postRoomMessage).toHaveBeenCalledWith(RID, "first thought"));
  await userEvent.type(box, " and a second one");
  await act(async () => ack({ message: msg(1, ME, "first thought"), dispatches: [] }));
  expect(box).toHaveValue("and a second one");
  expect(mocked.postRoomMessage).toHaveBeenCalledTimes(1);
});


test("after archive and restore the bot still says what its session says about approvals", async () => {
  // Hermes on #2546: a mutation's response must never put "asks first" back on a bot that
  // skips. Whatever that response carries, the room is read again and GET is what is shown.
  const skipping = (over: Partial<Room> = {}) => {
    const r = room(over);
    return { ...r, members: r.members.map((m) => (m.kind === "bot" ? { ...m, skip_approvals: true } : m)) };
  };
  const stale = (over: Partial<Room> = {}) => {
    const r = room(over);
    return { ...r, members: r.members.map((m) => (m.kind === "bot" ? { ...m, skip_approvals: false } : m)) };
  };
  open(skipping(), pageOf([]));
  const row = () => document.querySelector('[data-bot="pixel"]') as HTMLElement;
  await waitFor(() => expect(row()).toHaveTextContent("skips approvals"));
  mocked.patchRoom.mockResolvedValue(stale({ archived: 1_800_000_500 }));
  mocked.room.mockResolvedValue(skipping({ archived: 1_800_000_500 }));
  await userEvent.click(screen.getByRole("button", { name: "Archive" }));
  await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Archive" }));
  await screen.findByText(/This room is archived/);
  await waitFor(() => expect(row()).toHaveTextContent("skips approvals"));
  expect(row()).not.toHaveTextContent("asks you before tools");
  mocked.patchRoom.mockResolvedValue(stale());
  mocked.room.mockResolvedValue(skipping());
  await userEvent.click(screen.getByRole("button", { name: "Restore" }));
  await screen.findByTestId("room-box");
  await waitFor(() => expect(row()).toHaveTextContent("skips approvals"));
});

test("a bot whose session can't be read says approvals unknown, never asks first", async () => {
  const r = room();
  open(
    { ...r, members: r.members.map((m) => (m.kind === "bot" ? { ...m, skip_approvals: null } : m)) },
    pageOf([]),
  );
  const row = await waitFor(() => {
    const el = document.querySelector('[data-bot="pixel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(row).toHaveTextContent("approvals unknown");
  expect(row).not.toHaveTextContent("asks you before tools");
});
