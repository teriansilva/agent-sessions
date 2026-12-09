import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";

// Share with a peer… for a Library item (#2128 P2, board 1). The layout, the phone sheet and the
// 44 px targets are the browser spec's (e2e/library-sharing.spec.ts); this pins the rules.
const api = vi.hoisted(() => ({
  federation: vi.fn(),
  libraryPreview: vi.fn(),
  libraryGrants: vi.fn(),
  createLibraryGrant: vi.fn(),
  revokeLibraryGrant: vi.fn(),
}));
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api,
}));

const { ApiError } = await import("../../lib/api");
const { LibraryShareDialog } = await import("./LibraryShareDialog");

const LAB = "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl";
const CI = "b7nd4qzse2vkx6mhp3ytw5caj4ruo2gf";
const NOW = Date.now() / 1000;
const peer = (peer_id: string, name: string, connected: boolean) => ({
  peer_id,
  name,
  state: "trusted",
  connected,
  refused: false,
  reachable_by: ["direct"],
  created_at: NOW - 86400,
  last_seen_at: NOW - 3 * 86400,
  revision: 1,
});
const FED = {
  owner: true,
  self: { peer_id: "x".repeat(32), name: "battlelab-hq", reachable_by: [] },
  peers: [peer(LAB, "lab-west", true), peer(CI, "ci-box", false)],
  invites: [],
  pairings: [],
};
const PREVIEW = {
  kind: "playbook",
  id: "release-checklist",
  title: "Release checklist",
  items: [
    { kind: "skill", id: "changelog-writer", title: "Changelog writer" },
    { kind: "skill", id: "semver-check", title: "Semver check" },
    { kind: "playbook", id: "release-checklist", title: "Release checklist" },
  ],
};
const grant = (over = {}) => ({
  grant_id: "g7Jx9aBcDeFgHiJkLmNoPq",
  kind: "playbook",
  id: "release-checklist",
  peer_id: CI,
  level: "use",
  expires_at: null,
  revision: 1,
  state: "live",
  created_at: NOW - 86400,
  ended_at: null,
  end_reason: null,
  title: "Release checklist",
  along: 2,
  ...over,
});

const shown = () => (
  <StrictMode>
    <MemoryRouter>
      <LibraryShareDialog kind="playbook" id="release-checklist" title="Release checklist" onClose={() => {}} />
    </MemoryRouter>
  </StrictMode>
);

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.federation.mockResolvedValue(FED);
  api.libraryPreview.mockResolvedValue(PREVIEW);
  api.libraryGrants.mockResolvedValue({ grants: [] });
});

test("opens on Use and Never, lists what goes along, and states the secrets rule with its limit", async () => {
  render(shown());
  const dialog = await screen.findByRole("dialog", { name: "Share with a peer" });
  const access = within(dialog).getByRole("radiogroup", { name: "Access" });
  expect(within(access).getByRole("radio", { name: /^Use/ })).toHaveAttribute("aria-checked", "true");
  // Edit (#2128 P3) can be chosen and says each change waits for review.
  const edit = within(access).getByRole("radio", { name: /^Edit/ });
  expect(edit).toBeEnabled();
  expect(edit).toHaveAttribute("aria-checked", "false");
  expect(edit).toHaveTextContent("Each one waits for your review");
  expect(within(dialog).getByRole("radio", { name: "Never" })).toHaveAttribute("aria-checked", "true");
  const items = await within(dialog).findByTestId("library-share-items");
  expect(within(items).getAllByRole("listitem")).toHaveLength(3);
  expect(items).toHaveTextContent(/Release checklist.*Chosen/);
  expect(items).toHaveTextContent(/Changelog writer\s*Included — needed by Release checklist/);
  const secrets = within(dialog).getByTestId("library-share-secrets");
  expect(secrets).toHaveTextContent("Known secret values never travel.");
  expect(secrets).toHaveTextContent("these 3 items");
  expect(secrets).toHaveTextContent("is not caught: read the text before you share it");
  expect(within(dialog).getByTestId("library-share-gets")).toHaveTextContent(
    "What lab-west gets: a read-only copy marked “shared by battlelab-hq”",
  );
});

test("Share sends use, the chosen peer and no expiry, then lists the share", async () => {
  api.createLibraryGrant.mockResolvedValue(grant({ peer_id: LAB }));
  render(shown());
  const go = await screen.findByTestId("library-share-go");
  await waitFor(() => expect(go).toBeEnabled());
  api.libraryGrants.mockResolvedValue({ grants: [grant({ peer_id: LAB })] });
  await userEvent.click(go);
  expect(api.createLibraryGrant).toHaveBeenCalledWith({
    kind: "playbook",
    id: "release-checklist",
    peer_id: LAB,
    expires_in: null,
    level: "use",
  });
  expect(await screen.findByTestId("library-share-done")).toHaveTextContent("Shared with lab-west (Use) · no expiry");
  expect(screen.getByTestId("library-share-grant")).toHaveTextContent(/lab-west\s*use\s*no expiry/);
  // Already shared with that peer: Share is off and says why.
  expect(go).toBeDisabled();
  expect(screen.getByTestId("library-share-existing")).toHaveTextContent("Already shared with lab-west");
});

test("an expiry is sent in seconds", async () => {
  api.createLibraryGrant.mockResolvedValue(grant({ peer_id: LAB }));
  render(shown());
  await userEvent.click(await screen.findByRole("radio", { name: "30 days" }));
  const go = screen.getByTestId("library-share-go");
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go);
  expect(api.createLibraryGrant).toHaveBeenCalledWith(expect.objectContaining({ expires_in: 30 * 86400 }));
});

test("a scan hit in the preview names the place, never the value, and nothing can be shared", async () => {
  api.libraryPreview.mockRejectedValue(
    new ApiError(422, 'Skill changelog-writer: "SKILL.md" line 14 holds one of your stored secrets', {
      code: "refused",
      detail: "x",
    }),
  );
  render(shown());
  const refused = await screen.findByTestId("library-share-refused");
  expect(refused).toHaveTextContent("Not shared: a stored secret or a credential was found.");
  expect(refused).toHaveTextContent('"SKILL.md" line 14');
  expect(refused).toHaveTextContent("Nothing left this instance.");
  expect(screen.getByTestId("library-share-go")).toBeDisabled();
});

test("a synced copy from another instance can't be shared onward", async () => {
  api.libraryPreview.mockRejectedValue(
    new ApiError(422, "this is a copy another instance keeps in sync; make a local copy to share it", {
      code: "invalid",
    }),
  );
  render(shown());
  const refused = await screen.findByTestId("library-share-refused");
  expect(refused).toHaveTextContent("This can't be shared.");
  expect(refused).toHaveTextContent("make a local copy to share it");
  expect(screen.getByTestId("library-share-go")).toBeDisabled();
});

test("Revoke ends one share and the list is read again", async () => {
  api.libraryGrants.mockResolvedValue({ grants: [grant()] });
  api.revokeLibraryGrant.mockResolvedValue(grant({ state: "revoked" }));
  render(shown());
  const revoke = await screen.findByRole("button", { name: "Revoke for ci-box" });
  api.libraryGrants.mockResolvedValue({ grants: [] });
  await userEvent.click(revoke);
  expect(api.revokeLibraryGrant).toHaveBeenCalledWith("g7Jx9aBcDeFgHiJkLmNoPq");
  await waitFor(() => expect(screen.queryByTestId("library-share-grant")).toBeNull());
});

test("no paired instance: the dialog says so and links to Settings → Peers", async () => {
  api.federation.mockResolvedValue({ ...FED, peers: [] });
  render(shown());
  expect(await screen.findByTestId("library-share-none")).toHaveTextContent("No paired instances yet.");
  expect(screen.getByRole("link", { name: "Open Settings → Peers" })).toBeInTheDocument();
  expect(screen.getByTestId("library-share-go")).toBeDisabled();
});

test("Edit sends edit and says the peer's changes wait for review (#2128 P3)", async () => {
  api.createLibraryGrant.mockResolvedValue(grant({ peer_id: LAB, level: "edit" }));
  render(shown());
  const dialog = await screen.findByRole("dialog", { name: "Share with a peer" });
  const go = await screen.findByTestId("library-share-go");
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(within(dialog).getByRole("radio", { name: /^Edit/ }));
  expect(within(dialog).getByRole("radio", { name: /^Edit/ })).toHaveAttribute("aria-checked", "true");
  expect(within(dialog).getByTestId("library-share-gets")).toHaveTextContent(
    "With Edit, lab-west can propose changes. Nothing changes here until you accept one",
  );
  await userEvent.click(go);
  expect(api.createLibraryGrant).toHaveBeenCalledWith(expect.objectContaining({ level: "edit" }));
  expect(await screen.findByTestId("library-share-done")).toHaveTextContent("Shared with lab-west (Edit)");
});

test("a specialist is shared to use only, and the peer chooses what runs it (#2128 P4)", async () => {
  api.libraryPreview.mockResolvedValue({
    kind: "specialist",
    id: "release-captain",
    title: "Release captain",
    items: [
      { kind: "skill", id: "changelog-writer", title: "Changelog writer" },
      { kind: "specialist", id: "release-captain", title: "Release captain" },
    ],
  });
  api.createLibraryGrant.mockResolvedValue(grant({ peer_id: LAB, kind: "specialist", id: "release-captain" }));
  render(
    <MemoryRouter>
      <LibraryShareDialog kind="specialist" id="release-captain" title="Release captain" onClose={() => {}} />
    </MemoryRouter>,
  );
  const dialog = await screen.findByRole("dialog", { name: "Share with a peer" });
  const edit = within(dialog).getByRole("radio", { name: /^Edit/ });
  expect(edit).toBeDisabled();
  expect(edit).toHaveTextContent("A specialist is shared to use only.");
  expect(within(dialog).getByTestId("library-share-gets")).toHaveTextContent(
    "lab-west chooses the agent and model it runs on there; yours goes along only as a suggestion.",
  );
  const items = await within(dialog).findByTestId("library-share-items");
  expect(items).toHaveTextContent(/Changelog writer\s*Included — needed by Release captain/);
  const go = screen.getByTestId("library-share-go");
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go);
  expect(api.createLibraryGrant).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "specialist", id: "release-captain", level: "use" }),
  );
});

test("a template is shared to use, with its variables; a secret goes as its definition (#2128 P4b)", async () => {
  // The template travels under a slug of its name, never its local id.
  api.libraryPreview.mockResolvedValue({
    kind: "template",
    id: "a1b2c3d4e5f6a7b8c9d0e1f2",
    title: "Deploy note",
    items: [
      { kind: "variable", id: "api_token", title: "API token" },
      { kind: "template", id: "deploy-note", title: "Deploy note" },
    ],
  });
  api.createLibraryGrant.mockResolvedValue(grant({ peer_id: LAB, kind: "template", id: "a1b2c3d4e5f6a7b8c9d0e1f2" }));
  render(
    <MemoryRouter>
      <LibraryShareDialog kind="template" id="a1b2c3d4e5f6a7b8c9d0e1f2" title="Deploy note" onClose={() => {}} />
    </MemoryRouter>,
  );
  const dialog = await screen.findByRole("dialog", { name: "Share with a peer" });
  const edit = within(dialog).getByRole("radio", { name: /^Edit/ });
  expect(edit).toBeDisabled();
  expect(edit).toHaveTextContent("A template is shared to use only.");
  expect(within(dialog).getByTestId("library-share-gets")).toHaveTextContent(
    "A secret goes as its definition only: lab-west sets their own value.",
  );
  const items = await within(dialog).findByTestId("library-share-items");
  expect(items).toHaveTextContent(/API token\s*Included — needed by Deploy note/);
  expect(items).toHaveTextContent(/Deploy note\s*deploy-note\s*Chosen/);
  expect(dialog).toHaveTextContent("A template can't fill its fields without the variables they use");
  const go = screen.getByTestId("library-share-go");
  await waitFor(() => expect(go).toBeEnabled());
  await userEvent.click(go);
  expect(api.createLibraryGrant).toHaveBeenCalledWith(
    expect.objectContaining({ kind: "template", id: "a1b2c3d4e5f6a7b8c9d0e1f2", level: "use" }),
  );
});
