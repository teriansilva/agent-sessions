/** A room's public link, visitor side (#2527 P5): a name before writing, the @ list offers only
 *  the bots that answer this visitor, and a view link has no box. */
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import type { PublicRoom, Unlocked, VisitorShare } from "./publicApi";

const api = vi.hoisted(() => ({
  room: vi.fn(),
  roomMessages: vi.fn(),
  postRoomMessage: vi.fn(),
  setName: vi.fn(),
  share: vi.fn(),
  roomSeen: vi.fn(),
}));
vi.mock("./publicApi", async (orig) => ({
  ...(await orig<typeof import("./publicApi")>()),
  publicApi: api,
}));
const { RoomVisitorView } = await import("./RoomVisitorView");

function share(over: Partial<VisitorShare> = {}): VisitorShare {
  return {
    link: "LINK-R",
    kind: "room",
    mode: "send",
    title: "Checkout redesign",
    expires_at: null,
    name: "Alex",
    name_required: false,
    ...over,
  };
}
const ROOM: PublicRoom = {
  title: "Checkout redesign",
  mode: "send",
  can_send: true,
  name_required: false,
  name: "Alex",
  last_seq: 2,
  members: [
    { id: "m-op", kind: "person", name: "Marcus", answers_you: false },
    { id: "m-manni", kind: "bot", name: "manni", answers_you: true },
    { id: "m-mia", kind: "bot", name: "mia", answers_you: true },
    { id: "m-hans", kind: "bot", name: "hans", answers_you: false },
  ],
  working: [],
};
const PAGE = {
  messages: [
    { seq: 1, author: { kind: "person" as const, name: "Marcus", you: false }, text: "Welcome", at: 1 },
    { seq: 2, author: { kind: "visitor" as const, name: "Alex", you: true }, text: "hi", at: 2 },
  ],
  last_seq: 2,
  through: 2,
  more_before: false,
};

const said = (seq: number, text = `m${seq}`) => ({
  seq,
  author: { kind: "person" as const, name: "Marcus", you: false },
  text,
  at: seq,
});
const range = (lo: number, hi: number) => Array.from({ length: hi - lo + 1 }, (_, i) => said(lo + i));

afterEach(() => vi.clearAllMocks());

function show(s: VisitorShare, onShare = vi.fn()) {
  api.room.mockResolvedValue({ ...ROOM, mode: s.mode });
  api.roomMessages.mockResolvedValue(PAGE);
  const unlocked: Unlocked = { share: s, csrf: "CSRF" };
  render(
    <RoomVisitorView
      unlocked={unlocked}
      onShare={onShare}
      onGone={() => undefined}
      onExpired={() => undefined}
      onRecheck={() => Promise.resolve()}
    />,
  );
  return onShare;
}

test("a visitor without a name is asked for one in a dialog before the box (#2759)", async () => {
  const onShare = show(share({ name: null, name_required: true }));
  await screen.findByTestId("room-visitor-guest-bar");
  expect(screen.queryByTestId("room-visitor-composer")).toBeNull();
  expect(screen.queryAllByRole("textbox")).toHaveLength(0);
  await userEvent.click(screen.getByRole("button", { name: "Join to write" }));
  const form = screen.getByTestId("room-visitor-name");
  api.setName.mockResolvedValueOnce({ share: share({ name: "Alex" }) });
  await userEvent.type(form.querySelector("input")!, "Alex");
  await userEvent.click(screen.getByRole("button", { name: "Continue" }));
  await waitFor(() => expect(api.setName).toHaveBeenCalledWith("CSRF", "Alex"));
  expect(onShare).toHaveBeenCalledWith(expect.objectContaining({ name: "Alex" }));
});

test("a named visitor changes their name in the same dialog; Cancel and Escape keep the draft (#2759)", async () => {
  show(share());
  const box = await screen.findByRole("combobox");
  await userEvent.type(box, "a draft");
  const change = screen.getByRole("button", { name: "change name" });

  await userEvent.click(change);
  const dialog = screen.getByTestId("room-visitor-name-dialog");
  expect(within(dialog).getByRole("heading", { name: "Change your name" })).toBeInTheDocument();
  expect(within(dialog).getByLabelText("Your name")).toHaveValue("Alex");
  await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
  expect(screen.queryByTestId("room-visitor-name-dialog")).toBeNull();
  await waitFor(() => expect(change).toHaveFocus());
  expect(box).toHaveValue("a draft");

  await userEvent.click(change);
  fireEvent(screen.getByTestId("room-visitor-name-dialog"), new Event("cancel", { cancelable: true }));
  expect(screen.queryByTestId("room-visitor-name-dialog")).toBeNull();
  await waitFor(() => expect(change).toHaveFocus());
  expect(box).toHaveValue("a draft");
  expect(api.setName).not.toHaveBeenCalled();

  // The same name again still lands in the room's textbox.
  api.setName.mockResolvedValueOnce({ share: share() });
  await userEvent.click(change);
  await userEvent.click(within(screen.getByTestId("room-visitor-name-dialog")).getByRole("button", { name: "Save" }));
  await waitFor(() => expect(box).toHaveFocus());
  expect(api.setName).toHaveBeenCalledWith("CSRF", "Alex");
  expect(box).toHaveValue("a draft");
  expect(screen.queryByTestId("room-visitor-name-dialog")).toBeNull();
});

test("the @ list offers only the bots that answer this visitor", async () => {
  show(share());
  const box = await screen.findByRole("combobox");
  await userEvent.type(box, "@");
  const options = screen.getAllByRole("option").map((o) => o.textContent);
  expect(options).toEqual(["@manni", "@mia"]);
  await userEvent.type(box, "man");
  await userEvent.keyboard("{Enter}");
  expect(box).toHaveValue("@manni ");
  expect(screen.getByTestId("room-visitor-answers").textContent).toContain("@manni, @mia");
  expect(screen.getByTestId("room-visitor-answers").textContent).not.toContain("hans");
});

test("a message is posted with a key, and says which bots it woke", async () => {
  show(share());
  // The production answer's shape: an acknowledgement, not a message.
  api.postRoomMessage.mockResolvedValueOnce({ message: { seq: 3, at: 3 }, woke: ["manni"], skipped: [] });
  const box = await screen.findByRole("combobox");
  await userEvent.type(box, "@manni hi");
  await userEvent.keyboard("{Escape}");
  await userEvent.click(screen.getByTestId("room-visitor-send"));
  await waitFor(() => expect(api.postRoomMessage).toHaveBeenCalledTimes(1));
  const [csrf, body] = api.postRoomMessage.mock.calls[0];
  expect(csrf).toBe("CSRF");
  expect(body.text).toBe("@manni hi");
  expect(typeof body.client_key).toBe("string");
  expect((await screen.findByTestId("room-visitor-posted")).textContent).toContain("@manni will answer.");
});

test("a view link shows the room and no box", async () => {
  show(share({ mode: "view" }));
  expect(await screen.findByText("Welcome")).toBeInTheDocument();
  expect(screen.getByTestId("room-visitor-view-only").textContent).toContain("You can read this room.");
  expect(screen.queryByRole("combobox")).toBeNull();
});

test("a sent message shows from the next read, never from the send's acknowledgement", async () => {
  show(share());
  expect(await screen.findByText("Welcome")).toBeInTheDocument();
  api.postRoomMessage.mockResolvedValueOnce({ message: { seq: 3, at: 3 }, woke: [], skipped: [] });
  api.roomMessages.mockResolvedValueOnce({
    messages: [{ seq: 3, author: { kind: "visitor", name: "Alex", you: true }, text: "on its way", at: 3 }],
    last_seq: 3,
    through: 3,
    more_before: false,
  });
  const box = await screen.findByRole("combobox");
  await userEvent.type(box, "on its way");
  await userEvent.click(screen.getByTestId("room-visitor-send"));
  expect(await screen.findByText("on its way")).toBeInTheDocument();
  // The room is still there: the acknowledgement was never rendered as a message.
  expect(screen.getByText("Welcome")).toBeInTheDocument();
  expect(screen.getByTestId("room-visitor-transcript").querySelectorAll("[data-seq]")).toHaveLength(3);
});

test("catching up reads page after page from where each one ended, not from the room's newest", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    show(share({ mode: "view" }));
    expect(await screen.findByText("Welcome")).toBeInTheDocument();
    // Away long enough to miss more than a page. The server's paging: at most 50 after `after`,
    // `last_seq` the room's end, `through` where the page ends.
    const room = [...PAGE.messages, ...range(3, 103)];
    api.roomMessages.mockImplementation(async (q: { after?: number } = {}) => {
      const rows = room.filter((m) => m.seq > (q.after ?? 0)).slice(0, 50);
      return { messages: rows, last_seq: 103, through: rows.at(-1)?.seq ?? 103, more_before: false };
    });
    await vi.advanceTimersByTimeAsync(3_100); // a poll
    await vi.advanceTimersByTimeAsync(3_100); // and another: an old cursor asks after 103 here
    expect(await screen.findByText("m103")).toBeInTheDocument();
    const afters = api.roomMessages.mock.calls.map(([q]) => q?.after).filter((a) => a !== undefined);
    expect(afters.slice(0, 3)).toEqual([2, 52, 102]);
    expect(screen.getByText("m53")).toBeInTheDocument();
    expect(screen.getByTestId("room-visitor-transcript").querySelectorAll("[data-seq]")).toHaveLength(103);
  } finally {
    vi.useRealTimers();
  }
});

test("a visitor who changes their name is a new reader: what is on screen is reported again", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const place = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ top: 0, bottom: 100, height: 100, left: 0, right: 100, width: 100, x: 0, y: 0 }) as DOMRect,
  );
  try {
    api.room.mockResolvedValue(ROOM);
    api.roomMessages.mockResolvedValue(PAGE);
    api.roomSeen.mockResolvedValue({ moved: true });
    const view = (name: string) => (
      <RoomVisitorView
        unlocked={{ share: share({ name }), csrf: "CSRF" }}
        onShare={() => undefined}
        onGone={() => undefined}
        onExpired={() => undefined}
        onRecheck={() => Promise.resolve()}
      />
    );
    const { rerender } = render(view("Alex"));
    await waitFor(() => expect(api.roomSeen.mock.calls).toEqual([["CSRF", 2]]));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.roomSeen).toHaveBeenCalledTimes(1);
    rerender(view("Tom")); // the same page, link and token, and no new message
    await vi.advanceTimersByTimeAsync(10_000);
    expect(api.roomSeen.mock.calls).toEqual([["CSRF", 2], ["CSRF", 2]]);
  } finally {
    place.mockRestore();
    vi.useRealTimers();
  }
});
