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
import { onShowRoomSessions } from "../lib/showRoomSessions";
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
      roomPeers: vi.fn(),
      inviteRoomPeer: vi.fn(),
      endRoomPeer: vi.fn(),
    },
  };
});
// The bot's live turn is the API chat's pane (its own tests cover it): here, only where it is.
vi.mock("../components/rooms/BotTurn", () => ({
  BotTurn: ({ sessionKey, turn }: { sessionKey: string; turn: string }) => (
    <div data-testid="room-bot-turn" data-session={sessionKey} data-turn={turn} />
  ),
}));
import { api } from "../lib/api";
vi.mock("../components/rooms/BotBackground", () => ({
  BotBackground: ({ sessionKey, onNone }: { sessionKey: string; onNone: () => void }) => (
    <div data-testid="room-bot-background" data-session={sessionKey}>
      <button type="button" onClick={onNone}>
        reports none
      </button>
    </div>
  ),
}));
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

/** jsdom measures nothing, so the bar is folded or not by luck of the viewport: press the action
 *  wherever it is. */
async function roomAction(id: string) {
  await screen.findByRole("heading", { level: 1 });
  const chip = () => document.querySelector<HTMLElement>(`[data-head-action="${id}"]`);
  const fold = () =>
    document.querySelector<HTMLElement>('[data-testid="head-actions-menu"], [data-head-more]');
  await waitFor(() => expect(chip() ?? fold()).not.toBeNull());
  const on = chip();
  if (on) return userEvent.click(on);
  await userEvent.click(fold()!);
  await waitFor(() => expect(document.querySelector(`[data-head-menu-item="${id}"]`)).not.toBeNull());
  await userEvent.click(document.querySelector<HTMLElement>(`[data-head-menu-item="${id}"]`)!);
}
/** The people are behind a button: closed until asked for. */
async function openPeople() {
  await roomAction("people");
  return screen.findByTestId("room-people");
}
async function shareItem(id: "invite" | "public-link") {
  if (document.querySelector('[data-head-action="share"]')) await roomAction("share");
  else await userEvent.click(document.querySelector<HTMLElement>('[data-testid="head-actions-menu"], [data-head-more]')!);
  await waitFor(() => expect(document.querySelector(`[data-head-menu-item="${id}"]`)).not.toBeNull());
  await userEvent.click(document.querySelector<HTMLElement>(`[data-head-menu-item="${id}"]`)!);
}

afterEach(() => vi.clearAllMocks());

test("the people are closed until asked for, and close again", async () => {
  open(room(), pageOf([]));
  await screen.findByTestId("room-empty");
  expect(screen.queryByTestId("room-people")).toBeNull();
  expect(await openPeople()).toBeInTheDocument();
  await userEvent.click(document.querySelector<HTMLElement>("[data-rail-close]")!);
  expect(screen.queryByTestId("room-people")).toBeNull();
});

test("what a press in the people sheet did is said in the sheet, not behind it", async () => {
  open(room(), pageOf([]));
  await screen.findByTestId("room-empty");
  await openPeople();
  mocked.removeRoomBot.mockResolvedValue(undefined as never);
  await userEvent.click(screen.getByRole("button", { name: "Options for @pixel" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Remove from room" }));
  await userEvent.click(
    within(await screen.findByRole("dialog", { name: /Remove @pixel/ })).getByRole("button", { name: "Remove" }),
  );
  await waitFor(() =>
    expect(within(screen.getByTestId("room-rail-body")).getByRole("status")).toHaveTextContent("pixel"),
  );
  expect(document.querySelectorAll('p[role="status"]')).toHaveLength(1); // moved, not copied
});

test("Show its sessions puts the list on this room; a room with no session here doesn't offer it", async () => {
  const asked = vi.fn();
  const stop = onShowRoomSessions(asked);
  try {
    const first = open(room(), pageOf([]));
    await screen.findByTestId("room-empty");
    await roomAction("sessions");
    expect(asked).toHaveBeenCalledWith(RID);
    first.unmount();
    open(room({ members: [room().members[0]] }), pageOf([]));
    await screen.findByTestId("room-empty");
    await roomAction("people"); // opens the fold where there is one
    expect(document.querySelector('[data-head-action="sessions"], [data-head-menu-item="sessions"]')).toBeNull();
  } finally {
    stop();
  }
});

test("an empty room says so and offers to add a bot", async () => {
  open(room({ members: [room().members[0]] }), pageOf([]));
  expect(await screen.findByTestId("room-empty")).toHaveTextContent("Nobody else is here yet");
  expect(screen.getByTestId("room-empty-add")).toBeInTheDocument();
  expect(screen.queryByRole("group", { name: "To" })).toBeNull();
  expect(screen.getByTestId("room-send")).toHaveTextContent("Post as a note");
});

test("a posted message is sent once and shows the bot working under it", async () => {
  open(room(), pageOf([]));
  await screen.findByTestId("room-empty");
  mocked.postRoomMessage.mockResolvedValue({
    message: msg(1, ME, "@pixel what would you change?"),
    dispatches: [disp()],
  });
  const box = screen.getByTestId("room-box");
  await userEvent.type(box, "@pixel what would you change?");
  // Named in the text: the chip shows it, and the button says where the message goes.
  expect(screen.getByRole("button", { name: "@pixel" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByTestId("room-send")).toHaveTextContent("Send to 1 bot");
  await userEvent.type(box, "{Enter}");
  await waitFor(() => expect(mocked.postRoomMessage).toHaveBeenCalledTimes(1));
  expect(mocked.postRoomMessage).toHaveBeenCalledWith(RID, "@pixel what would you change?", [], []);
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
  await openPeople();
  expect(screen.queryByTestId("room-add")).toBeNull();
  expect(screen.getByRole("button", { name: "Restore" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Delete" })).toBeInTheDocument();
});

test("removing a bot asks first and says its session stays", async () => {
  open(room(), pageOf([]));
  await openPeople();
  await userEvent.click(await screen.findByRole("button", { name: "Options for @pixel" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Remove from room" }));
  const dialog = await screen.findByRole("dialog", { name: /Remove @pixel/ });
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

test("a bot that joins without a message shows up on the open page", async () => {
  const store = { messages: [msg(1, ME, "first")], dispatches: [] as RoomDispatch[] };
  serve(store);
  const page = mocked.roomMessages.getMockImplementation()!;
  let now = { ...room(), roster: "aa" };
  mocked.room.mockImplementation(async () => now);
  mocked.roomMessages.mockImplementation(async (id, at = {}) => ({
    ...(await page(id, at)),
    ...(at.roster !== undefined && at.roster !== now.roster ? { roster: now.roster } : {}),
  }));
  mount();
  await screen.findByText("first");
  await poll();
  expect(mocked.room).toHaveBeenCalledTimes(1); // nothing moved: the room is not read again
  const scout = { ...now.members[1], id: "m_scout", nickname: "scout" };
  now = { ...now, roster: "bb", members: [...now.members, scout] };
  await poll();
  expect(await within(screen.getByTestId("room-to")).findByRole("button", { name: "@scout" })).toBeVisible();
  await poll();
  expect(mocked.room).toHaveBeenCalledTimes(2);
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
  await waitFor(() => expect(mocked.postRoomMessage).toHaveBeenCalledWith(RID, "first thought", [], []));
  await userEvent.type(box, " and a second one");
  await act(async () => ack({ message: msg(1, ME, "first thought"), dispatches: [] }));
  expect(box).toHaveValue("and a second one");
  expect(mocked.postRoomMessage).toHaveBeenCalledTimes(1);
});


// ── To, and the people list (#2547) ─────────────────────────────────────────────────────────

const QUILL = "m_quill";
const two = (over: Partial<Room> = {}): Room => {
  const base = room();
  return room({
    members: [
      ...base.members,
      { ...base.members[1], id: QUILL, nickname: "quill", session_key: "claude:quill-session" },
    ],
    ...over,
  });
};

test("a bot picked in To gets the message with no @ typed, and stays picked for the next", async () => {
  open(two(), pageOf([]));
  await screen.findByTestId("room-empty");
  const chip = screen.getByRole("button", { name: "@quill" });
  expect(chip).toHaveAttribute("aria-pressed", "false");
  await userEvent.click(chip);
  expect(chip).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByTestId("room-send")).toHaveTextContent("Send to 1 bot");
  mocked.postRoomMessage.mockResolvedValue({
    message: { ...msg(1, ME, "what do you think?"), addressed: [QUILL] },
    dispatches: [disp({ target: QUILL })],
  });
  await userEvent.type(screen.getByTestId("room-box"), "what do you think?{Enter}");
  await waitFor(() =>
    expect(mocked.postRoomMessage).toHaveBeenCalledWith(RID, "what do you think?", [QUILL], []),
  );
  // The transcript says who it went to: the text names nobody.
  const article = (await screen.findByText("what do you think?")).closest("article")!;
  expect(article).toHaveTextContent("to @quill");
  expect(screen.getByRole("button", { name: "@quill" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByTestId("room-send")).toHaveTextContent("Send to 1 bot");
});

test("picked and named bots are counted together, and a pick can be let go", async () => {
  open(two(), pageOf([]));
  await screen.findByTestId("room-empty");
  await userEvent.click(screen.getByRole("button", { name: "@quill" }));
  await userEvent.type(screen.getByTestId("room-box"), "@pixel too");
  expect(screen.getByTestId("room-send")).toHaveTextContent("Send to 2 bots");
  // Named in the text: the chip shows it, and only the text can take it back.
  expect(screen.getByRole("button", { name: "@pixel" })).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "@quill" }));
  expect(screen.getByTestId("room-send")).toHaveTextContent("Send to 1 bot");
});

test("typing @ and part of a nickname offers the matching bots; choosing one picks it", async () => {
  open(two(), pageOf([]));
  await screen.findByTestId("room-empty");
  const box = screen.getByTestId("room-box");
  await userEvent.type(box, "look @qu");
  expect(screen.queryByRole("button", { name: "@pixel" })).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "@quill" }));
  expect(box).toHaveValue("look ");
  expect(screen.getByRole("button", { name: "@quill" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "@pixel" })).toHaveAttribute("aria-pressed", "false");
});

test("a message with nobody picked and nobody named is posted as a note", async () => {
  open(two(), pageOf([]));
  await screen.findByTestId("room-empty");
  expect(screen.getByTestId("room-send")).toHaveTextContent("Post as a note");
  mocked.postRoomMessage.mockResolvedValue({ message: msg(1, ME, "remember this"), dispatches: [] });
  await userEvent.type(screen.getByTestId("room-box"), "remember this{Enter}");
  await waitFor(() =>
    expect(mocked.postRoomMessage).toHaveBeenCalledWith(RID, "remember this", [], []),
  );
});

test("a picked bot that left meanwhile: the refusal is shown and the room is read again", async () => {
  open(two(), pageOf([]));
  await screen.findByTestId("room-empty");
  await userEvent.click(screen.getByRole("button", { name: "@quill" }));
  mocked.postRoomMessage.mockRejectedValue(
    new ApiError(409, "a bot picked in To is not in this room any more"),
  );
  mocked.room.mockResolvedValue(room()); // quill is gone
  await userEvent.type(screen.getByTestId("room-box"), "hello{Enter}");
  expect(await screen.findByRole("alert")).toHaveTextContent("not in this room any more");
  await waitFor(() => expect(screen.queryByRole("button", { name: "@quill" })).toBeNull());
  expect(screen.getByTestId("room-box")).toHaveValue("hello"); // nothing typed is lost
  expect(screen.getByTestId("room-send")).toHaveTextContent("Post as a note");
});

test("people are slim rows; a bot's options are in its menu, which exists only while open", async () => {
  open(two(), pageOf([]));
  const list = await openPeople();
  expect(within(list).getAllByRole("listitem")).toHaveLength(3);
  expect(within(list).queryByRole("button", { name: "Remove from room" })).toBeNull();
  expect(document.querySelector('[role="menu"]')).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: "Options for @quill" }));
  const menu = await screen.findByRole("menu");
  expect(
    within(menu)
      .getAllByRole("menuitem")
      .map((i) => i.textContent),
  ).toEqual([
    "Open its session",
    expect.stringContaining("Answer only me"),
    expect.stringContaining("Guardrails…"),
    "Remove from room",
  ]);
  await userEvent.keyboard("{Escape}");
  await waitFor(() => expect(document.querySelector('[role="menu"]')).toBeNull());
  expect(screen.getByRole("button", { name: "Options for @quill" })).toHaveFocus();
});

test("who a bot answers is changed from its menu", async () => {
  open(two(), pageOf([]));
  await openPeople();
  await userEvent.click(await screen.findByRole("button", { name: "Options for @quill" }));
  mocked.patchRoomBot.mockResolvedValue(undefined as never);
  await userEvent.click(await screen.findByRole("menuitem", { name: /Answer only me/ }));
  await waitFor(() =>
    expect(mocked.patchRoomBot).toHaveBeenCalledWith(RID, QUILL, { answers_to: "only_me" }),
  );
});

test("a right click on a bot's row opens the same menu", async () => {
  open(two(), pageOf([]));
  const row = (await openPeople()).querySelector('[data-bot="pixel"]')!;
  await userEvent.pointer({ keys: "[MouseRight]", target: row });
  expect(await screen.findByRole("menu", { name: "Options for @pixel" })).toBeInTheDocument();
});

test("in an archived room a bot's menu only opens its session", async () => {
  open(two({ archived: 1_800_000_500 }), pageOf([msg(1, ME, "notes")]));
  await openPeople();
  await userEvent.click(await screen.findByRole("button", { name: "Options for @pixel" }));
  const menu = await screen.findByRole("menu");
  expect(within(menu).getAllByRole("menuitem").map((i) => i.textContent)).toEqual([
    "Open its session",
  ]);
});


// ── A bot's turn, live (#2547) ───────────────────────────────────────────────────────────────

test("a message a bot is working on shows that bot's turn live, by the turn the server names", async () => {
  const working = disp({ state: "sent", attempt: "op-1", turn: "turn-steered" });
  open(room({ dispatches: [working] }), pageOf([msg(1, ME, "@pixel hello")], [working]));
  const view = await screen.findByTestId("room-bot-turn");
  expect(view).toHaveAttribute("data-session", "claude:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4001");
  expect(view).toHaveAttribute("data-turn", "turn-steered"); // not the attempt it was sent as
  expect(view.closest('[data-dispatch="sent"]')).not.toBeNull();
});

test("a message that was not sent, or is still on its way, shows no live turn", async () => {
  const refused = disp({ state: "not_sent", reason: "The session is stopped.", turn: "t" });
  open(room({ dispatches: [refused] }), pageOf([msg(1, ME, "@pixel hello")], [refused]));
  await waitFor(() => expect(document.querySelector('[data-dispatch="not_sent"]')).not.toBeNull());
  expect(screen.queryByTestId("room-bot-turn")).toBeNull();
});

test("a hidden tab reads no bot's turn; it comes back when the room is looked at again", async () => {
  const working = disp({ state: "sent", turn: "turn-1" });
  open(room({ dispatches: [working] }), pageOf([msg(1, ME, "@pixel hello")], [working]));
  await screen.findByTestId("room-bot-turn");
  const hide = (hidden: boolean) =>
    act(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
      document.dispatchEvent(new Event("visibilitychange"));
    });
  try {
    hide(true);
    expect(screen.queryByTestId("room-bot-turn")).toBeNull();
    hide(false);
    expect(await screen.findByTestId("room-bot-turn")).toBeInTheDocument();
  } finally {
    hide(false);
  }
});


test("a bot's finished answer keeps the count of what it ran, with a way to its session", async () => {
  const done = disp({ state: "answered", reply_seq: 2 });
  open(
    room(),
    pageOf(
      [msg(1, ME, "@pixel hello"), { ...msg(2, PIXEL, "Done.", "d_1"), tools: { count: 12, more: false } }],
      [done],
    ),
  );
  const line = await screen.findByTestId("room-tools");
  expect(line).toHaveTextContent("12 commands & tools");
  expect(within(line).getByRole("link", { name: "Open its session" })).toHaveAttribute(
    "href",
    "/s/claude/7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4001",
  );
  expect(screen.getAllByTestId("room-tools")).toHaveLength(1); // not on the operator's message
});

// ── Background work after an answer (#2547) ─────────────────────────────────────────────────

const leftRunning = (seq: number, dispatch: string): RoomMessage => ({
  ...msg(seq, PIXEL, "Started the watcher.", dispatch),
  tools: { count: 1, more: false, background: true },
});

test("an answer that left background work running is watched until a read reports none", async () => {
  const done = disp({ state: "answered", reply_seq: 2 });
  open(room(), pageOf([msg(1, ME, "@pixel hello"), leftRunning(2, "d_1")], [done]));
  const strip = await screen.findByTestId("room-bot-background");
  expect(strip).toHaveAttribute("data-session", "claude:7c1e1a00-5b2d-4c8e-9f31-0a6d2e8b4001");
  expect(strip.closest("[data-seq]")).toHaveAttribute("data-seq", "2");
  await userEvent.click(within(strip).getByRole("button", { name: "reports none" }));
  expect(screen.queryByTestId("room-bot-background")).toBeNull();
  await poll(); // a later poll of the same answer does not bring it back
  expect(screen.queryByTestId("room-bot-background")).toBeNull();
});

test("only the bot's newest answer is watched, and not while it works on a new message", async () => {
  const first = disp({ id: "d_1", state: "answered", reply_seq: 2 });
  const second = disp({ id: "d_2", seq: 3, state: "sent", turn: "turn-2" });
  open(
    room({ dispatches: [second] }),
    pageOf([msg(1, ME, "@pixel hello"), leftRunning(2, "d_1"), msg(3, ME, "@pixel more")], [first, second]),
  );
  expect(await screen.findByTestId("room-bot-turn")).toBeInTheDocument(); // the live view owns it
  expect(screen.queryByTestId("room-bot-background")).toBeNull();
});

test("a later message the bot refused does not hide background work that still runs", async () => {
  // Hermes on #2577: answer → watcher running → the next message is refused (and stays open
  // for Send again). The watcher is still shown, through later polls, until a read reports none.
  const first = disp({ id: "d_1", state: "answered", reply_seq: 2 });
  const refused = disp({ id: "d_2", seq: 3, state: "not_sent", reason: "The session is stopped." });
  open(
    room({ dispatches: [refused] }),
    pageOf([msg(1, ME, "@pixel hello"), leftRunning(2, "d_1"), msg(3, ME, "@pixel more")], [first, refused]),
  );
  await waitFor(() => expect(document.querySelector('[data-dispatch="not_sent"]')).not.toBeNull());
  const strip = await screen.findByTestId("room-bot-background");
  expect(strip.closest("[data-seq]")).toHaveAttribute("data-seq", "2");
  expect(screen.queryByTestId("room-bot-turn")).toBeNull();
  await poll();
  await poll();
  expect(screen.getByTestId("room-bot-background")).toBeInTheDocument();
  await userEvent.click(within(screen.getByTestId("room-bot-background")).getByRole("button", { name: "reports none" }));
  expect(screen.queryByTestId("room-bot-background")).toBeNull();
  expect(document.querySelector('[data-dispatch="not_sent"]')).not.toBeNull(); // Send again stays
});

test("a hidden tab watches no background work; it is read again when the room is looked at", async () => {
  const done = disp({ state: "answered", reply_seq: 2 });
  open(room(), pageOf([msg(1, ME, "@pixel hello"), leftRunning(2, "d_1")], [done]));
  await screen.findByTestId("room-bot-background");
  const hide = (hidden: boolean) =>
    act(() => {
      Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
      document.dispatchEvent(new Event("visibilitychange"));
    });
  try {
    hide(true);
    expect(screen.queryByTestId("room-bot-background")).toBeNull();
    hide(false);
    expect(await screen.findByTestId("room-bot-background")).toBeInTheDocument();
  } finally {
    hide(false);
  }
});

test("an answer that left nothing running is not watched", async () => {
  const done = disp({ state: "answered", reply_seq: 2 });
  open(
    room(),
    pageOf(
      [msg(1, ME, "@pixel hello"), { ...msg(2, PIXEL, "Done.", "d_1"), tools: { count: 3, more: false } }],
      [done],
    ),
  );
  await screen.findByTestId("room-tools");
  expect(screen.queryByTestId("room-bot-background")).toBeNull();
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
  await openPeople();
  await waitFor(() => expect(row()).toHaveTextContent("skips approvals"));
  mocked.patchRoom.mockResolvedValue(stale({ archived: 1_800_000_500 }));
  mocked.room.mockResolvedValue(skipping({ archived: 1_800_000_500 }));
  await roomAction("archive");
  await userEvent.click(within(await screen.findByRole("dialog", { name: /Archive/ })).getByRole("button", { name: "Archive" }));
  await screen.findByText(/This room is archived/);
  await waitFor(() => expect(row()).toHaveTextContent("skips approvals"));
  expect(row()).not.toHaveTextContent("asks you before tools");
  mocked.patchRoom.mockResolvedValue(stale());
  mocked.room.mockResolvedValue(skipping());
  await roomAction("restore");
  await screen.findByTestId("room-box");
  await waitFor(() => expect(row()).toHaveTextContent("skips approvals"));
});

test("a bot whose session can't be read says approvals unknown, never asks first", async () => {
  const r = room();
  open(
    { ...r, members: r.members.map((m) => (m.kind === "bot" ? { ...m, skip_approvals: null } : m)) },
    pageOf([]),
  );
  await openPeople();
  const row = await waitFor(() => {
    const el = document.querySelector('[data-bot="pixel"]');
    expect(el).not.toBeNull();
    return el as HTMLElement;
  });
  expect(row).toHaveTextContent("approvals unknown");
  expect(row).not.toHaveTextContent("asks you before tools");
});


// ── People on paired instances (#2594, mockup boards 1, 2 and 7) ──────────────────────────────

const PEER = "a".repeat(32);
const GRANT = "g".repeat(32);
const peerMember = {
  id: "m_peer",
  kind: "peer" as const,
  nickname: "Stephan's lab",
  joined: 3,
  left: null,
  peer_id: PEER,
  grant_id: GRANT,
  read_from: 4,
  access: { state: "live" as const, grant_id: GRANT, expires_at: 1_900_000_000 },
  peer_name: "Stephan's lab",
  here: true,
};

test("Invite a peer offers the paired instances and sends what was chosen", async () => {
  mocked.roomPeers.mockResolvedValue({
    peers: [{ peer_id: PEER, name: "Stephan's lab", in_room: false }],
    earlier_messages: 142,
    expires_in_choices: [7 * 86400, 30 * 86400, 90 * 86400],
    default_expires_in: 30 * 86400,
  });
  mocked.inviteRoomPeer.mockResolvedValue(peerMember);
  open(room(), pageOf([]));
  await screen.findByTestId("room-empty");
  await shareItem("invite");
  const dialog = await screen.findByTestId("room-invite-dialog");
  expect(dialog).toHaveTextContent("Invite a paired instance into “Landing page”");
  expect(await within(dialog).findByRole("option", { name: "Stephan's lab" })).toBeInTheDocument();
  // What it means, before anything is sent: pixel answers everyone, so it takes their turns.
  expect(within(dialog).getByTestId("room-invite-warning")).toHaveTextContent("here: pixel");
  await userEvent.click(within(dialog).getByRole("button", { name: "7 days" }));
  await userEvent.click(within(dialog).getByTestId("room-invite-history-all"));
  await userEvent.click(within(dialog).getByTestId("room-invite-submit"));
  await waitFor(() =>
    expect(mocked.inviteRoomPeer).toHaveBeenCalledWith(RID, {
      peer_id: PEER,
      expires_in: 7 * 86400,
      history: true,
    }),
  );
});

test("Invite with no paired instance points to Settings → Peers", async () => {
  mocked.roomPeers.mockResolvedValue({
    peers: [],
    earlier_messages: 0,
    expires_in_choices: [7 * 86400],
    default_expires_in: 7 * 86400,
  });
  open(room(), pageOf([]));
  await screen.findByTestId("room-empty");
  await shareItem("invite");
  expect(await screen.findByTestId("room-invite-no-peers")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: "Open Settings → Peers" })).toHaveAttribute(
    "href",
    "/settings/peers",
  );
  expect(mocked.inviteRoomPeer).not.toHaveBeenCalled();
});

test("a peer is a row of its own; End access asks first and ends its grant", async () => {
  const r = room({ members: [...room().members, peerMember] });
  open(r, pageOf([msg(4, "m_peer", "Can you check the tablet width?")]));
  const list = await openPeople();
  expect(within(list).getByText(/peer · here now · until/)).toBeInTheDocument();
  expect(screen.getByText(/shared with 1 instance/)).toBeInTheDocument();
  const said = screen.getByText("Can you check the tablet width?").closest("article")!;
  expect(within(said).getByText("Peer")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Options for Stephan's lab" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "End access…" }));
  const dialog = await screen.findByRole("dialog", { name: /End Stephan's lab's access/ });
  mocked.endRoomPeer.mockResolvedValue({ state: "revoked" });
  await userEvent.click(within(dialog).getByRole("button", { name: "End access" }));
  await waitFor(() => expect(mocked.endRoomPeer).toHaveBeenCalledWith(RID, GRANT));
});

test("a long message shows its first lines, and Show all opens it; the newest arrives open", async () => {
  const long = "A long letter. ".repeat(80);
  open(room(), pageOf([msg(1, ME, long), msg(2, ME, "short"), msg(3, ME, `${long}!`)]));
  const all = await screen.findByRole("button", { name: "Show all" });
  expect(all).toHaveAttribute("aria-expanded", "false");
  expect(screen.getAllByRole("button", { name: "Show less" })).toHaveLength(1); // the newest
  await userEvent.click(all);
  expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
});

test("a message to a bot that left is one sentence: no reason, no Send again", async () => {
  const refused = disp({ state: "not_sent", reason: "guarded work can't run" });
  const r = room({ dispatches: [refused] });
  r.members[1].left = 5;
  open(r, pageOf([msg(1, ME, "@pixel hello")], [refused]));
  expect(await screen.findByText("pixel left the room before it got this message.")).toBeInTheDocument();
  expect(screen.queryByText(/guarded work/)).toBeNull();
  expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
});

test("Always send now is the room's setting: one press saves it for everyone", async () => {
  open(room(), pageOf([]));
  const box = await screen.findByTestId("room-send-now");
  expect(box).toHaveAttribute("aria-pressed", "false");
  mocked.patchRoom.mockResolvedValue(room({ send_now: true }));
  await userEvent.click(box);
  expect(mocked.patchRoom).toHaveBeenCalledWith(RID, { send_now: true });
  await waitFor(() => expect(box).toHaveAttribute("aria-pressed", "true"));
  // Off is never refused; a message handed over before it is named, not hidden.
  mocked.patchRoom.mockResolvedValue({ ...room({ send_now: false }), on_the_way: 1 });
  await userEvent.click(box);
  expect(await screen.findByText(/One was already on its way and may still go in now/)).toBeInTheDocument();
  expect(box).toHaveAttribute("aria-pressed", "false");
});
