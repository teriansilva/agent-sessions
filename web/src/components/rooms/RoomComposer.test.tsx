/** The room's message box (#2547 P2): files by picker and paste, the cap, a message of files
 *  alone, restoring a sent message, inserting a template, and a send that waits for dictation. */
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { ApiError } from "../../lib/api";
import { readSent } from "../../lib/sentHistory";
import type { RoomMember, RoomPosted } from "../../types/rooms";
import { RoomComposer } from "./RoomComposer";

vi.mock("../../lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/api")>();
  return { ...real, api: { postRoomMessage: vi.fn(), upload: vi.fn() } };
});
import { api } from "../../lib/api";
const mocked = vi.mocked(api);

// The picker itself has its own tests; here it is a button that inserts one template.
vi.mock("../templates/TemplatePickerModal", () => ({
  TemplatePickerModal: ({
    onInsert,
  }: {
    onInsert: (t: unknown, values: Record<string, string>) => void;
  }) => (
    <button
      type="button"
      onClick={() =>
        onInsert(
          {
            body: "Review {{what}} please",
            fields: [{ name: "what", kind: "text" }],
            images: [{ path: "/home/u/.agent-sessions/uploads/20261208-101500-shot.png" }],
          },
          { what: "the page" },
        )
      }
    >
      stub-insert
    </button>
  ),
}));

const dictation = { settled: true, finalizing: false };
vi.mock("../terminal/useDictation", () => ({
  useDictation: () => ({
    supported: true,
    listening: false,
    finalizing: dictation.finalizing,
    micBtnRef: { current: null },
    micHandlers: {},
    settled: () => dictation.settled,
  }),
}));

const RID = "0123456789abcdef0123456789abcdef";
const bot = (id: string, nickname: string): RoomMember => ({
  id,
  kind: "bot",
  nickname,
  joined: 1,
  left: null,
  session_key: `claude-api:${id}`,
});
const PIXEL = bot("m_pixel", "pixel");
const posted = (text: string): RoomPosted => ({
  message: { seq: 1, author: "me", text, ts: 1, dispatch: null },
  dispatches: [],
});

const seen = { posted: vi.fn(), fail: vi.fn(), refused: vi.fn() };
function open(canAddress: RoomMember[] = [PIXEL]) {
  return render(
    <RoomComposer
      roomId={RID}
      canAddress={canAddress}
      onPosted={seen.posted}
      onFail={seen.fail}
      onRefused={seen.refused}
    />,
  );
}
const file = (name: string, type = "application/pdf") => new File(["x"], name, { type });
let n = 0;
beforeEach(() => {
  n = 0;
  localStorage.clear();
  dictation.settled = true;
  dictation.finalizing = false;
  mocked.upload.mockImplementation(async (f: File) => {
    n += 1;
    return { path: `/u/2026120${n}-101500-${f.name}`, name: f.name, stored: `2026120${n}-101500-${f.name}` };
  });
});
afterEach(() => vi.clearAllMocks());

const pick = (files: File[]) =>
  fireEvent.change(screen.getByTestId("room-file-input"), { target: { files } });

test("a picked file is uploaded, shown, and sent with the message to the picked bot", async () => {
  open();
  await userEvent.click(screen.getByRole("button", { name: "Attach files" }));
  pick([file("plan.pdf")]);
  expect(await screen.findByTestId("room-attachment")).toHaveTextContent("plan.pdf");
  await userEvent.click(screen.getByRole("button", { name: "@pixel" }));
  mocked.postRoomMessage.mockResolvedValue(posted("read it"));
  await userEvent.type(screen.getByTestId("room-box"), "read it{Enter}");
  await waitFor(() =>
    expect(mocked.postRoomMessage).toHaveBeenCalledWith(RID, "read it", ["m_pixel"], [
      "20261201-101500-plan.pdf",
    ]),
  );
  await waitFor(() => expect(screen.queryByTestId("room-attachment")).toBeNull());
  expect(seen.posted).toHaveBeenCalledTimes(1);
});

test("files alone are a message: Send is on with an empty box", async () => {
  open();
  expect(screen.getByTestId("room-send")).toBeDisabled();
  pick([file("plan.pdf")]);
  await screen.findByTestId("room-attachment");
  expect(screen.getByTestId("room-send")).toBeEnabled();
  mocked.postRoomMessage.mockResolvedValue(posted(""));
  await userEvent.click(screen.getByTestId("room-send"));
  await waitFor(() =>
    expect(mocked.postRoomMessage).toHaveBeenCalledWith(RID, "", [], ["20261201-101500-plan.pdf"]),
  );
});

test("a message carries at most four files, and says so", async () => {
  open();
  pick(["a", "b", "c", "d", "e"].map((x) => file(`${x}.txt`, "text/plain")));
  await waitFor(() => expect(screen.getAllByTestId("room-attachment")).toHaveLength(4));
  expect(mocked.upload).toHaveBeenCalledTimes(4);
  expect(screen.getByTestId("room-compose-note")).toHaveTextContent("at most 4 files");
  expect(screen.getByRole("button", { name: "Attach files" })).toBeDisabled();
});

test("a file can be taken off again before sending", async () => {
  open();
  pick([file("a.txt"), file("b.txt")]);
  await waitFor(() => expect(screen.getAllByTestId("room-attachment")).toHaveLength(2));
  await userEvent.click(screen.getByRole("button", { name: "Remove a.txt" }));
  expect(screen.getAllByTestId("room-attachment")).toHaveLength(1);
  mocked.postRoomMessage.mockResolvedValue(posted(""));
  await userEvent.click(screen.getByTestId("room-send"));
  await waitFor(() =>
    expect(mocked.postRoomMessage).toHaveBeenCalledWith(RID, "", [], ["20261202-101500-b.txt"]),
  );
});

test("a pasted file becomes an attachment; pasted text stays text", async () => {
  open();
  const box = screen.getByTestId("room-box");
  const f = file("shot.png", "image/png");
  fireEvent.paste(box, {
    clipboardData: { items: [{ kind: "file", getAsFile: () => f }], files: [f], getData: () => "" },
  });
  expect(await screen.findByTestId("room-attachment")).toHaveTextContent("shot.png");
  fireEvent.paste(box, { clipboardData: { items: [], files: [], getData: () => "hello" } });
  expect(mocked.upload).toHaveBeenCalledTimes(1);
});

test("a file too large says so and attaches nothing", async () => {
  open();
  mocked.upload.mockRejectedValue(new ApiError(413, "too large"));
  pick([file("big.bin")]);
  await waitFor(() =>
    expect(screen.getByTestId("room-compose-note")).toHaveTextContent("big.bin: file too large"),
  );
  expect(screen.queryByTestId("room-attachment")).toBeNull();
});

test("Send waits while a file is still uploading", async () => {
  open();
  let done!: (v: { path: string; name: string; stored: string }) => void;
  mocked.upload.mockReturnValue(new Promise((r) => (done = r)));
  pick([file("plan.pdf")]);
  await userEvent.type(screen.getByTestId("room-box"), "read it");
  expect(await screen.findByTestId("room-uploading")).toBeInTheDocument();
  expect(screen.getByTestId("room-send")).toBeDisabled();
  await userEvent.type(screen.getByTestId("room-box"), "{Enter}");
  expect(mocked.postRoomMessage).not.toHaveBeenCalled();
  await act(async () => done({ path: "/u/x", name: "plan.pdf", stored: "20261201-101500-plan.pdf" }));
  expect(screen.getByTestId("room-send")).toBeEnabled();
});

test("a sent message is kept on this device and can be restored into the box, files included", async () => {
  open();
  expect(screen.queryByRole("button", { name: "Sent messages" })).toBeNull();
  pick([file("plan.pdf")]);
  await screen.findByTestId("room-attachment");
  mocked.postRoomMessage.mockResolvedValue(posted("first draft"));
  await userEvent.type(screen.getByTestId("room-box"), "first draft{Enter}");
  await waitFor(() => expect(screen.getByTestId("room-box")).toHaveValue(""));
  expect(readSent()[0]).toMatchObject({
    text: "first draft",
    attachments: ["20261201-101500-plan.pdf"],
    session: `room:${RID}`,
    confirmed: true,
  });
  await userEvent.click(screen.getByRole("button", { name: "Sent messages" }));
  await userEvent.click(await screen.findByRole("button", { name: /restore/i }));
  expect(screen.getByTestId("room-box")).toHaveValue("first draft");
  expect(screen.getByTestId("room-attachment")).toHaveTextContent("plan.pdf");
  expect(mocked.postRoomMessage).toHaveBeenCalledTimes(1); // restoring sends nothing
});

test("a message that failed to post stays in the sent list as unconfirmed", async () => {
  open();
  mocked.postRoomMessage.mockRejectedValue(new ApiError(503, "the rooms store is unavailable"));
  await userEvent.type(screen.getByTestId("room-box"), "do not lose me{Enter}");
  await waitFor(() => expect(seen.fail).toHaveBeenCalledTimes(1));
  expect(screen.getByTestId("room-box")).toHaveValue("do not lose me");
  expect(readSent()[0]).toMatchObject({ text: "do not lose me", confirmed: false });
});

test("a template is inserted into the box with its pictures; nothing is sent", async () => {
  open();
  await userEvent.type(screen.getByTestId("room-box"), "context");
  await userEvent.click(screen.getByRole("button", { name: "Use a template" }));
  await userEvent.click(screen.getByRole("button", { name: "stub-insert" }));
  expect(screen.getByTestId("room-box")).toHaveValue("context\n\nReview the page please");
  expect(screen.getByTestId("room-attachment")).toHaveTextContent("shot.png");
  expect(mocked.postRoomMessage).not.toHaveBeenCalled();
});

test("a send pressed while dictation still owes words waits, then goes once", async () => {
  dictation.settled = false;
  dictation.finalizing = true;
  const view = open();
  mocked.postRoomMessage.mockResolvedValue(posted("spoken words"));
  const box = screen.getByTestId("room-box");
  await userEvent.type(box, "spoken{Enter}");
  expect(mocked.postRoomMessage).not.toHaveBeenCalled();
  await userEvent.type(box, " words"); // the tail lands while the engine is still finishing
  expect(mocked.postRoomMessage).not.toHaveBeenCalled();
  dictation.settled = true;
  dictation.finalizing = false;
  view.rerender(
    <RoomComposer
      roomId={RID}
      canAddress={[PIXEL]}
      onPosted={seen.posted}
      onFail={seen.fail}
      onRefused={seen.refused}
    />,
  );
  await waitFor(() => expect(mocked.postRoomMessage).toHaveBeenCalledTimes(1));
  expect(mocked.postRoomMessage).toHaveBeenCalledWith(RID, "spoken words", [], []);
});

test("the mic is there to hold, and a refusal of a picked bot asks for the room again", async () => {
  open();
  expect(screen.getByTestId("room-mic")).toHaveAccessibleName(/hold to talk/);
  await userEvent.click(screen.getByRole("button", { name: "@pixel" }));
  mocked.postRoomMessage.mockRejectedValue(new ApiError(409, "a bot picked in To is not here"));
  await userEvent.type(screen.getByTestId("room-box"), "hi{Enter}");
  await waitFor(() => expect(seen.refused).toHaveBeenCalledTimes(1));
});

test("a bot named in one message is asked by the next one too, until it is let go", async () => {
  open();
  mocked.postRoomMessage.mockResolvedValue(posted("x"));
  const box = screen.getByTestId("room-box");
  await userEvent.type(box, "@pixel look{Enter}");
  await waitFor(() => expect(box).toHaveValue(""));
  await userEvent.type(box, "plan it first{Enter}");
  await waitFor(() =>
    expect(mocked.postRoomMessage).toHaveBeenLastCalledWith(RID, "plan it first", ["m_pixel"], []),
  );
  await waitFor(() => expect(box).toHaveValue(""));
  const chip = screen.getByRole("button", { name: "@pixel" });
  expect(chip).toHaveAttribute("aria-pressed", "true");
  await userEvent.click(chip);
  await userEvent.type(box, "just a note{Enter}");
  await waitFor(() =>
    expect(mocked.postRoomMessage).toHaveBeenLastCalledWith(RID, "just a note", [], []),
  );
  expect(await screen.findByText(/No bot was asked/)).toBeInTheDocument();
});

test("a bot let go, or picked instead, while a message is on its way stays that way", async () => {
  let arrive!: (out: RoomPosted) => void;
  mocked.postRoomMessage.mockImplementationOnce(() => new Promise((done) => (arrive = done)));
  open([PIXEL, bot("m_quill", "quill")]);
  const pixel = screen.getByRole("button", { name: "@pixel" });
  const quill = screen.getByRole("button", { name: "@quill" });
  await userEvent.click(pixel);
  await userEvent.type(screen.getByTestId("room-box"), "first");
  await userEvent.click(screen.getByTestId("room-send"));
  await userEvent.click(pixel); // off
  await userEvent.click(quill); // instead
  await act(async () => arrive(posted("first")));
  expect(pixel).toHaveAttribute("aria-pressed", "false");
  expect(quill).toHaveAttribute("aria-pressed", "true");
  mocked.postRoomMessage.mockResolvedValueOnce(posted("second"));
  await userEvent.type(screen.getByTestId("room-box"), "second{Enter}");
  expect(mocked.postRoomMessage).toHaveBeenLastCalledWith(RID, "second", ["m_quill"], []);
});
