import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { appendSent, readSent, sentKey } from "../lib/sentHistory";
import type { PublicSnapshot, PublicTurn, VisitorShare } from "./publicApi";

// #2518 P1: the public composer's tools — files, sent messages with Restore (expired attachments
// struck, never dropped), and Always send now, which presses only this link's own queued message.
const api = vi.hoisted(() => ({
  unlock: vi.fn(),
  share: vi.fn(),
  setName: vi.fn(),
  session: vi.fn(),
  events: vi.fn(),
  turn: vi.fn(),
  interrupt: vi.fn(),
  sendNow: vi.fn(),
  upload: vi.fn(),
}));
vi.mock("./publicApi", async (orig) => ({
  ...(await orig<typeof import("./publicApi")>()),
  publicApi: api,
}));

const { PublicError } = await import("./publicApi");
const { Composer, EXPIRED_HINT } = await import("./Composer");
const { ApiView } = await import("./ApiView");
const { autoSendNowTarget, readAlwaysSendNow, writeAlwaysSendNow } = await import("./alwaysSendNow");

const HELD = "20261207-101010-shared-file.log";
const GONE = "20261206-090909-shared-file.csv";
const KEY = sentKey("LINK-A");

function share(over: Partial<VisitorShare> = {}): VisitorShare {
  return {
    link: "LINK-A",
    kind: "api",
    mode: "send",
    title: "Fix the auth redirect loop",
    expires_at: null,
    name: "Alex",
    name_required: false,
    ...over,
  };
}

function snap(over: Partial<PublicSnapshot> = {}): PublicSnapshot {
  return {
    link: "LINK-A",
    revision: 1,
    event_cursor: 1,
    state: "idle",
    active_turn: null,
    turns: [],
    omitted_turns: 0,
    pending_requests: [],
    read_only: false,
    images: true,
    files: true,
    held_uploads: [HELD],
    can_send: true,
    mission_held: false,
    ...over,
  };
}

function turn(over: Partial<PublicTurn>): PublicTurn {
  return {
    turn_id: "q1",
    state: "queued",
    delivery: null,
    text: "my queued message",
    reply: null,
    reply_ts: null,
    reply_truncated: false,
    tools: [],
    tools_truncated: false,
    author: { name: "Alex", via: "public_link" },
    mine: true,
    ...over,
  };
}

function renderComposer(s: PublicSnapshot = snap()) {
  const onSent = vi.fn(async () => {});
  const view = render(
    <Composer
      share={share()}
      csrf="c1"
      snap={s}
      onShare={vi.fn()}
      onSent={onSent}
      onRecheck={vi.fn(async () => {})}
      refused={() => false}
    />,
  );
  return { onSent, view };
}

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  localStorage.clear();
});

describe("sent messages and Restore", () => {
  test("Restore puts the words back and strikes an attachment this link no longer holds", async () => {
    appendSent(
      { text: "read both logs", attachments: [HELD, GONE], labels: ["trace.log", "data.csv"], session: null },
      KEY,
    );
    renderComposer();
    await userEvent.click(screen.getByRole("button", { name: "Sent messages" }));
    const panel = screen.getByTestId("share-sent");
    expect(panel).toHaveTextContent("read both logs · 2 files");
    await userEvent.click(within(panel).getByRole("button", { name: "Restore" }));
    expect(screen.getByLabelText("Message the agent")).toHaveValue("read both logs");
    const pills = within(screen.getByRole("list", { name: "Attachments" })).getAllByRole("listitem");
    expect(pills.map((p) => p.textContent)).toEqual(["trace.log", "data.csvexpiredre-attach"]);
    expect(pills[1]).toHaveAttribute("data-expired");
    expect(pills[0]).not.toHaveAttribute("data-expired");
    // Never sent with an attachment the link no longer has, and never sent without it silently.
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(EXPIRED_HINT);
    expect(api.turn).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Remove data.csv" }));
    api.turn.mockResolvedValueOnce({ state: "running" });
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(api.turn).toHaveBeenCalledTimes(1));
    expect(api.turn.mock.calls[0][1]).toMatchObject({ text: "read both logs", attachments: [HELD] });
  });

  test("re-attach replaces the expired pill with the file picked again", async () => {
    appendSent({ text: "the csv", attachments: [GONE], labels: ["data.csv"], session: null }, KEY);
    renderComposer();
    await userEvent.click(screen.getByRole("button", { name: "Sent messages" }));
    await userEvent.click(screen.getByRole("button", { name: "Restore" }));
    api.upload.mockResolvedValueOnce({ stored: HELD, image: null, mime: "application/octet-stream" });
    await userEvent.click(screen.getByRole("button", { name: "re-attach" }));
    await userEvent.upload(screen.getByTestId("share-file-input"), new File(["a,b"], "data-v2.csv"));
    await waitFor(() => expect(api.upload).toHaveBeenCalledWith("c1", expect.any(File), "data-v2.csv"));
    const pills = within(screen.getByRole("list", { name: "Attachments" })).getAllByRole("listitem");
    expect(pills.map((p) => p.textContent)).toEqual(["data-v2.csv"]);
  });

  test("an unconfirmed send restored unchanged keeps its retry key; each send is recorded once", async () => {
    renderComposer();
    await userEvent.type(screen.getByLabelText("Message the agent"), "maybe landed");
    api.turn.mockRejectedValueOnce(new PublicError(503, "try again"));
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await screen.findByRole("alert");
    const [entry] = readSent(KEY);
    expect(entry).toMatchObject({ text: "maybe landed", confirmed: false });
    await userEvent.clear(screen.getByLabelText("Message the agent"));
    await userEvent.click(screen.getByRole("button", { name: "Sent messages" }));
    await userEvent.click(screen.getByRole("button", { name: "Restore" }));
    api.turn.mockResolvedValueOnce({ state: "running" });
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(api.turn).toHaveBeenCalledTimes(2));
    expect(api.turn.mock.calls[1][1].client_key).toBe(api.turn.mock.calls[0][1].client_key);
    expect(readSent(KEY)).toHaveLength(1);
    expect(readSent(KEY)[0].confirmed).toBe(true);
    expect(readSent()).toEqual([]); // never the operator's device-wide ring
  });

  test("a send refused as expired marks what the next view no longer holds", async () => {
    const { onSent, view } = renderComposer();
    api.upload.mockResolvedValueOnce({ stored: HELD, image: null, mime: "application/octet-stream" });
    await userEvent.upload(screen.getByTestId("share-file-input"), new File(["x"], "trace.log"));
    await screen.findByText("trace.log");
    await userEvent.type(screen.getByLabelText("Message the agent"), "read it");
    api.turn.mockRejectedValueOnce(new PublicError(422, "that attachment expired — re-attach it"));
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(onSent).toHaveBeenCalled());
    view.rerender(
      <Composer
        share={share()}
        csrf="c1"
        snap={snap({ held_uploads: [] })}
        onShare={vi.fn()}
        onSent={onSent}
        onRecheck={vi.fn(async () => {})}
        refused={() => false}
      />,
    );
    await waitFor(() => expect(screen.getByText("trace.log").closest("li")).toHaveAttribute("data-expired"));
  });
});

describe("files", () => {
  test("a files engine attaches any file, named by the visitor's own file name", async () => {
    renderComposer();
    const input = screen.getByTestId("share-file-input");
    expect(input).not.toHaveAttribute("accept");
    expect(screen.getByRole("button", { name: "Attach files" })).toBeInTheDocument();
    api.upload.mockResolvedValueOnce({ stored: HELD, image: null, mime: "application/octet-stream" });
    await userEvent.upload(input, new File(["x"], "trace.log"));
    await waitFor(() => expect(api.upload).toHaveBeenCalledWith("c1", expect.any(File), "trace.log"));
    const pill = (await screen.findByText("trace.log")).closest("li")!;
    expect(pill.querySelector("img")).toBeNull(); // a file is never previewed as a picture
  });

  test("an images-only engine still offers images only", () => {
    renderComposer(snap({ files: false }));
    expect(screen.getByRole("button", { name: "Attach images" })).toBeInTheDocument();
    expect(screen.getByTestId("share-file-input")).toHaveAttribute("accept", "image/png,image/jpeg,image/gif,image/webp");
  });

  test("an upload refused for a busy instance says so", async () => {
    renderComposer();
    api.upload.mockRejectedValueOnce(new PublicError(429, "too many uploads right now — try again in a few seconds"));
    await userEvent.upload(screen.getByTestId("share-file-input"), new File(["x"], "a.log"));
    expect(await screen.findByRole("alert")).toHaveTextContent("too many uploads right now");
  });
});

describe("Always send now", () => {
  test("it presses only this link's own queued message, never another's", () => {
    const running = { active_turn: "t0", state: "running" };
    expect(autoSendNowTarget(snap({ ...running, turns: [turn({ mine: true })] }))).toBe("q1");
    expect(autoSendNowTarget(snap({ ...running, turns: [turn({ mine: false })] }))).toBeNull();
    // Only the head: a later message of this link's waits behind another's.
    expect(
      autoSendNowTarget(snap({ ...running, turns: [turn({ mine: false }), turn({ turn_id: "q2", mine: true })] })),
    ).toBeNull();
    // Nothing running to send it into; already on its way; a refusal waits for a click.
    expect(autoSendNowTarget(snap({ turns: [turn({})] }))).toBeNull();
    expect(autoSendNowTarget(snap({ ...running, turns: [turn({ delivery: "steer" })] }))).toBeNull();
    expect(autoSendNowTarget(snap({ ...running, turns: [turn({ delivery: "interrupt_failed" })] }))).toBeNull();
    expect(autoSendNowTarget(snap({ ...running, can_send: false, turns: [turn({})] }))).toBeNull();
  });

  function view(turns: PublicTurn[]) {
    api.session.mockResolvedValue(snap({ active_turn: "t0", state: "running", turns }));
    api.events.mockResolvedValue({ link: "LINK-A", revision: 1, next_cursor: 1 });
    api.sendNow.mockResolvedValue({ sent: true });
    return render(
      <ApiView
        unlocked={{ share: share(), csrf: "c1" }}
        onShare={vi.fn()}
        onGone={vi.fn()}
        onExpired={vi.fn()}
        onRecheck={vi.fn(async () => {})}
      />,
    );
  }

  test("on, the view presses Send now for its own head once; off or another's, never", async () => {
    view([turn({ mine: false })]);
    await screen.findByText("my queued message");
    const toggle = screen.getByRole("button", { name: "Always send now" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    await userEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(readAlwaysSendNow("LINK-A")).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(api.sendNow).not.toHaveBeenCalled(); // another link's message
  });

  test("its own queued head is pressed once, with the share token", async () => {
    writeAlwaysSendNow("LINK-A", true);
    view([turn({ mine: true })]);
    await waitFor(() => expect(api.sendNow).toHaveBeenCalledWith("c1", "q1"));
    await new Promise((r) => setTimeout(r, 50));
    expect(api.sendNow).toHaveBeenCalledTimes(1);
  });

  test("a link that is gone forgets its sent messages and the toggle on this device", async () => {
    writeAlwaysSendNow("LINK-A", true);
    appendSent({ text: "hi", attachments: [], session: null }, KEY);
    const onGone = vi.fn();
    api.session.mockRejectedValue(new PublicError(404, "link unavailable"));
    render(
      <ApiView
        unlocked={{ share: share(), csrf: "c1" }}
        onShare={vi.fn()}
        onGone={onGone}
        onExpired={vi.fn()}
        onRecheck={vi.fn(async () => {})}
      />,
    );
    await waitFor(() => expect(onGone).toHaveBeenCalled());
    expect(readSent(KEY)).toEqual([]);
    expect(readAlwaysSendNow("LINK-A")).toBe(false);
  });
});
