/** Arrival toasts (#2668 P4): what shows, what retires it, and that a decision from a toast is
 *  the session card's own decision with honest outcomes and no resend. */
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api: {
    notifications: vi.fn(),
    notificationsWait: vi.fn(),
    markNotificationsRead: vi.fn(),
    structuredSnapshot: vi.fn(),
    structuredDecide: vi.fn(),
    federationRemoteSnapshot: vi.fn(),
    federationRemoteDecide: vi.fn(),
  },
}));
const shares = vi.hoisted(() => ({ level: "send" }));
vi.mock("../../app/remoteShares", () => ({
  useRemoteShares: () => [{ peer_id: "a".repeat(32), grant_id: "g".repeat(20), peer_name: "Ada", level: shares.level, title: "shop" }],
  refreshRemoteShares: vi.fn(),
}));
vi.mock("../../app/engineRoster", async (orig) => ({
  ...(await orig<typeof import("../../app/engineRoster")>()),
  runsInTerminal: (id: string) => (id.endsWith("-api") ? false : true),
  engineName: () => "Codex",
}));

import { ConfigCtx } from "../../app/config";
import { ApiError, api } from "../../lib/api";
import type { AppConfig, PulseNotification, StructuredRequest, StructuredSnapshot } from "../../types/api";
import { BELL_OPENED_EVENT, OPEN_BELL_EVENT, refreshNotifications } from "../pulse/notificationsStore";
import { ToastHost } from "./ToastHost";

const KEY = "codex-api:00000000-0000-4000-8000-000000000001";
let ts = 100;
const row = (id: string, over: Partial<PulseNotification> = {}) =>
  ({ id, ts: ++ts, read: false, title: `title ${id}`, project: "shop", reason: "Waiting for your approval", session_id: "", engine: "", action_id: "", ...over }) as PulseNotification;
const decisionRow = (id: string) => row(id, { needs_you: true, session_id: KEY, engine: "codex-api" });
const request = (over: Partial<StructuredRequest> = {}) =>
  ({ request_id: "r1", turn_id: "t1", kind: "command", choices: ["approve", "always", "reject", "cancel"], payload: { command: "rm -rf build", cwd: "/w/shop" }, risk: { level: "risky", reasons: ["deletes files"] }, ...over }) as StructuredRequest;
const snapshot = (pending: StructuredRequest[]) => ({ pending_requests: pending }) as unknown as StructuredSnapshot;

let rows: PulseNotification[] = [];
const serve = (next: PulseNotification[]) => {
  rows = next;
  vi.mocked(api.notifications).mockImplementation(async () => ({ notifications: rows, unread: rows.filter((r) => !r.read).length }));
};

function mount() {
  return render(
    <MemoryRouter>
      <ConfigCtx.Provider value={{ username: "op" } as AppConfig}>
        <ToastHost />
      </ConfigCtx.Provider>
    </MemoryRouter>,
  );
}

/** Open the app on `initial`, then let a later read bring `next`. */
async function arrive(initial: PulseNotification[], next: PulseNotification[]) {
  serve(initial);
  const view = mount();
  await waitFor(() => expect(api.notifications).toHaveBeenCalled());
  await act(async () => {
    await Promise.resolve();
  });
  serve(next);
  await act(async () => {
    await refreshNotifications();
  });
  return view;
}

beforeEach(() => {
  localStorage.clear();
  ts = 100;
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test("on open, unseen rows show as ONE summary; a reload shows nothing again", async () => {
  serve([{ ...decisionRow("d1"), priority: "act" }, { ...decisionRow("d2"), priority: "act" }, row("u1")]);
  mount();
  expect(await screen.findByTestId("toast-summary")).toHaveTextContent("While you were away: 3 newAct now 2Info 1");
  expect(screen.getAllByTestId("toast")).toHaveLength(1);
  cleanup();
  mount();
  await waitFor(() => expect(api.notifications).toHaveBeenCalledTimes(2));
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.queryByTestId("toast-stack")).toBeNull();
});

test("a row arriving later is a toast; ✕ slides it into the bell without marking it read", async () => {
  await arrive([], [row("n1")]);
  const toast = await screen.findByTestId("toast");
  expect(toast).toHaveTextContent("title n1");
  expect(toast).toHaveTextContent("Waiting for your approval");
  expect(toast).toHaveTextContent("shop");
  expect(screen.getByTestId("toast-stack")).toHaveAttribute("aria-live", "polite");
  fireEvent.click(screen.getByTestId("toast-dismiss"));
  await waitFor(() => expect(screen.queryByTestId("toast-stack")).toBeNull());
  expect(api.markNotificationsRead).not.toHaveBeenCalled();
});

test("at most two on a desktop; the rest are counted into the bell", async () => {
  await arrive([], [row("a"), row("b"), row("c")]);
  await waitFor(() => expect(screen.getAllByTestId("toast")).toHaveLength(2));
  expect(screen.getByTestId("toast-more")).toHaveTextContent("1 more in the bell");
});

// Hermes on #2669: the on-open summary is a card too, so it takes one of the two slots.
test("the on-open summary counts toward the cap: two new rows beside it make one toast and a count", async () => {
  await arrive([row("old")], [row("old"), row("a"), row("b")]);
  await waitFor(() => expect(screen.getByTestId("toast-more")).toHaveTextContent("1 more in the bell"));
  expect(screen.getByTestId("toast-summary")).toBeInTheDocument();
  expect(screen.getAllByTestId("toast")).toHaveLength(2);
});

test("rows that don't fit are ONE counting card, counted by priority, and never counted once they left the bell (#2764)", async () => {
  await arrive([], [row("a"), row("b"), row("c", { ts: 1, priority: "problem" })]);
  const more = await screen.findByTestId("toast-more");
  expect(more).toHaveTextContent("1 more in the bellProblems 1");
  serve([...rows, row("d", { priority: "act" })]);
  await act(async () => {
    await refreshNotifications();
  });
  await waitFor(() => expect(screen.getByTestId("toast-more")).toHaveTextContent("2 more in the bellAct now 1Problems 1"));
  serve(rows.filter((r) => r.id !== "c"));
  await act(async () => {
    await refreshNotifications();
  });
  await waitFor(() => expect(screen.getByTestId("toast-more")).toHaveTextContent("1 more in the bellAct now 1"));
});

test("Open bell asks the bell to open (#2764)", async () => {
  const asked = vi.fn();
  window.addEventListener(OPEN_BELL_EVENT, asked);
  await arrive([], [row("a"), row("b"), row("c")]);
  fireEvent.click(await screen.findByTestId("toast-open-bell"));
  expect(asked).toHaveBeenCalledTimes(1);
  window.removeEventListener(OPEN_BELL_EVENT, asked);
});

test("a row leaving the bell, and the bell opening, retire the toasts", async () => {
  await arrive([], [row("a"), row("b")]);
  await waitFor(() => expect(screen.getAllByTestId("toast")).toHaveLength(2));
  serve([rows[1]]);
  await act(async () => {
    await refreshNotifications();
  });
  await waitFor(() => expect(screen.getAllByTestId("toast")).toHaveLength(1));
  act(() => {
    window.dispatchEvent(new Event(BELL_OPENED_EVENT));
  });
  await waitFor(() => expect(screen.queryByTestId("toast-stack")).toBeNull());
});

test("a decision toast shows the card's facts and gives the card's one-shot choices only", async () => {
  vi.mocked(api.structuredSnapshot).mockResolvedValue(snapshot([request()]));
  vi.mocked(api.structuredDecide).mockResolvedValue({ decision: "approve", handoff: "sent" });
  await arrive([], [decisionRow("d1")]);
  expect(await screen.findByTestId("toast-action")).toHaveTextContent("rm -rf build");
  expect(screen.getByTestId("toast-risk")).toHaveTextContent("Risky: deletes files");
  expect(screen.getByText("Codex asks to run a command")).toBeInTheDocument();
  expect(screen.queryByText(/always/i)).toBeNull();
  expect(screen.queryByText(/stop the turn/i)).toBeNull();
  fireEvent.click(screen.getByTestId("toast-choice-approve"));
  await waitFor(() => expect(screen.getByTestId("toast-outcome")).toHaveTextContent("Done"));
  expect(api.structuredDecide).toHaveBeenCalledWith(KEY, expect.objectContaining({ turn_id: "t1", request_id: "r1", decision: "approve" }));
  expect(vi.mocked(api.structuredDecide).mock.calls[0][1]).not.toHaveProperty("grant");
});

test("a conflict reads 'Already answered' only when the session no longer has the request", async () => {
  vi.mocked(api.structuredSnapshot).mockResolvedValueOnce(snapshot([request()])).mockResolvedValueOnce(snapshot([]));
  vi.mocked(api.structuredDecide).mockRejectedValue(new ApiError(409, "that approval is no longer pending"));
  await arrive([], [decisionRow("d1")]);
  fireEvent.click(await screen.findByTestId("toast-choice-reject"));
  await waitFor(() => expect(screen.getByTestId("toast-outcome")).toHaveTextContent("Already answered"));
});

test("any other refusal shows its reason", async () => {
  vi.mocked(api.structuredSnapshot).mockResolvedValue(snapshot([request()]));
  vi.mocked(api.structuredDecide).mockRejectedValue(new ApiError(409, "the session is busy"));
  await arrive([], [decisionRow("d1")]);
  fireEvent.click(await screen.findByTestId("toast-choice-approve"));
  await waitFor(() => expect(screen.getByTestId("toast-outcome")).toHaveTextContent("Not taken: the session is busy"));
});

test("an unconfirmed outcome says so and is never sent again", async () => {
  vi.mocked(api.structuredSnapshot).mockResolvedValue(snapshot([request()]));
  vi.mocked(api.structuredDecide).mockRejectedValue(new TypeError("network"));
  await arrive([], [decisionRow("d1")]);
  fireEvent.click(await screen.findByTestId("toast-choice-approve"));
  await waitFor(() => expect(screen.getByTestId("toast-outcome")).toHaveTextContent("Outcome unknown — Open to check"));
  expect(screen.queryByTestId("toast-choice-approve")).toBeNull();
  expect(api.structuredDecide).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("toast-open")).toBeInTheDocument();
});

// Hermes on #2669: a 200 is not a delivery. The route answers with the decision's receipt, and a
// receipt whose handoff is "uncertain" (the worker could not confirm the frame) is not Done.
test.each([
  ["an uncertain handoff", { decision: "approve", handoff: "uncertain" }],
  ["a receipt without a handoff", {}],
])("a successful response with %s reads as an unknown outcome, never Done, and is never resent", async (_name, receipt) => {
  vi.mocked(api.structuredSnapshot).mockResolvedValue(snapshot([request()]));
  vi.mocked(api.structuredDecide).mockResolvedValue(receipt);
  await arrive([], [decisionRow("d1")]);
  fireEvent.click(await screen.findByTestId("toast-choice-approve"));
  await waitFor(() => expect(screen.getByTestId("toast-outcome")).toHaveTextContent("Outcome unknown — Open to check"));
  expect(screen.queryByText("Done")).toBeNull();
  expect(screen.queryByTestId("toast-choice-approve")).toBeNull();
  expect(api.structuredDecide).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("toast-open")).toBeInTheDocument();
});

test("no controls until the snapshot confirms the request; an unreadable one leaves Open ›", async () => {
  vi.mocked(api.structuredSnapshot).mockRejectedValue(new ApiError(500, "boom"));
  await arrive([], [decisionRow("d1")]);
  expect(await screen.findByTestId("toast-open")).toHaveAttribute("href", expect.stringContaining("/s/codex-api/"));
  await act(async () => {
    await Promise.resolve();
  });
  expect(screen.queryByTestId("toast-decision")).toBeNull();
});

test("a single question's options are its choices, answered exactly", async () => {
  const question = request({
    kind: "AskUserQuestion",
    choices: ["answer", "reject", "cancel"],
    payload: { input: { questions: [{ question: "Which branch?", options: [{ label: "main" }, { label: "dev" }] }] } },
    risk: null,
  });
  vi.mocked(api.structuredSnapshot).mockResolvedValue(snapshot([question]));
  vi.mocked(api.structuredDecide).mockResolvedValue({ decision: "approve", handoff: "sent" });
  await arrive([], [decisionRow("q1")]);
  expect(await screen.findByText("Which branch?")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "dev" }));
  await waitFor(() =>
    expect(api.structuredDecide).toHaveBeenCalledWith(KEY, expect.objectContaining({ decision: "answer", answers: [{ selected: ["dev"] }] })),
  );
});

// ── a paired instance's session ──────────────────────────────────────────────────────────────
const PEER = "a".repeat(32);
const GRANT = "g".repeat(20);
const OFFER = "Zm9vYmFy-_Zm9vYmFy-_Zm9vYmFy-_07";
const peerRow = (id: string) => row(id, { action_id: `peer-remote-decision:${PEER}:${GRANT}`, title: "Ada: a decision is waiting" });
const peerSnapshot = (over: Record<string, unknown> = {}) => ({
  pending_requests: [{ request_id: "req-7", turn_id: "t-7", kind: "command", summary: "npm test", choices: ["approve", "always", "reject"], offer: OFFER, ...over }],
});

test("a paired session's decision goes the receiving pane's way: its offer, a fresh key, never 'always'", async () => {
  shares.level = "send";
  vi.mocked(api.federationRemoteSnapshot).mockResolvedValue(peerSnapshot() as never);
  vi.mocked(api.federationRemoteDecide).mockResolvedValue({ outcome: "accepted" });
  await arrive([], [peerRow("p1")]);
  expect(await screen.findByTestId("toast-action")).toHaveTextContent("npm test");
  expect(screen.queryByText(/always/i)).toBeNull();
  fireEvent.click(screen.getByTestId("toast-choice-approve"));
  await waitFor(() => expect(screen.getByTestId("toast-outcome")).toHaveTextContent("Done"));
  const [peer, grant, body] = vi.mocked(api.federationRemoteDecide).mock.calls[0];
  expect([peer, grant]).toEqual([PEER, GRANT]);
  expect(body).toMatchObject({ request_id: "req-7", offer: OFFER, choice: "approve" });
  expect(body.client_key).toMatch(/^[0-9a-f-]{36}$/);
});

test("a paired answer that wasn't confirmed says so and is never sent again", async () => {
  shares.level = "send";
  vi.mocked(api.federationRemoteSnapshot).mockResolvedValue(peerSnapshot() as never);
  vi.mocked(api.federationRemoteDecide).mockRejectedValue(new ApiError(504, "lost", { code: "peer_lost" }));
  await arrive([], [peerRow("p1")]);
  fireEvent.click(await screen.findByTestId("toast-choice-reject"));
  await waitFor(() => expect(screen.getByTestId("toast-outcome")).toHaveTextContent("Outcome unknown — Open to check"));
  expect(screen.queryByTestId("toast-choice-reject")).toBeNull();
  expect(api.federationRemoteDecide).toHaveBeenCalledTimes(1);
});

test("below the send level a paired toast only offers Open ›", async () => {
  shares.level = "watch";
  vi.mocked(api.federationRemoteSnapshot).mockResolvedValue(peerSnapshot() as never);
  await arrive([], [peerRow("p1")]);
  expect(await screen.findByTestId("toast-decision")).toBeInTheDocument();
  expect(screen.queryByTestId("toast-choice-approve")).toBeNull();
  expect(screen.getByTestId("toast-open")).toBeInTheDocument();
});
