import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { beforeEach, expect, test, vi } from "vitest";
import type { SharedItem } from "../../lib/librarySharing";

// Propose a change (#2128 P3): the proposer edits an Edit share's files and sends the change to
// its owner. The copy stays as it is; a refusal names the place, and nothing is sent.
const api = vi.hoisted(() => ({
  libraryEditable: vi.fn(),
  proposeLibraryChange: vi.fn(),
}));
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api,
}));

const { ApiError } = await import("../../lib/api");
const { ProposeChange } = await import("./ProposeChange");

const PEER = "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl";
const GRANT = "g7Jx9aBcDeFgHiJkLmNoPq";
const item: SharedItem = {
  peer_id: PEER,
  peer_name: "lab-west",
  grant_id: GRANT,
  kind: "skill",
  owner_item_id: "changelog-writer",
  title: "Changelog writer",
  level: "edit",
  local_id: "peer-m5tr2kxw-changelog-writer",
  state: "shared",
  end_reason: null,
  apply_mode: "review",
  in_sync: true,
  update: null,
  owner_online: true,
};
const FILES = {
  peer_id: PEER,
  grant_id: GRANT,
  kind: "skill",
  local_id: item.local_id,
  title: item.title,
  base_revision: "a".repeat(64),
  files: [
    { path: "SKILL.md", text: "# Changelog writer\n\nOne line per change.\n" },
    { path: "references/style.md", text: "Keep it plain.\n" },
    { path: "logo.png", text: null },
  ],
};

const shown = (onSent = vi.fn()) => (
  <StrictMode>
    <ProposeChange item={item} onClose={() => {}} onSent={onSent} />
  </StrictMode>
);

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.libraryEditable.mockResolvedValue(FILES);
});

test("the files open for editing, a binary one is kept, and Send waits for a change", async () => {
  render(shown());
  const text = await screen.findByTestId("library-propose-text");
  expect(text).toHaveValue("# Changelog writer\n\nOne line per change.\n");
  expect(screen.getAllByTestId("library-propose-file")).toHaveLength(2);
  expect(screen.getByText("binary · kept as it is")).toBeInTheDocument();
  expect(screen.getByTestId("library-propose-lead")).toHaveTextContent("nothing changes here until lab-west accepts it");
  expect(screen.getByTestId("library-propose-send")).toBeDisabled();
});

test("Send sends every text file with the edit and says the copy stays as it is", async () => {
  api.proposeLibraryChange.mockResolvedValue({ operation_id: "o".repeat(22), state: "sending", detail: null, created_at: 1, updated_at: 1 });
  const sent = vi.fn();
  render(shown(sent));
  const text = await screen.findByTestId("library-propose-text");
  fireEvent.change(text, { target: { value: "# Changelog writer\n\nOne line per change, with its PR.\n" } });
  expect(screen.getAllByTestId("library-propose-file")[0]).toHaveTextContent("edited");
  await userEvent.click(screen.getByTestId("library-propose-send"));
  expect(api.proposeLibraryChange).toHaveBeenCalledWith(PEER, GRANT, {
    "SKILL.md": "# Changelog writer\n\nOne line per change, with its PR.\n",
    "references/style.md": "Keep it plain.\n",
  }, "a".repeat(64));
  expect(await screen.findByTestId("library-propose-done")).toHaveTextContent(
    "Sent to lab-west. Your copy stays as it is until lab-west accepts the change",
  );
  expect(sent).toHaveBeenCalled();
});

test("a secret found here is named by place and nothing is sent", async () => {
  api.proposeLibraryChange.mockRejectedValue(
    new ApiError(422, 'Skill changelog-writer: "SKILL.md" line 3 holds one of your stored secrets', { code: "refused" }),
  );
  render(shown());
  const text = await screen.findByTestId("library-propose-text");
  fireEvent.change(text, { target: { value: "# x\n\nuse the token\n" } });
  await userEvent.click(screen.getByTestId("library-propose-send"));
  expect(await screen.findByTestId("library-propose-error")).toHaveTextContent(
    'Nothing was sent: Skill changelog-writer: "SKILL.md" line 3 holds one of your stored secrets',
  );
  await waitFor(() => expect(screen.getByTestId("library-propose-send")).toBeEnabled());
});
