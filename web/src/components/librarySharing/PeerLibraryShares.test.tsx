import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import type { SharedItem } from "../../lib/librarySharing";

// Settings → Peers' Library shares in both directions (#2128 P2, board 5).
const api = vi.hoisted(() => ({
  setLibraryApplyMode: vi.fn(),
  libraryGrants: vi.fn(),
  revokeLibraryGrant: vi.fn(),
  stopLibrarySync: vi.fn(),
  libraryUpdate: vi.fn(),
  libraryProposals: vi.fn(),
  libraryProposal: vi.fn(),
  acceptLibraryProposal: vi.fn(),
  rejectLibraryProposal: vi.fn(),
  setLibraryGrantApplyMode: vi.fn(),
  libraryEditable: vi.fn(),
  proposeLibraryChange: vi.fn(),
}));
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api,
}));

const { PeerLibraryShares } = await import("./PeerLibraryShares");

const LAB = "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl";
const UPDATE = { content: "c".repeat(64), digest: "d".repeat(64), size: 1, staged_at: 1 };
const received = (over: Partial<SharedItem>): SharedItem => ({
  peer_id: LAB,
  peer_name: "Lab West",
  grant_id: "g7Jx9aBcDeFgHiJkLmNoPq",
  kind: "skill",
  owner_item_id: "citations",
  title: "Citation style",
  level: "use",
  local_id: "peer-m5tr2kxw-citations",
  state: "shared",
  end_reason: null,
  apply_mode: "review",
  in_sync: true,
  update: null,
  owner_online: true,
  ...over,
});
const SHARED: SharedItem[] = [
  received({}),
  received({ grant_id: "h7Jx9aBcDeFgHiJkLmNoPq", kind: "playbook", title: "Incident review", in_sync: false, update: UPDATE }),
  received({ grant_id: "i7Jx9aBcDeFgHiJkLmNoPq", title: "Deploy notes", owner_online: false, apply_mode: "auto" }),
  received({ grant_id: "j7Jx9aBcDeFgHiJkLmNoPq", title: "Old triage", state: "detached", end_reason: "ended" }),
];
const GRANT = {
  grant_id: "k7Jx9aBcDeFgHiJkLmNoPq",
  kind: "playbook",
  id: "research-brief",
  peer_id: LAB,
  level: "use",
  expires_at: null,
  revision: 1,
  state: "live",
  created_at: 1,
  ended_at: null,
  end_reason: null,
  title: "Research brief",
  along: 2,
};

const shown = (props: Partial<{ owner: boolean; shared: SharedItem[]; onChanged: () => void }> = {}) => (
  <StrictMode>
    <PeerLibraryShares
      peerId={LAB}
      peerName="Lab West"
      owner={props.owner ?? true}
      shared={props.shared ?? SHARED}
      onChanged={props.onChanged ?? (() => {})}
    />
  </StrictMode>
);

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.libraryGrants.mockResolvedValue({ grants: [GRANT] });
  api.libraryProposals.mockResolvedValue({ proposals: [] });
  // jsdom has no modal dialog: the confirm (PlaybookDialog) opens it natively.
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});

test("both directions are listed with their state words, and a waiting update opens the list", async () => {
  render(shown());
  await waitFor(() =>
    expect(screen.getByTestId("peer-library-counts")).toHaveTextContent("Library · 1 shared · 4 received · update waiting"),
  );
  // Open by default: an update waits.
  expect(screen.getByRole("button", { expanded: true })).toBeInTheDocument();
  const out = screen.getByTestId("peer-library-out");
  expect(out).toHaveTextContent("Library items shared with Lab West · 1");
  expect(within(out).getByTestId("peer-library-grant")).toHaveTextContent(/Playbook\s*Research brief\s*\+ 2 skills · Never\s*use/);
  const rows = within(screen.getByTestId("peer-library-in")).getAllByTestId("peer-library-received");
  expect(rows.map((r) => r.getAttribute("data-state"))).toEqual(["in_sync", "waiting", "offline", "detached"]);
  expect(rows[0]).toHaveTextContent(/In sync/);
  expect(rows[0]).toHaveTextContent("updates: Reviewed");
  expect(rows[2]).toHaveTextContent("updates: Automatic");
  expect(within(rows[1]).getByTestId("peer-library-review")).toHaveTextContent("Review update");
  // A detached copy: a stamp, no action.
  expect(rows[3]).toHaveTextContent(/a local copy you can edit\s*No longer shared/);
  expect(within(rows[3]).queryAllByRole("button", { hidden: true })).toHaveLength(0);
});

test("Revoke is confirmed, says nothing is deleted, and re-reads both lists", async () => {
  const changed = vi.fn();
  api.revokeLibraryGrant.mockResolvedValue({ ...GRANT, state: "revoked" });
  render(shown({ onChanged: changed }));
  await userEvent.click(await screen.findByRole("button", { name: "Revoke Research brief for Lab West", hidden: true }));
  const confirm = screen.getByRole("dialog", { name: "Revoke “Research brief” for Lab West?" });
  expect(confirm).toHaveTextContent("Its copy of the playbook and its 2 skills stays there, marked no longer shared. Nothing is deleted on either side.");
  api.libraryGrants.mockResolvedValue({ grants: [] });
  await userEvent.click(within(confirm).getByRole("button", { name: "Revoke" }));
  expect(api.revokeLibraryGrant).toHaveBeenCalledWith(GRANT.grant_id);
  await waitFor(() => expect(changed).toHaveBeenCalled());
  await waitFor(() => expect(screen.getByTestId("peer-library-counts")).toHaveTextContent("0 shared"));
});

test("Stop syncing is confirmed and keeps the copy", async () => {
  api.stopLibrarySync.mockResolvedValue(received({ state: "detached" }));
  render(shown());
  await userEvent.click(await screen.findByRole("button", { name: "Stop syncing Citation style", hidden: true }));
  const confirm = screen.getByRole("dialog", { name: "Stop syncing “Citation style”?" });
  expect(confirm).toHaveTextContent("Your copy stays and becomes an ordinary skill you can edit.");
  await userEvent.click(within(confirm).getByRole("button", { name: "Stop syncing" }));
  expect(api.stopLibrarySync).toHaveBeenCalledWith(LAB, "g7Jx9aBcDeFgHiJkLmNoPq");
});

test("a process that does not serve federation offers no Review update", async () => {
  render(shown({ owner: false }));
  await screen.findByTestId("peer-library-grant");
  expect(screen.queryByTestId("peer-library-review")).toBeNull();
  expect(screen.getByTestId("peer-library-not-owner")).toHaveTextContent("a waiting update is reviewed in that process");
});

test("the empty lists say what to do", async () => {
  api.libraryGrants.mockResolvedValue({ grants: [] });
  render(shown({ shared: [] }));
  await waitFor(() => expect(screen.getByTestId("peer-library-counts")).toHaveTextContent("0 shared · 0 received"));
  expect(screen.getByTestId("peer-library-out")).toHaveTextContent("You share no Library items with Lab West. Use Share with a peer… on a skill or playbook.");
  expect(screen.getByTestId("peer-library-in")).toHaveTextContent("Lab West shares no Library items with this instance.");
});

test("automatic updates are a confirmed opt-in per share, and turning them back to review is one tap", async () => {
  const changed = vi.fn();
  api.setLibraryApplyMode.mockResolvedValue(received({}));
  render(shown({ onChanged: changed }));
  // Reviewed share: the opt-in asks first, and says what it means.
  await userEvent.click(await screen.findByRole("button", { name: "Apply updates of Citation style automatically", hidden: true }));
  const confirm = screen.getByRole("dialog", { name: "Apply Lab West’s updates to “Citation style” automatically?" });
  expect(confirm).toHaveTextContent("An update that changes something a specialist pins still waits for you.");
  expect(api.setLibraryApplyMode).not.toHaveBeenCalled();
  await userEvent.click(within(confirm).getByRole("button", { name: "Apply automatically" }));
  expect(api.setLibraryApplyMode).toHaveBeenCalledWith(LAB, "g7Jx9aBcDeFgHiJkLmNoPq", "auto");
  // An automatic share in sync, with nothing waiting: back to review without accepting anything.
  await userEvent.click(screen.getByRole("button", { name: "Review each update of Deploy notes", hidden: true }));
  expect(api.setLibraryApplyMode).toHaveBeenLastCalledWith(LAB, "i7Jx9aBcDeFgHiJkLmNoPq", "review");
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
});

test("a waiting update that arrives after the row mounted opens the list, until the operator closes it", async () => {
  const { rerender } = render(shown({ shared: [] }));
  const toggle = await screen.findByRole("button", { name: /^Library/ });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  rerender(shown({ shared: SHARED }));
  await waitFor(() => expect(toggle).toHaveAttribute("aria-expanded", "true"));
  await userEvent.click(toggle);
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  rerender(shown({ shared: [...SHARED] }));
  expect(toggle).toHaveAttribute("aria-expanded", "false");
});

const PROPOSAL = {
  peer_id: LAB,
  peer_name: "Lab West",
  operation_id: "o7Jx9aBcDeFgHiJkLmNoPq",
  grant_id: "k7Jx9aBcDeFgHiJkLmNoPq",
  kind: "playbook",
  id: "research-brief",
  title: "Research brief",
  state: "pending",
  detail: null,
  received_at: 1,
  decided_at: null,
  base_revision: "a".repeat(64),
  current_revision: "a".repeat(64),
  stale: false,
};

test("a change the peer proposed opens the list and is reviewed from its row (#2128 P3)", async () => {
  api.libraryGrants.mockResolvedValue({ grants: [{ ...GRANT, level: "edit", apply_mode: "review" }] });
  api.libraryProposals.mockResolvedValue({
    proposals: [PROPOSAL, { ...PROPOSAL, operation_id: "p7Jx9aBcDeFgHiJkLmNoPq", state: "applied" }],
  });
  render(shown({ shared: [] }));
  await waitFor(() => expect(screen.getByTestId("peer-library-proposed-count")).toHaveTextContent("1 change proposed"));
  expect(screen.getByRole("button", { expanded: true })).toBeInTheDocument();
  const rows = screen.getAllByTestId("peer-library-proposal");
  expect(rows.map((r) => r.getAttribute("data-state"))).toEqual(["pending", "applied"]);
  expect(rows[0]).toHaveTextContent(/Research brief.*Waiting for you/);
  api.libraryProposal.mockResolvedValue({ ...PROPOSAL, files: [], scan: { ok: true }, shared_with: ["Lab West"] });
  await userEvent.click(screen.getAllByTestId("peer-library-proposal-review")[0]);
  expect(await screen.findByRole("dialog", { name: "Review proposed change" })).toBeInTheDocument();
  // The read is the dialog's passive effect: it can trail the first paint on a loaded runner.
  await waitFor(() => expect(api.libraryProposal).toHaveBeenCalledWith(LAB, PROPOSAL.operation_id));
});

test("applying the peer's changes automatically is a confirmed opt-in per Edit share", async () => {
  api.libraryGrants.mockResolvedValue({ grants: [{ ...GRANT, level: "edit", apply_mode: "review" }] });
  api.setLibraryGrantApplyMode.mockResolvedValue({ ...GRANT, level: "edit", apply_mode: "auto" });
  render(shown({ shared: [] }));
  const mode = await screen.findByRole("button", {
    name: "Apply changes Lab West proposes to Research brief automatically",
    hidden: true,
  });
  expect(mode).toHaveTextContent("Apply their changes automatically…");
  await userEvent.click(mode);
  const confirm = screen.getByRole("dialog", {
    name: "Apply the changes Lab West proposes to “Research brief” automatically?",
  });
  expect(confirm).toHaveTextContent("without your review, if it was made against your current revision");
  expect(api.setLibraryGrantApplyMode).not.toHaveBeenCalled();
  await userEvent.click(within(confirm).getByRole("button", { name: "Apply automatically" }));
  expect(api.setLibraryGrantApplyMode).toHaveBeenCalledWith(GRANT.grant_id, "auto");
});

test("an Edit share received here offers Propose a change and shows the last one's state", async () => {
  const edit = received({ level: "edit", proposal: { operation_id: "o".repeat(22), state: "pending", detail: null, created_at: 1, updated_at: 1 } });
  render(shown({ shared: [edit] }));
  expect(await screen.findByTestId("peer-library-proposal-state")).toHaveTextContent("Your change waits for Lab West’s review.");
  // One change at a time: the button waits for the last one.
  expect(screen.getByTestId("peer-library-propose")).toBeDisabled();
});
