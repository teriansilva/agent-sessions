import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import type { Proposal, ProposalReviewData } from "../../lib/librarySharing";

// Review proposed change (#2128 P3, board 4): the owner's decision on a change a peer with Edit
// access proposed. Layout and the phone sheet are the browser spec's; this pins what is sent
// and said, and that Accept is off for a stale or withdrawn change.
const api = vi.hoisted(() => ({
  libraryProposal: vi.fn(),
  acceptLibraryProposal: vi.fn(),
  rejectLibraryProposal: vi.fn(),
}));
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api,
}));

const { ApiError } = await import("../../lib/api");
const { ProposalReview } = await import("./ProposalReview");

const PEER = "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl";
const OP = "o7Jx9aBcDeFgHiJkLmNoPq";
const R7 = "7a1b2c3" + "0".repeat(57);
const R9 = "9f8e7d6" + "0".repeat(57);
const proposal = (over: Partial<Proposal> = {}): Proposal => ({
  peer_id: PEER,
  peer_name: "dev-laptop",
  operation_id: OP,
  grant_id: "g7Jx9aBcDeFgHiJkLmNoPq",
  kind: "skill",
  id: "changelog-writer",
  title: "Changelog writer",
  state: "pending",
  detail: null,
  received_at: 1_765_000_000,
  decided_at: null,
  base_revision: R7,
  current_revision: R7,
  stale: false,
  ...over,
});
const DIFF = "--- \n+++ \n@@ -18,3 +18,4 @@\n ## Style\n-- Link the PR at the end of the line.\n+- Link the PR at the end of the line: (#123).\n+- Put breaking changes first.\n - No marketing words.\n";
const review = (over: Partial<ProposalReviewData> = {}): ProposalReviewData => ({
  ...proposal(),
  files: [{ path: "SKILL.md", change: "changed", diff: DIFF, cut: false }],
  scan: { ok: true },
  shared_with: ["dev-laptop", "ci-box"],
  ...over,
});

const shown = (p: Proposal = proposal(), onSettled = vi.fn()) => (
  <StrictMode>
    <ProposalReview proposal={p} onClose={() => {}} onSettled={onSettled} />
  </StrictMode>
);

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
});

test("a fresh change shows base and current, the owner's re-scan, the diff and who it reaches", async () => {
  api.libraryProposal.mockResolvedValue(review());
  render(shown());
  const dialog = await screen.findByRole("dialog", { name: "Review proposed change" });
  expect(dialog).toHaveTextContent(/proposed by\s*dev-laptop/);
  const meta = await screen.findByTestId("library-proposal-meta");
  expect(meta).toHaveTextContent("Based on 7a1b2c3");
  expect(meta).toHaveTextContent("Yours is 7a1b2c3");
  expect(screen.getByTestId("library-proposal-scan")).toHaveTextContent("Checked for your stored secrets: none found");
  expect(screen.getByTestId("library-proposal-fresh")).toHaveTextContent("Made against your current revision");
  const diff = screen.getByTestId("library-proposal-diff");
  expect(diff).toHaveTextContent("changelog-writer / SKILL.md");
  expect(diff).toHaveTextContent("+2 −1");
  expect(screen.getByTestId("library-proposal-reach")).toHaveTextContent(
    "Accepting saves it here and sends it to everyone this skill is shared with (dev-laptop, ci-box)",
  );
  expect(screen.getByTestId("library-proposal-accept")).toBeEnabled();
});

test("Accept sends the operation id and says the item holds the change", async () => {
  api.libraryProposal.mockResolvedValue(review());
  api.acceptLibraryProposal.mockResolvedValue({ applied: true, revision: R9 });
  const settled = vi.fn();
  render(shown(proposal(), settled));
  const accept = await screen.findByTestId("library-proposal-accept");
  await waitFor(() => expect(accept).toBeEnabled());
  await userEvent.click(accept);
  expect(api.acceptLibraryProposal).toHaveBeenCalledWith(PEER, OP);
  expect(await screen.findByTestId("library-proposal-done")).toHaveTextContent("holds dev-laptop’s change now");
  expect(settled).toHaveBeenCalled();
});

test("a stale accept writes nothing and says to ask for a refresh", async () => {
  api.libraryProposal.mockResolvedValue(review());
  api.acceptLibraryProposal.mockRejectedValue(
    new ApiError(409, "the item changed since this change was made", { code: "stale" }),
  );
  render(shown());
  const accept = await screen.findByTestId("library-proposal-accept");
  await waitFor(() => expect(accept).toBeEnabled());
  // The owner saved in between: the re-read after the refusal shows it stale.
  api.libraryProposal.mockResolvedValue(review({ state: "stale", stale: true, current_revision: R9 }));
  await userEvent.click(accept);
  expect(await screen.findByTestId("library-proposal-error")).toHaveTextContent(
    "Nothing was written: your item changed since this change was made",
  );
  expect(await screen.findByTestId("library-proposal-stale")).toHaveTextContent(
    "Changed since they wrote this — ask them to refresh",
  );
  expect(screen.getByTestId("library-proposal-accept")).toBeDisabled();
});

test("a stale change reads Changed since and offers Close, never Accept", async () => {
  api.libraryProposal.mockResolvedValue(review({ state: "stale", stale: true, current_revision: R9 }));
  render(shown(proposal({ stale: true, current_revision: R9 })));
  const box = await screen.findByTestId("library-proposal-stale");
  expect(box).toHaveTextContent("is at 9f8e7d6 now, and this change was made against 7a1b2c3. Nothing was written.");
  expect(screen.getByTestId("library-proposal-accept")).toBeDisabled();
  expect(screen.queryByTestId("library-proposal-reject")).toBeNull();
  expect(screen.getByText("Close", { selector: "button" })).toBeEnabled();
});

test("a withdrawn change says the share ended and nothing was written", async () => {
  api.libraryProposal.mockResolvedValue(
    review({ state: "withdrawn", detail: "the share ended before the change was accepted", files: [], scan: null }),
  );
  render(shown(proposal({ state: "withdrawn" })));
  const box = await screen.findByTestId("library-proposal-withdrawn");
  expect(box).toHaveTextContent("Withdrawn: dev-laptop no longer has edit access");
  expect(box).toHaveTextContent("The share ended before the change was accepted. Nothing was written.");
  expect(screen.getByTestId("library-proposal-accept")).toBeDisabled();
});

test("a change holding a stored secret names the place, and Accept stays off", async () => {
  api.libraryProposal.mockResolvedValue(
    review({ scan: { ok: false, code: "refused", detail: 'Skill changelog-writer: "SKILL.md" line 3 holds one of your stored secrets' } }),
  );
  render(shown());
  expect(await screen.findByTestId("library-proposal-scan-hit")).toHaveTextContent('"SKILL.md" line 3');
  expect(screen.getByTestId("library-proposal-scan")).toHaveTextContent("Holds a secret");
  expect(screen.getByTestId("library-proposal-accept")).toBeDisabled();
});

test("Reject tells the peer no and changes nothing here", async () => {
  api.libraryProposal.mockResolvedValue(review());
  api.rejectLibraryProposal.mockResolvedValue({ rejected: true });
  render(shown());
  const reject = await screen.findByTestId("library-proposal-reject");
  await waitFor(() => expect(reject).toBeEnabled());
  await userEvent.click(reject);
  expect(api.rejectLibraryProposal).toHaveBeenCalledWith(PEER, OP);
  expect(await screen.findByTestId("library-proposal-done")).toHaveTextContent("dev-laptop is told no; nothing changed here");
});
