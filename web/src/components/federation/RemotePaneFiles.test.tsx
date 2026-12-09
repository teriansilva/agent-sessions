import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ApiError } from "../../lib/api";

// #2518 review 9562: a peer share's attachments belong to THAT share. One pane instance shows
// share A, then share B (the route changed, the component stayed): every late answer of A's
// (an upload's progress, its completion or failure, the held-file recheck after an `expired`
// send) must leave B's pills and B's next message alone, and A's transfers are retired.
const api = vi.hoisted(() => ({
  federationRemote: vi.fn(),
  federationRemoteSnapshot: vi.fn(),
  federationRemoteEvents: vi.fn(),
  federationRemoteHistory: vi.fn(),
  federationRemoteFrame: vi.fn(),
  federationRemoteSuggestions: vi.fn(),
  federationRemoteOperation: vi.fn(),
  federationRemoteSuggest: vi.fn(),
  federationRemoteSend: vi.fn(),
  federationRemoteWithdraw: vi.fn(),
  federationRemoteUploadCancel: vi.fn(),
  federationRemoteSendNow: vi.fn(),
}));
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api,
}));

type Parked = {
  grantId: string;
  name: string;
  onProgress: (p: number) => void;
  signal: AbortSignal;
  resolve: (v: { handle: string }) => void;
  reject: (e: unknown) => void;
};
const transfers = vi.hoisted(() => ({ parked: [] as Parked[], instant: new Map<string, string>() }));
vi.mock("../../lib/remoteTools", async (orig) => ({
  ...(await orig<typeof import("../../lib/remoteTools")>()),
  uploadRemoteFile: (
    _peer: string,
    grantId: string,
    file: File,
    onProgress: (p: number) => void,
    signal: AbortSignal,
  ) =>
    new Promise<{ handle: string }>((resolve, reject) => {
      const instant = transfers.instant.get(file.name);
      if (instant) return resolve({ handle: instant });
      transfers.parked.push({ grantId, name: file.name, onProgress, signal, resolve, reject });
    }),
}));

const { RemotePane } = await import("./RemotePane");
const { refreshRemoteShares, resetRemoteSharesForTest } = await import("../../app/remoteShares");

const GPU = "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl";
const A = "gAAAAAAAAAAAAAAAAAAAAA";
const B = "gBBBBBBBBBBBBBBBBBBBBB";
const nowS = () => Date.now() / 1000;

const row = (grant: string, native: string) => ({
  key: `peer:${GPU}/codex-api:${native}`,
  peer_id: GPU,
  peer_name: "gpu-box",
  connected: true,
  grant_id: grant,
  engine: "codex-api",
  native_id: native,
  title: `Share ${grant[1]}`,
  kind: "api",
  level: "send",
  expires_at: nowS() + 7 * 86400,
  revision: 3,
  seen_at: nowS() - 30,
});

const snapshot = (grant: string, held: string[] = []) => ({
  link: "L".repeat(24),
  revision: 5,
  event_cursor: 5,
  turns: [
    {
      turn_id: "aaaaaaaa-0000-4000-8000-000000000001",
      kind: "operator",
      state: "completed",
      text: "Look at the queue.",
      reply: `Reply in share ${grant[1]}.`,
    },
  ],
  omitted_turns: 0,
  pending_requests: [],
  can_send: true,
  files: true,
  images: true,
  tools: ["send_now", "upload"],
  held_uploads: held,
});

const forever = (...args: unknown[]) => {
  const signal = args[args.length - 1] as AbortSignal | undefined;
  return new Promise((_r, reject) => signal?.addEventListener?.("abort", () => reject(new Error("aborted"))));
};

/** The next snapshot read of share A, when parked: the held-file recheck. */
let parkedRecheck: { resolve: (v: unknown) => void } | null = null;
let parkNextSnapshotOfA = false;

beforeEach(() => {
  resetRemoteSharesForTest();
  sessionStorage.clear();
  localStorage.clear();
  transfers.parked.length = 0;
  transfers.instant.clear();
  parkedRecheck = null;
  parkNextSnapshotOfA = false;
  Object.values(api).forEach((f) => f.mockReset());
  api.federationRemote.mockResolvedValue({
    remote: [row(A, "0d0f6a52-1111-4222-8333-444455556666"), row(B, "0d0f6a52-1111-4222-8333-777788889999")],
  });
  api.federationRemoteSnapshot.mockImplementation((_peer: string, grant: string) => {
    if (grant === A && parkNextSnapshotOfA) {
      parkNextSnapshotOfA = false;
      return new Promise((resolve) => (parkedRecheck = { resolve }));
    }
    return Promise.resolve(snapshot(grant, grant === A ? ["hA"] : ["hB"]));
  });
  api.federationRemoteEvents.mockImplementation(forever);
  api.federationRemoteHistory.mockImplementation(() => new Promise(() => {}));
  api.federationRemoteFrame.mockImplementation(forever);
  api.federationRemoteSuggestions.mockResolvedValue({ suggestions: [] });
  api.federationRemoteOperation.mockResolvedValue({ known: false });
  api.federationRemoteUploadCancel.mockResolvedValue({});
  api.federationRemoteSend.mockResolvedValue({ operation_id_known: true, handoff: "sent" });
});

afterEach(cleanup);

const tree = (grant: string) => (
  <MemoryRouter>
    <RemotePane peerId={GPU} grantId={grant} />
  </MemoryRouter>
);

function attach(name: string) {
  const input = screen.getByTestId("remote-file-input") as HTMLInputElement;
  fireEvent.change(input, { target: { files: [new File(["x".repeat(20)], name, { type: "text/plain" })] } });
}

const pills = () =>
  screen.queryAllByTestId("remote-file").map((p) => [p.textContent?.includes("b.txt") ? "b.txt" : p.textContent, p.dataset.status]);

async function send(text: string) {
  fireEvent.change(screen.getByTestId("remote-composer-text"), { target: { value: text } });
  fireEvent.click(screen.getByTestId("remote-composer-go"));
}

test.each(["progress", "completion", "failure", "held-file recheck"] as const)(
  "a late %s of share A leaves share B's files and B's next message alone",
  async (late) => {
    await refreshRemoteShares();
    const view = render(tree(A));
    await screen.findByText("Reply in share A.");
    attach("a.txt");
    await waitFor(() => expect(transfers.parked).toHaveLength(1));
    const a = transfers.parked[0];
    if (late === "held-file recheck") {
      // A's file arrives, a send naming it is refused as expired: the recheck read parks.
      a.resolve({ handle: "hA" });
      await waitFor(() => expect(screen.getAllByTestId("remote-file")[0].dataset.status).toBe("ready"));
      parkNextSnapshotOfA = true;
      api.federationRemoteSend.mockRejectedValueOnce(
        new ApiError(410, "that attachment expired — re-attach it", { code: "expired", detail: "expired" }),
      );
      await send("With the file.");
      await waitFor(() => expect(parkedRecheck).not.toBeNull());
    }

    view.rerender(tree(B));
    await screen.findByText("Reply in share B.");
    if (late !== "held-file recheck") expect(a.signal.aborted).toBe(true); // A's transfer is retired
    transfers.instant.set("b.txt", "hB");
    attach("b.txt");
    await waitFor(() => expect(pills()).toEqual([["b.txt", "ready"]]));

    await act(async () => {
      if (late === "progress") a.onProgress(0.5);
      if (late === "completion") a.resolve({ handle: "hA" });
      if (late === "failure") a.reject(new ApiError(503, "the other instance is offline"));
      if (late === "held-file recheck") parkedRecheck?.resolve(snapshot(A, []));
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(pills()).toEqual([["b.txt", "ready"]]);

    api.federationRemoteSend.mockClear();
    await send("Here is B's file.");
    await waitFor(() => expect(api.federationRemoteSend).toHaveBeenCalledTimes(1));
    const [, grant, body] = api.federationRemoteSend.mock.calls[0];
    expect(grant).toBe(B);
    expect(body).toMatchObject({ text: "Here is B's file.", attachments: ["hB"] });
  },
);
