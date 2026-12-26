import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useContext, type ReactNode } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";
import { ApiError } from "../../lib/api";
import { pendingOps } from "../../lib/federation";
import type { VoiceCapabilities } from "../../types/voice";
import { readSent } from "../../lib/sentHistory";
import { CallContext } from "../call/callContext";

// Files, Restore and Always send now on a session another instance shares (#2518 P2). The owner
// is mocked at the api seam; the real-browser journeys are e2e/peer-input.spec.ts's.
const api = vi.hoisted(() => ({
  federationRemote: vi.fn(),
  federationRemoteSnapshot: vi.fn(),
  federationRemoteEvents: vi.fn(),
  federationRemoteHistory: vi.fn(),
  federationRemoteSuggestions: vi.fn(),
  federationRemoteOperation: vi.fn(),
  federationRemoteSend: vi.fn(),
  federationRemoteSendNow: vi.fn(),
  federationRemoteUploadBegin: vi.fn(),
  federationRemoteUploadSlice: vi.fn(),
  federationRemoteUploadEnd: vi.fn(),
  federationRemoteUploadCancel: vi.fn(),
}));
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api,
}));

const { RemotePane } = await import("./RemotePane");
const { refreshRemoteShares, resetRemoteSharesForTest } = await import("../../app/remoteShares");
const { remoteSentKey, forgetAllRemoteShares, shareDigest, remoteAutoSendNowTarget } = await import(
  "../../lib/remoteTools"
);

const GPU = "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl";
const GRANT = "g7Jx9aBcDeFgHiJkLmNoPq";
const HANDLE = "h".repeat(22);
const RUNNING = "aaaaaaaa-0000-4000-8000-000000000001";
const QUEUED = "aaaaaaaa-0000-4000-8000-000000000002";
const nowS = () => Date.now() / 1000;

const row = (over: Record<string, unknown> = {}) => ({
  key: `peer:${GPU}/codex-api:0d0f6a52-1111-4222-8333-444455556666`,
  peer_id: GPU,
  peer_name: "gpu-box",
  connected: true,
  grant_id: GRANT,
  engine: "codex-api",
  native_id: "0d0f6a52-1111-4222-8333-444455556666",
  title: "Tune the render queue",
  kind: "api",
  level: "send",
  expires_at: nowS() + 7 * 86400,
  revision: 3,
  seen_at: nowS() - 30,
  ...over,
});

const snapshot = (over: Record<string, unknown> = {}) => ({
  link: "L".repeat(24),
  revision: 5,
  event_cursor: 5,
  turns: [{ turn_id: RUNNING, kind: "operator", state: "completed", text: "Hi", reply: "One lock for the batch." }],
  omitted_turns: 0,
  pending_requests: [],
  can_send: false,
  files: true,
  images: true,
  tools: ["send_now", "upload"],
  held_uploads: [],
  ...over,
});

const held = (...args: unknown[]) => {
  const signal = args[args.length - 1] as AbortSignal | undefined;
  return new Promise((_resolve, reject) => signal?.addEventListener?.("abort", () => reject(new Error("aborted"))));
};

beforeEach(() => {
  cleanup();
  resetRemoteSharesForTest();
  sessionStorage.clear();
  localStorage.clear();
  Object.values(api).forEach((f) => f.mockReset());
  api.federationRemote.mockResolvedValue({ remote: [row()] });
  api.federationRemoteSnapshot.mockResolvedValue(snapshot());
  api.federationRemoteEvents.mockImplementation(held);
  api.federationRemoteHistory.mockImplementation(() => new Promise(() => {}));
  api.federationRemoteSuggestions.mockResolvedValue({ suggestions: [] });
  api.federationRemoteOperation.mockResolvedValue({ known: false });
  api.federationRemoteSend.mockResolvedValue({ operation_id_known: true, handoff: "sent" });
  api.federationRemoteSendNow.mockResolvedValue({ sent: true });
  api.federationRemoteUploadBegin.mockResolvedValue({ upload_id: HANDLE, received: 0 });
  api.federationRemoteUploadSlice.mockImplementation(
    async (_p: string, _g: string, _u: string, offset: number, bytes: Blob) => ({ received: offset + bytes.size }),
  );
  api.federationRemoteUploadEnd.mockResolvedValue({ handle: HANDLE, size: 10 });
  api.federationRemoteUploadCancel.mockResolvedValue({});
});

async function pane(call?: { start: (opts?: { party?: string | null }) => void }) {
  await refreshRemoteShares();
  const body = (
    <MemoryRouter>
      <RemotePane peerId={GPU} grantId={GRANT} />
    </MemoryRouter>
  );
  render(call ? <CallsHere start={call.start}>{body}</CallsHere> : body);
  await screen.findByText("One lock for the batch.");
}

/** This instance has calls set up (#2518 P4): the shell's call context, with `start` observed. */
function CallsHere({ start, children }: { start: (opts?: { party?: string | null }) => void; children: ReactNode }) {
  const base = useContext(CallContext);
  const caps = {
    configured: true,
    runtime: true,
    available: true,
    reason: "",
    sessions: true,
    destinations: {},
    captions: true,
    mic: "open",
    active_call: null,
  } as unknown as VoiceCapabilities;
  return <CallContext.Provider value={{ ...base, caps, start }}>{children}</CallContext.Provider>;
}

const attach = (file: File) =>
  fireEvent.change(screen.getByTestId("remote-file-input"), { target: { files: [file] } });

async function send(text: string) {
  fireEvent.change(screen.getByTestId("remote-composer-text"), { target: { value: text } });
  fireEvent.click(screen.getByTestId("remote-composer-go"));
}

test("an owner that offers no tools shows today's composer: no attach, no Always send now", async () => {
  api.federationRemoteSnapshot.mockResolvedValue(snapshot({ tools: undefined, held_uploads: undefined }));
  await pane();
  expect(screen.getByTestId("remote-composer")).toHaveAttribute("data-kind", "send");
  expect(screen.queryByTestId("remote-attach")).toBeNull();
  expect(screen.queryByTestId("remote-always-send-now")).toBeNull();
  // Restore needs no verb of the owner's
  expect(screen.getByTestId("remote-history")).toBeInTheDocument();
});

test("a suggest share gets none of the send tools", async () => {
  api.federationRemote.mockResolvedValue({ remote: [row({ level: "suggest" })] });
  await pane();
  expect(screen.getByTestId("remote-composer")).toHaveAttribute("data-kind", "suggest");
  expect(screen.queryByTestId("remote-tools")).toBeNull();
});

test("a file uploads in slices, shows as a name-only pill, and goes with the message by handle", async () => {
  await pane();
  attach(new File(["x".repeat(70 * 1024)], "Q3 plans.log"));
  const pill = await screen.findByTestId("remote-file");
  expect(pill).toHaveTextContent("Q3 plans.log");
  await waitFor(() => expect(pill).toHaveAttribute("data-status", "ready"));
  // two slices of at most 64 KiB, each from where the owner said it was
  expect(api.federationRemoteUploadSlice.mock.calls.map((c) => c[3])).toEqual([0, 64 * 1024]);
  const [, , begun] = api.federationRemoteUploadBegin.mock.calls[0];
  expect(begun).toMatchObject({ name: "Q3 plans.log", size: 70 * 1024 });
  await send("Read the log");
  await waitFor(() => expect(api.federationRemoteSend).toHaveBeenCalledTimes(1));
  expect(api.federationRemoteSend.mock.calls[0][2]).toMatchObject({ text: "Read the log", attachments: [HANDLE] });
  await waitFor(() => expect(screen.queryByTestId("remote-file")).toBeNull());
});

test("a lost slice answer is resumed from what the owner reports, never re-sent from zero", async () => {
  await pane();
  let lostOnce = false;
  api.federationRemoteUploadSlice.mockImplementation(
    async (_p: string, _g: string, _u: string, offset: number, bytes: Blob) => {
      if (offset === 0 && !lostOnce) {
        lostOnce = true;
        throw new ApiError(504, "the connection ended", { code: "peer_lost" });
      }
      return { received: offset + bytes.size };
    },
  );
  // asked again, the owner says it has the first 64 KiB after all
  api.federationRemoteUploadBegin
    .mockResolvedValueOnce({ upload_id: HANDLE, received: 0 })
    .mockResolvedValueOnce({ upload_id: HANDLE, received: 64 * 1024 });
  attach(new File(["y".repeat(70 * 1024)], "big.log"));
  const pill = await screen.findByTestId("remote-file");
  await waitFor(() => expect(pill).toHaveAttribute("data-status", "ready"), { timeout: 5_000 });
  expect(api.federationRemoteUploadSlice.mock.calls.map((c) => c[3])).toEqual([0, 64 * 1024]);
  const keys = api.federationRemoteUploadBegin.mock.calls.map((c) => (c[2] as { client_key: string }).client_key);
  expect(new Set(keys).size).toBe(1); // the same upload, asked where it stands
});

test("a file over 5 MiB is refused here, and removing an uploading file takes it back", async () => {
  await pane();
  attach(new File([new Uint8Array(5 * 1024 * 1024 + 1)], "huge.bin"));
  const big = await screen.findByTestId("remote-file");
  expect(big).toHaveAttribute("data-status", "failed");
  expect(api.federationRemoteUploadBegin).not.toHaveBeenCalled();
  fireEvent.click(within(big).getByRole("button", { name: "Remove huge.bin" }));
  let release: () => void = () => {};
  api.federationRemoteUploadSlice.mockImplementation(
    () => new Promise((resolve) => (release = () => resolve({ received: 64 * 1024 }))),
  );
  attach(new File(["z".repeat(70 * 1024)], "slow.log"));
  const slow = await screen.findByTestId("remote-file");
  await waitFor(() => expect(api.federationRemoteUploadSlice).toHaveBeenCalled());
  fireEvent.click(within(slow).getByRole("button", { name: "Remove slow.log" }));
  release();
  await waitFor(() => expect(api.federationRemoteUploadCancel).toHaveBeenCalledWith(GPU, GRANT, HANDLE));
  expect(screen.queryByTestId("remote-file")).toBeNull();
  expect(api.federationRemoteUploadEnd).not.toHaveBeenCalled();
});

test("Restore puts the words and files back; a file the owner no longer holds comes back expired", async () => {
  await pane();
  attach(new File(["x".repeat(10)], "notes.txt"));
  await waitFor(() => expect(screen.getByTestId("remote-file")).toHaveAttribute("data-status", "ready"));
  await send("Please summarise");
  await waitFor(() => expect(api.federationRemoteSend).toHaveBeenCalledTimes(1));
  // recorded on THIS device under the share's digest: words and the file's handle and name
  const kept = readSent(remoteSentKey(GPU, GRANT));
  expect(kept).toHaveLength(1);
  expect(kept[0]).toMatchObject({ text: "Please summarise", attachments: [HANDLE], labels: ["notes.txt"], confirmed: true });
  expect(remoteSentKey(GPU, GRANT)).toContain(shareDigest(GPU, GRANT));
  expect(remoteSentKey(GPU, GRANT)).not.toContain(GRANT);
  expect(JSON.stringify(sessionStorage)).not.toContain("Please summarise");
  // the owner holds nothing unsent now (the file went with the message)
  fireEvent.click(screen.getByTestId("remote-history"));
  fireEvent.click(within(screen.getByTestId("remote-sent")).getByTestId("remote-restore"));
  expect(screen.getByTestId("remote-composer-text")).toHaveValue("Please summarise");
  const pill = await screen.findByTestId("remote-file");
  await waitFor(() => expect(pill).toHaveAttribute("data-status", "expired"));
  // sending with an expired file is refused here, with the words kept
  await send("Please summarise");
  expect(await screen.findByTestId("remote-composer-error")).toHaveTextContent("expired");
  expect(api.federationRemoteSend).toHaveBeenCalledTimes(1);
});

test("an owner that refuses a file as expired marks that pill and keeps the words", async () => {
  await pane();
  attach(new File(["x"], "a.txt"));
  await waitFor(() => expect(screen.getByTestId("remote-file")).toHaveAttribute("data-status", "ready"));
  api.federationRemoteSend.mockRejectedValue(new ApiError(410, "that attachment expired — re-attach it", { code: "expired" }));
  api.federationRemoteSnapshot.mockResolvedValue(snapshot({ held_uploads: [] }));
  await send("With the file");
  await waitFor(() => expect(screen.getByTestId("remote-file")).toHaveAttribute("data-status", "expired"));
  expect(screen.getByTestId("remote-composer-text")).toHaveValue("With the file");
  expect(pendingOps.of(GPU, GRANT)).toEqual([]); // a definite refusal settles the record
});

test("Always send now presses only this share's own first queued message, once", async () => {
  const turns = [
    { turn_id: RUNNING, kind: "operator", state: "running", text: "Hi", reply: "One lock for the batch." },
    { turn_id: QUEUED, kind: "operator", state: "queued", text: "mine", mine: true },
  ];
  api.federationRemoteSnapshot.mockResolvedValue(snapshot({ turns, active_turn: RUNNING }));
  await pane();
  expect(api.federationRemoteSendNow).not.toHaveBeenCalled(); // off by default
  fireEvent.click(screen.getByTestId("remote-always-send-now"));
  expect(screen.getByTestId("remote-always-send-now")).toHaveAttribute("aria-pressed", "true");
  await waitFor(() => expect(api.federationRemoteSendNow).toHaveBeenCalledWith(GPU, GRANT, QUEUED));
  await new Promise((r) => setTimeout(r, 50));
  expect(api.federationRemoteSendNow).toHaveBeenCalledTimes(1);
});

test("the Always send now target is never another author's message", () => {
  const base = snapshot({ active_turn: RUNNING }) as never;
  const withTurns = (turns: unknown[]) => ({ ...(base as object), turns }) as never;
  const queued = (mine: boolean) => ({ turn_id: QUEUED, kind: "operator", state: "queued", mine });
  expect(remoteAutoSendNowTarget(withTurns([queued(true)]))).toBe(QUEUED);
  expect(remoteAutoSendNowTarget(withTurns([queued(false)]))).toBeNull();
  expect(remoteAutoSendNowTarget({ ...(withTurns([queued(true)]) as object), tools: ["upload"] } as never)).toBeNull();
  expect(remoteAutoSendNowTarget({ ...(withTurns([queued(true)]) as object), active_turn: null } as never)).toBeNull();
});

test("the share's sent messages and Always send now go when the share ends, and at sign-out", async () => {
  localStorage.setItem(remoteSentKey(GPU, GRANT), JSON.stringify([]));
  localStorage.setItem(`as:always-send-now:v1:peer:${shareDigest(GPU, GRANT)}`, "1");
  localStorage.setItem("as:sent:v1:peer:0123456789abcdef", "[]");
  api.federationRemoteSnapshot.mockRejectedValue(new ApiError(404, "gone", { code: "no_grant" }));
  await refreshRemoteShares();
  render(
    <MemoryRouter>
      <RemotePane peerId={GPU} grantId={GRANT} />
    </MemoryRouter>,
  );
  await waitFor(() => expect(localStorage.getItem(remoteSentKey(GPU, GRANT))).toBeNull());
  expect(localStorage.getItem(`as:always-send-now:v1:peer:${shareDigest(GPU, GRANT)}`)).toBeNull();
  expect(localStorage.getItem("as:sent:v1:peer:0123456789abcdef")).toBe("[]"); // another share's
  forgetAllRemoteShares();
  expect(localStorage.getItem("as:sent:v1:peer:0123456789abcdef")).toBeNull();
});

// ---- Call (#2518 P4) -----------------------------------------------------------------------------

test("an owner that offers call draws Call, which calls the share itself as the party", async () => {
  api.federationRemoteSnapshot.mockResolvedValue(snapshot({ tools: ["send_now", "upload", "call"] }));
  const start = vi.fn();
  await pane({ start });
  const button = await screen.findByTestId("structured-call");
  expect(button).toHaveAccessibleName("Call Tune the render queue");
  fireEvent.click(button);
  expect(start).toHaveBeenCalledTimes(1);
  expect(start.mock.calls[0][0]).toMatchObject({ party: row().key });
});

test("no Call from an older owner, on a suggest share, or where calls aren't set up here", async () => {
  const start = vi.fn();
  await pane({ start }); // the owner lists no `call`
  expect(screen.queryByTestId("structured-call")).toBeNull();
  cleanup();
  resetRemoteSharesForTest();
  api.federationRemoteSnapshot.mockResolvedValue(snapshot({ tools: ["send_now", "upload", "call"] }));
  api.federationRemote.mockResolvedValue({ remote: [row({ level: "suggest" })] });
  await pane({ start });
  expect(screen.queryByTestId("structured-call")).toBeNull();
  cleanup();
  resetRemoteSharesForTest();
  api.federationRemote.mockResolvedValue({ remote: [row()] });
  await pane(); // no call context: this instance has no calls set up
  expect(screen.queryByTestId("structured-call")).toBeNull();
  expect(start).not.toHaveBeenCalled();
});
