/** Add a bot (#2527 P1): one operation id per bot. An outcome that is not known to be "nothing
 *  was stored" keeps the id and the request as sent, so Try again completes the same bot; only
 *  a refusal made before the bot was recorded starts a new operation (Hermes on PR #2535). */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";

import type { Room, RoomMember } from "../../types/rooms";
import { DEFAULT_BOT_GUARDRAILS } from "../../lib/roomGuardrails";
import { AddBot } from "./AddBot";

vi.mock("../../lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/api")>();
  return {
    ...real,
    api: {
      addRoomBot: vi.fn(),
      specialists: vi.fn(() => new Promise(() => {})),
      templates: vi.fn(() => Promise.resolve({ templates: [] })),
    },
  };
});
const picker = vi.hoisted(() => ({ projects: [] as unknown[] }));
vi.mock("../../app/useProjectPicker", () => ({
  useProjectPicker: () => ({ projects: picker.projects, fresh: true, failed: false }),
}));
const roster = vi.hoisted(() => ({ canBypass: true }));
vi.mock("../../app/config", () => ({
  useConfig: () => ({ default_project: "/w/shop", new_session_engines: ["claude-api"] }),
}));
vi.mock("../../app/engineRoster", () => ({
  useEngineRoster: () => ({
    engines: [{ id: "claude-api", api: { can_bypass: roster.canBypass } }],
    loaded: true,
  }),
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

afterEach(() => {
  vi.clearAllMocks();
  picker.projects = [];
  roster.canBypass = true;
});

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

// ── Works in, and tool requests (#2527) ─────────────────────────────────────────────────────
const project = (id: string, name: string, default_folder: string) => ({
  id,
  name,
  color: "#38bdf8",
  folders: default_folder ? [default_folder] : [],
  default_folder,
  archived: false,
  created_at: 0,
});

test("with a project, the bot starts in the project's default folder", async () => {
  picker.projects = [project("p1", "Shop web", "/w/shop-web"), project("p2", "Docs", "/w/docs")];
  await fill();
  expect(screen.getByTestId("bot-project-folder")).toHaveTextContent("/w/shop-web");
  await userEvent.selectOptions(screen.getByTestId("bot-project"), "p2");
  mocked.addRoomBot.mockResolvedValueOnce(PIXEL);
  await userEvent.click(screen.getByTestId("bot-add"));
  await waitFor(() => expect(mocked.addRoomBot).toHaveBeenCalled());
  expect(sent(0).cwd).toBe("/w/docs");
});

test("a project without a folder is not offered; with none, the form asks for a folder", async () => {
  picker.projects = [project("p1", "Legacy", "")];
  await fill();
  expect(screen.queryByTestId("bot-project")).toBeNull();
  expect(screen.getByTestId("bot-folder")).toHaveValue("/w/shop");
});

test("A folder is the other choice, and it wins over the project", async () => {
  picker.projects = [project("p1", "Shop web", "/w/shop-web")];
  await fill();
  await userEvent.click(screen.getByRole("radio", { name: "A folder" }));
  const folder = screen.getByTestId("bot-folder");
  await userEvent.clear(folder);
  await userEvent.type(folder, "/w/notes");
  mocked.addRoomBot.mockResolvedValueOnce(PIXEL);
  await userEvent.click(screen.getByTestId("bot-add"));
  await waitFor(() => expect(mocked.addRoomBot).toHaveBeenCalled());
  expect(sent(0).cwd).toBe("/w/notes");
});

test("asking first is the default: the request carries no skip field", async () => {
  await fill();
  expect(screen.getByRole("radio", { name: "Asks me first" })).toBeChecked();
  mocked.addRoomBot.mockResolvedValueOnce(PIXEL);
  await userEvent.click(screen.getByTestId("bot-add"));
  await waitFor(() => expect(mocked.addRoomBot).toHaveBeenCalled());
  expect("skip_approvals" in sent(0)).toBe(false);
});

test("Skips approvals is the owner's explicit pick, says what it means, and is sent as true", async () => {
  await fill();
  await userEvent.click(screen.getByRole("radio", { name: "Skips approvals" }));
  expect(screen.getByTestId("bot-approvals-note")).toHaveTextContent("without asking you first");
  mocked.addRoomBot.mockResolvedValueOnce(PIXEL);
  await userEvent.click(screen.getByTestId("bot-add"));
  await waitFor(() => expect(mocked.addRoomBot).toHaveBeenCalled());
  expect(sent(0).skip_approvals).toBe(true);
});

test("an agent that cannot skip approvals offers only asking", async () => {
  roster.canBypass = false;
  await fill();
  expect(screen.queryByRole("radio", { name: "Skips approvals" })).toBeNull();
  expect(screen.getByTestId("bot-approvals-note")).toHaveTextContent("cannot skip approvals");
});

// ── A paired instance's room (#2597): my own bot, which runs here ──────────────────────────
test("my bot in a peer's room: answers only me by default, never skips approvals, says so", async () => {
  const add = vi.fn().mockResolvedValue({ id: "b1", nickname: "scout" });
  const onAdded = vi.fn();
  render(
    <AddBot
      room={null}
      peer={{ hostName: "Marcus' BattleLab", roomTitle: "Checkout", nicknames: ["pixel"], add }}
      onAdded={onAdded}
      onCancel={() => undefined}
    />,
  );
  expect(screen.queryByRole("radio", { name: "Skips approvals" })).toBeNull();
  expect(screen.getByRole("radio", { name: "Only me" })).toBeChecked();
  expect(screen.getByTestId("peer-bot-warning")).toHaveTextContent(
    "it always asks before a tool, in its session here",
  );
  await userEvent.type(screen.getByTestId("bot-nickname"), "pixel");
  expect(screen.getByText("@pixel is already in this room.")).toBeInTheDocument();
  await userEvent.clear(screen.getByTestId("bot-nickname"));
  await userEvent.type(screen.getByTestId("bot-nickname"), "scout");
  await userEvent.click(screen.getByTestId("bot-add"));
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith({ id: "b1", nickname: "scout" }));
  expect(add.mock.calls[0][0]).toEqual({
    operation_id: expect.any(String),
    nickname: "scout",
    cwd: "/w/shop",
    answers_to: "only_me",
    engine: "claude-api",
  });
  expect(mocked.addRoomBot).not.toHaveBeenCalled();
});

test("a peer's bot recorded whose session did not start keeps its operation", async () => {
  const add = vi
    .fn()
    .mockRejectedValueOnce(new ApiError(502, "the session did not start", { detail: "x", bot: {} }))
    .mockResolvedValueOnce({ id: "b1", nickname: "scout" });
  render(
    <AddBot
      room={null}
      peer={{ hostName: "H", roomTitle: "Checkout", nicknames: [], add }}
      onAdded={() => undefined}
      onCancel={() => undefined}
    />,
  );
  await userEvent.type(screen.getByTestId("bot-nickname"), "scout");
  await userEvent.click(screen.getByTestId("bot-add"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Try again finishes this same bot");
  await userEvent.click(screen.getByTestId("bot-add"));
  await waitFor(() => expect(add).toHaveBeenCalledTimes(2));
  expect(add.mock.calls[1][0]).toEqual(add.mock.calls[0][0]);
});

test("its own guardrails are optional, sent trimmed when written, and absent when not (#2605)", async () => {
  await fill();
  mocked.addRoomBot.mockResolvedValueOnce(PIXEL);
  await userEvent.click(screen.getByTestId("bot-add"));
  await waitFor(() => expect(mocked.addRoomBot).toHaveBeenCalledTimes(1));
  expect(sent(0)).not.toHaveProperty("guardrails");
});

test("written guardrails go with the bot; Insert default fills the bot's own default", async () => {
  await fill();
  await userEvent.click(screen.getByTestId("bot-guardrails-default"));
  expect(screen.getByTestId("bot-guardrails-text")).toHaveValue(DEFAULT_BOT_GUARDRAILS);
  await userEvent.type(screen.getByTestId("bot-guardrails-text"), "  ");
  mocked.addRoomBot.mockResolvedValueOnce(PIXEL);
  await userEvent.click(screen.getByTestId("bot-add"));
  await waitFor(() => expect(mocked.addRoomBot).toHaveBeenCalledTimes(1));
  expect(sent(0).guardrails).toBe(DEFAULT_BOT_GUARDRAILS);
});

test("it is a modal dialog: Escape cancels it, but not while a folder is being picked", async () => {
  const onCancel = vi.fn();
  render(<AddBot room={ROOM} onAdded={vi.fn()} onCancel={onCancel} />);
  expect(screen.getByRole("dialog")).toHaveAttribute("aria-modal", "true");
  await userEvent.keyboard("{Escape}");
  expect(onCancel).toHaveBeenCalledTimes(1);
});
