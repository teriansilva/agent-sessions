/** A room a paired instance hosts (#2594, mockup boards 4–6): To offers only the bots that
 *  answer everyone, a post whose answer was lost is asked about by its key and sent again with
 *  the SAME key, the outbox survives a reload in this tab, and access ended forgets it. */
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { ApiError } from "../lib/api";
import { PEER_ROOM_ROUTE, ROOMS_PATH, peerRoomPath } from "../lib/routes";
import type { RemoteRoomEvents, RemoteRoomMessage } from "../types/rooms";
import PeerRoom from "./PeerRoom";

vi.mock("../lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../lib/api")>();
  return {
    ...real,
    api: {
      remoteRooms: vi.fn(),
      remoteRoomEvents: vi.fn(),
      remoteRoomHistory: vi.fn(),
      remoteRoomPost: vi.fn(),
      remoteRoomPostStatus: vi.fn(),
      leaveRemoteRoom: vi.fn(),
    },
  };
});
import { api } from "../lib/api";
const mocked = vi.mocked(api);

// A real peer id: lowercase base32 (federation/identity.peer_id), never hex. "a".repeat(32)
// passes a hex check too, which hid #2527's wrong pattern.
const PEER = "id3mzf6b6e53lnobgrpbehb4mddxdhd6";
const RID = "0123456789abcdef0123456789abcdef";
const PIXEL = "1".repeat(16);
const QUILL = "2".repeat(16);

const events = (messages: RemoteRoomMessage[] = [], over: Partial<RemoteRoomEvents> = {}) =>
  ({
    title: "Checkout redesign",
    read_from: 5,
    last_seq: messages.at(-1)?.seq ?? 4,
    messages,
    withheld: 0,
    dispatches: [],
    members: [
      { handle: "3".repeat(16), kind: "host", here: true },
      { handle: "4".repeat(16), kind: "peer", name: "Stephan's lab", mine: true, here: true },
      { handle: PIXEL, kind: "bot", name: "pixel", answers_everyone: true, ready: true, working: false },
      { handle: QUILL, kind: "bot", name: "quill", answers_everyone: false, ready: true, working: false },
    ],
    next_after: messages.at(-1)?.seq ?? 4,
    more: false,
    next_since: 0,
    more_dispatches: false,
    expires_at: 1_900_000_000,
    ...over,
  }) satisfies RemoteRoomEvents;

const lost = () => new ApiError(504, "the answer was lost", { code: "peer_lost" });
const noGrant = () => new ApiError(404, "this room is not shared", { code: "no_grant" });

beforeEach(() => {
  window.sessionStorage.clear();
  mocked.remoteRooms.mockResolvedValue({
    rooms: [
      {
        peer_id: PEER,
        peer_name: "Marcus' BattleLab",
        room_id: RID,
        title: "Checkout redesign",
        nick: "Stephan's lab",
        expires_at: 1_900_000_000,
        seen_at: 1_800_000_000,
        connected: true,
      },
    ],
  });
  mocked.remoteRoomEvents.mockResolvedValue(events());
});
afterEach(() => vi.clearAllMocks());
/** One of the bar's actions. jsdom measures nothing, so none is folded into the menu. */
const press = async (id: string) =>
  userEvent.click(
    await waitFor(() => {
      const el = document.querySelector<HTMLElement>(`[data-head-action="${id}"]`);
      expect(el).toBeEnabled();
      return el!;
    }),
  );

function open() {
  return render(
    <MemoryRouter initialEntries={[peerRoomPath(PEER, RID)]}>
      <Routes>
        <Route path={PEER_ROOM_ROUTE} element={<PeerRoom />} />
        <Route path={ROOMS_PATH} element={<p>rooms list</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

test("To offers only the bots that answer everyone; the joined line says history was not shared", async () => {
  open();
  const to = await screen.findByRole("group", { name: "To" });
  expect(within(to).getByRole("button", { name: "@pixel" })).toBeInTheDocument();
  expect(within(to).queryByRole("button", { name: /quill/ })).toBeNull();
  expect(within(to).getByText(/quill answers only its owner/)).toBeInTheDocument();
  expect(screen.getByTestId("peer-room-joined")).toHaveTextContent(
    "earlier messages were not shared",
  );
  expect(screen.getByText(/Hosted by Marcus' BattleLab/)).toBeInTheDocument();
});

test("a full member list says the room may have more; a shorter one does not", async () => {
  const many = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      handle: String(i).padStart(16, "0"),
      kind: "bot" as const,
      name: `b${i}`,
      answers_everyone: true,
      ready: true,
      working: false,
    }));
  mocked.remoteRoomEvents.mockResolvedValue(events([], { members: many(199) }));
  const { unmount } = open();
  await screen.findByRole("group", { name: "To" });
  await press("people");
  expect(screen.queryByText(/the room may have more/)).toBeNull();
  unmount();
  mocked.remoteRoomEvents.mockResolvedValue(events([], { members: many(200) }));
  open();
  await press("people");
  expect(await screen.findByText(/the room may have more/)).toBeInTheDocument();
});

test("a post whose answer was lost is checked by its key, then sent again with the same key", async () => {
  const user = userEvent.setup();
  mocked.remoteRoomPost.mockRejectedValueOnce(lost());
  mocked.remoteRoomPostStatus.mockResolvedValue({ known: false, seq: null });
  open();
  await screen.findByRole("group", { name: "To" });
  await user.click(screen.getByRole("button", { name: "@pixel" }));
  await user.type(screen.getByRole("textbox", { name: "Message" }), "Thanks, I'll test it");
  await user.click(screen.getByRole("button", { name: "Send to pixel" }));

  const row = await screen.findByTestId("peer-room-outbox");
  await waitFor(() => expect(row).toHaveAttribute("data-outbox", "unknown"));
  expect(row).toHaveTextContent("Not found on the host yet");
  const first = mocked.remoteRoomPost.mock.calls[0][2];
  expect(first).toMatchObject({ text: "Thanks, I'll test it", to: [PIXEL] });
  expect(mocked.remoteRoomPostStatus).toHaveBeenCalledWith(PEER, RID, first.client_key);
  // Kept in this tab while unconfirmed, never anywhere else.
  expect(window.sessionStorage.getItem(`rooms.outbox.${PEER}.${RID}`)).toContain(first.client_key);

  mocked.remoteRoomPost.mockResolvedValueOnce({ seq: 5, dispatched: 1 });
  await user.click(within(row).getByRole("button", { name: "Send again" }));
  await waitFor(() => expect(screen.queryByTestId("peer-room-outbox")).toBeNull());
  expect(mocked.remoteRoomPost.mock.calls[1][2].client_key).toBe(first.client_key);
  expect(window.sessionStorage.getItem(`rooms.outbox.${PEER}.${RID}`)).toBeNull();
});

test("a definite refusal hands the text back and keeps nothing", async () => {
  const user = userEvent.setup();
  mocked.remoteRoomPost.mockRejectedValueOnce(
    new ApiError(409, "a bot you picked can't be addressed from here any more", { code: "conflict" }),
  );
  open();
  await screen.findByRole("group", { name: "To" });
  const box = screen.getByRole("textbox", { name: "Message" });
  await user.type(box, "hello");
  await user.click(screen.getByRole("button", { name: "Send" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("can't be addressed");
  expect(box).toHaveValue("hello");
  expect(screen.queryByTestId("peer-room-outbox")).toBeNull();
});

test("an unconfirmed message kept by the tab is asked about on open, and found", async () => {
  window.sessionStorage.setItem(
    `rooms.outbox.${PEER}.${RID}`,
    JSON.stringify([
      { key: "k".repeat(32), text: "kept", to: [], toNames: [], ts: 1_800_000_000, state: "sending" },
    ]),
  );
  mocked.remoteRoomPostStatus.mockResolvedValue({ known: true, seq: 7 });
  open();
  await waitFor(() =>
    expect(mocked.remoteRoomPostStatus).toHaveBeenCalledWith(PEER, RID, "k".repeat(32)),
  );
  await waitFor(() => expect(screen.queryByTestId("peer-room-outbox")).toBeNull());
});

test("access ended shows the ended board and forgets the outbox", async () => {
  window.sessionStorage.setItem(
    `rooms.outbox.${PEER}.${RID}`,
    JSON.stringify([
      { key: "k".repeat(32), text: "kept", to: [], toNames: [], ts: 1, state: "unknown" },
    ]),
  );
  mocked.remoteRoomEvents.mockRejectedValue(noGrant());
  open();
  expect(await screen.findByTestId("peer-room-ended")).toHaveTextContent(
    "your unconfirmed messages for it are forgotten",
  );
  expect(window.sessionStorage.getItem(`rooms.outbox.${PEER}.${RID}`)).toBeNull();
});

test("a bot's work shows as a coarse state, and an answered message shows none", async () => {
  mocked.remoteRoomEvents.mockResolvedValue(
    events(
      [
        { seq: 5, ts: 1, author: { kind: "peer", name: "Stephan's lab", mine: true }, text: "a", to: [PIXEL], files: [], reply: false },
        { seq: 6, ts: 2, author: { kind: "host", name: null, mine: false }, text: "b", to: [PIXEL], files: ["build.zip"], reply: false },
      ],
      {
        dispatches: [
          { seq: 5, bot: PIXEL, state: "answered", reply_seq: 7, mark: 3 },
          { seq: 6, bot: PIXEL, state: "working", reply_seq: null, mark: 4 },
        ],
      },
    ),
  );
  open();
  const host = (await screen.findByText("b")).closest("article")!;
  expect(within(host).getByText("Working")).toBeInTheDocument();
  expect(within(host).getByText(/build.zip · name only/)).toBeInTheDocument();
  const mine = screen.getByText("a").closest("article")!;
  expect(within(mine).getByText("You")).toBeInTheDocument();
  expect(within(mine).queryByText("Working")).toBeNull();
});

test("Leave asks first, then goes back to the rooms list", async () => {
  const user = userEvent.setup();
  mocked.leaveRemoteRoom.mockResolvedValue({ left: true });
  open();
  await press("leave");
  await user.click(screen.getByRole("button", { name: "Leave" }));
  expect(await screen.findByText("rooms list")).toBeInTheDocument();
  expect(mocked.leaveRemoteRoom).toHaveBeenCalledWith(PEER, RID);
});

test("a hidden tab does not poll, and a poll never overlaps the one still out", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    open();
    await screen.findByRole("group", { name: "To" });
    const first = mocked.remoteRoomEvents.mock.calls.length;

    // Hidden: three poll periods pass, nothing is read.
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(mocked.remoteRoomEvents.mock.calls.length).toBe(first);

    // Visible again, with the host slow: one poll goes out and the next ones wait for it.
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    let release: (v: RemoteRoomEvents) => void = () => undefined;
    mocked.remoteRoomEvents.mockImplementation(
      () => new Promise<RemoteRoomEvents>((r) => (release = r)),
    );
    await vi.advanceTimersByTimeAsync(12_000);
    expect(mocked.remoteRoomEvents.mock.calls.length).toBe(first + 1);
    release(events());
    await vi.advanceTimersByTimeAsync(3_000);
    expect(mocked.remoteRoomEvents.mock.calls.length).toBe(first + 2);
  } finally {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    vi.useRealTimers();
  }
});

test("a post the browser never heard back about keeps its key and is asked about, not handed back", async () => {
  const user = userEvent.setup();
  mocked.remoteRoomPost.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  mocked.remoteRoomPostStatus.mockResolvedValue({ known: true, seq: 6 });
  open();
  await screen.findByRole("group", { name: "To" });
  const box = screen.getByRole("textbox", { name: "Message" });
  await user.type(box, "did it arrive?");
  await user.click(screen.getByRole("button", { name: "Send" }));
  const key = mocked.remoteRoomPost.mock.calls[0][2].client_key;
  await waitFor(() => expect(mocked.remoteRoomPostStatus).toHaveBeenCalledWith(PEER, RID, key));
  await waitFor(() => expect(screen.queryByTestId("peer-room-outbox")).toBeNull());
  expect(box).toHaveValue(""); // never handed back as a draft that would get a new key
  expect(mocked.remoteRoomPost).toHaveBeenCalledTimes(1);
});

test("older history follows the host's cursor past a page it withheld entirely", async () => {
  const user = userEvent.setup();
  mocked.remoteRoomEvents.mockResolvedValue(
    events([], { read_from: 1, last_seq: 60, next_after: 60, withheld: 50 }),
  );
  mocked.remoteRoomHistory
    .mockResolvedValueOnce({ ...events([], { read_from: 1, last_seq: 60, withheld: 50 }), next_before: 11, more_before: true })
    .mockResolvedValueOnce({
      ...events(
        [{ seq: 10, ts: 1, author: { kind: "host", name: null, mine: false }, text: "ten", to: [], files: [], reply: false }],
        { read_from: 1, last_seq: 60 },
      ),
      next_before: 10,
      more_before: true,
    });
  open();
  await user.click(await screen.findByRole("button", { name: "Show earlier messages" }));
  await waitFor(() => expect(mocked.remoteRoomHistory).toHaveBeenLastCalledWith(PEER, RID, 61));
  await user.click(screen.getByRole("button", { name: "Show earlier messages" }));
  await waitFor(() => expect(mocked.remoteRoomHistory).toHaveBeenLastCalledWith(PEER, RID, 11));
  expect(await screen.findByText("ten")).toBeInTheDocument();
});

test("a refused Send again keeps the earlier attempt's key; the host later confirms it", async () => {
  const user = userEvent.setup();
  mocked.remoteRoomPost
    .mockRejectedValueOnce(lost()) // the first attempt's answer is lost
    .mockRejectedValueOnce(
      new ApiError(503, "the instance that hosts this room is not connected", { code: "peer_offline" }),
    );
  mocked.remoteRoomPostStatus.mockResolvedValueOnce({ known: false, seq: null }); // still processing
  open();
  await screen.findByRole("group", { name: "To" });
  const box = screen.getByRole("textbox", { name: "Message" });
  await user.type(box, "on the 820 px one too");
  await user.click(screen.getByRole("button", { name: "Send" }));
  const row = await screen.findByTestId("peer-room-outbox");
  await waitFor(() => expect(row).toHaveAttribute("data-outbox", "unknown"));
  const key = mocked.remoteRoomPost.mock.calls[0][2].client_key;

  await user.click(within(row).getByRole("button", { name: "Send again" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("The earlier attempt may still arrive");
  const kept = screen.getByTestId("peer-room-outbox");
  expect(kept).toHaveAttribute("data-outbox", "unknown");
  expect(box).toHaveValue(""); // never a fresh draft that would get a new key
  expect(window.sessionStorage.getItem(`rooms.outbox.${PEER}.${RID}`)).toContain(key);

  // The original did commit: once the host is back, its key confirms it.
  mocked.remoteRoomPost.mockResolvedValueOnce({ seq: 5, dispatched: 1 });
  await user.click(within(kept).getByRole("button", { name: "Send again" }));
  await waitFor(() => expect(screen.queryByTestId("peer-room-outbox")).toBeNull());
  expect(mocked.remoteRoomPost.mock.calls.map((c) => c[2].client_key)).toEqual([key, key, key]);
});
