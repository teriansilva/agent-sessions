import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";
import type { SharedItem } from "../../lib/librarySharing";

// Library › Skills › Shared with me (#2128 P2, board 2).
const api = vi.hoisted(() => ({
  libraryShared: vi.fn(),
  stopLibrarySync: vi.fn(),
  localSkill: vi.fn(),
  localSkills: vi.fn(),
  saveLocalSkill: vi.fn(),
  libraryUpdate: vi.fn(),
  specialist: vi.fn(),
  createSpecialist: vi.fn(),
  templates: vi.fn(),
  createTemplate: vi.fn(),
}));
vi.mock("../../lib/api", async (orig) => ({
  ...(await orig<typeof import("../../lib/api")>()),
  api,
}));

const { SharedWithMe } = await import("./SharedWithMe");

const LAB = "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl";
const UPDATE = { content: "c".repeat(64), digest: "d".repeat(64), size: 1, staged_at: 1 };
const row = (over: Partial<SharedItem>): SharedItem => ({
  peer_id: LAB,
  peer_name: "marta-lab",
  grant_id: "g7Jx9aBcDeFgHiJkLmNoPq",
  kind: "skill",
  owner_item_id: "changelog-writer",
  title: "Changelog writer",
  level: "use",
  local_id: "peer-m5tr2kxw-changelog-writer",
  state: "shared",
  end_reason: null,
  apply_mode: "review",
  in_sync: true,
  update: null,
  owner_online: true,
  ...over,
});
const SHARED = [
  row({}),
  row({ grant_id: "h7Jx9aBcDeFgHiJkLmNoPq", title: "Semver check", local_id: "peer-m5tr2kxw-semver-check", in_sync: false, update: UPDATE }),
  row({ grant_id: "i7Jx9aBcDeFgHiJkLmNoPq", title: "Release notes style", owner_online: false }),
  row({ grant_id: "j7Jx9aBcDeFgHiJkLmNoPq", title: "PR triage", state: "detached", end_reason: "ended" }),
  row({ grant_id: "k7Jx9aBcDeFgHiJkLmNoPq", kind: "playbook", title: "A playbook" }),
];

const shown = () => (
  <StrictMode>
    <MemoryRouter initialEntries={["/library/skills?view=shared"]}>
      <Routes>
        <Route path="/library/skills" element={<SharedWithMe kind="skill" />} />
        <Route path="/library/skills/:id" element={<p data-testid="opened">opened</p>} />
      </Routes>
    </MemoryRouter>
  </StrictMode>
);

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
  api.libraryShared.mockResolvedValue({ shared: SHARED, mirrored: [], owner: true });
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});

test("one card per shared skill, each with its state; only a waiting one leads with Review update", async () => {
  render(shown());
  const cards = await screen.findAllByTestId("shared-card");
  expect(cards.map((c) => c.getAttribute("data-state"))).toEqual(["in_sync", "waiting", "offline", "detached"]);
  expect(screen.getByTestId("shared-waiting")).toHaveTextContent("1 update waiting for your review");
  expect(within(cards[0]).getByTestId("shared-state")).toHaveTextContent("In sync with marta-lab · updates: Reviewed");
  expect(within(cards[0]).getByText("marta-lab")).toBeInTheDocument();
  expect(within(cards[1]).getByTestId("shared-review")).toHaveTextContent("Review update");
  expect(within(cards[0]).queryByTestId("shared-review")).toBeNull();
  expect(within(cards[2]).getByTestId("shared-state")).toHaveTextContent("marta-lab is offline. New changes arrive when it reconnects.");
  expect(within(cards[3]).getByTestId("shared-state")).toHaveTextContent("No longer shared. marta-lab stopped sharing it.");
});

test("Make a local copy saves an ordinary copy under the owner's id and opens it", async () => {
  api.localSkill.mockResolvedValue({ id: "peer-m5tr2kxw-changelog-writer", revision: "r".repeat(64), files: { "SKILL.md": "x" } });
  api.localSkills.mockResolvedValue({ skills: [{ id: "changelog-writer-copy" }] });
  api.saveLocalSkill.mockResolvedValue({
    operation: "o",
    state: "complete",
    result: { kind: "skill", id: "changelog-writer-copy-2", revision: "r", gallery_origin: null },
  });
  render(shown());
  const cards = await screen.findAllByTestId("shared-card");
  await userEvent.click(within(cards[0]).getByTestId("shared-more"));
  await userEvent.click(await screen.findByTestId("shared-copy"));
  await waitFor(() =>
    expect(api.saveLocalSkill).toHaveBeenCalledWith(
      "peer-m5tr2kxw-changelog-writer",
      "changelog-writer-copy-2",
      "r".repeat(64),
      null,
      { "SKILL.md": "x" },
      expect.any(String),
    ),
  );
  expect(await screen.findByTestId("opened")).toBeInTheDocument();
});

test("Stop syncing is confirmed and re-reads the list", async () => {
  api.stopLibrarySync.mockResolvedValue(row({ state: "detached" }));
  render(shown());
  const cards = await screen.findAllByTestId("shared-card");
  await userEvent.click(within(cards[0]).getByTestId("shared-more"));
  await userEvent.click(await screen.findByTestId("shared-stop"));
  const confirm = screen.getByRole("dialog", { name: "Stop syncing “Changelog writer”?" });
  await userEvent.click(within(confirm).getByRole("button", { name: "Stop syncing" }));
  expect(api.stopLibrarySync).toHaveBeenCalledWith(LAB, "g7Jx9aBcDeFgHiJkLmNoPq");
  await waitFor(() => expect(api.libraryShared.mock.calls.length).toBeGreaterThan(2));
});

test("nothing shared: the empty state links to Settings → Peers", async () => {
  api.libraryShared.mockResolvedValue({ shared: [], mirrored: [], owner: true });
  render(shown());
  expect(await screen.findByTestId("shared-empty")).toHaveTextContent("Nothing shared with you yet");
  expect(screen.getByRole("link", { name: "Open Settings → Peers" })).toBeInTheDocument();
});

test("Specialists › Shared with me (#2128 P4): its own cards, and a local copy is a new specialist", async () => {
  const captain = row({
    grant_id: "m7Jx9aBcDeFgHiJkLmNoPq",
    kind: "specialist",
    owner_item_id: "release-captain",
    title: "Release captain",
    local_id: "peer-m5tr2kxw-release-captain",
  });
  api.libraryShared.mockResolvedValue({ shared: [...SHARED, captain], mirrored: [], owner: true });
  const current = {
    version: 3,
    created_at: 1,
    title: "Release captain",
    summary: "Ships it.",
    skills: [{ id: "peer-m5tr2kxw-changelog-writer", revision: "r".repeat(64) }],
    engine: "claude",
    model: "default",
    effort: null,
    capacity: 2,
  };
  api.specialist.mockResolvedValue({ id: captain.local_id, current });
  api.createSpecialist.mockResolvedValue({ id: "release-captain" });
  render(
    <MemoryRouter initialEntries={["/library/specialists?view=shared"]}>
      <Routes>
        <Route path="/library/specialists" element={<SharedWithMe kind="specialist" />} />
        <Route path="/library/specialists/:id" element={<p data-testid="opened">opened</p>} />
      </Routes>
    </MemoryRouter>,
  );
  const cards = await screen.findAllByTestId("shared-card");
  expect(cards).toHaveLength(1);
  expect(cards[0]).toHaveTextContent("Specialist");
  expect(within(cards[0]).getByRole("link", { name: /Open specialist/ })).toHaveAttribute(
    "href",
    "/library/specialists/peer-m5tr2kxw-release-captain",
  );
  await userEvent.click(within(cards[0]).getByTestId("shared-more"));
  await userEvent.click(await screen.findByTestId("shared-copy"));
  await screen.findByTestId("opened");
  const { version: _v, created_at: _c, ...draft } = current;
  void _v;
  void _c;
  expect(api.createSpecialist).toHaveBeenCalledWith(draft);
});

test("Templates and Variables › Shared with me (#2128 P4b): a template copies, a variable doesn't", async () => {
  const note = row({
    grant_id: "n7Jx9aBcDeFgHiJkLmNoPq",
    kind: "template",
    owner_item_id: "deploy-note",
    title: "Deploy note",
    local_id: "peer-m5tr2kxw-deploy-note",
  });
  const token = row({
    grant_id: "o7Jx9aBcDeFgHiJkLmNoPq",
    kind: "variable",
    owner_item_id: "api_token",
    title: "api_token",
    local_id: "peer_m5tr2kxw_api_token",
  });
  api.libraryShared.mockResolvedValue({ shared: [...SHARED, note, token], mirrored: [], owner: true });
  const tpl = {
    id: note.local_id,
    name: "Deploy note",
    description: "d",
    tags: ["ops"],
    body: "Ship {{env}}",
    fields: [{ name: "env", source: "library", variable: "peer_m5tr2kxw_env" }],
    images: [],
  };
  api.templates.mockResolvedValue({ templates: [tpl], limits: { name_max: 120 } });
  api.createTemplate.mockResolvedValue({ id: "deploy-note-copy" });
  const { unmount } = render(
    <MemoryRouter initialEntries={["/templates?view=shared"]}>
      <Routes>
        <Route path="/templates" element={<SharedWithMe kind="template" />} />
        <Route path="/templates/:id" element={<p data-testid="opened">opened</p>} />
      </Routes>
    </MemoryRouter>,
  );
  const cards = await screen.findAllByTestId("shared-card");
  expect(cards).toHaveLength(1);
  expect(cards[0]).toHaveTextContent("Template");
  await userEvent.click(within(cards[0]).getByTestId("shared-more"));
  await userEvent.click(await screen.findByTestId("shared-copy"));
  await screen.findByTestId("opened");
  expect(api.createTemplate).toHaveBeenCalledWith({
    name: "Deploy note (copy)",
    description: "d",
    tags: ["ops"],
    body: "Ship {{env}}",
    fields: tpl.fields,
    images: [],
  });
  unmount();

  render(
    <MemoryRouter initialEntries={["/library/variables?view=shared"]}>
      <Routes>
        <Route path="/library/variables" element={<SharedWithMe kind="variable" />} />
      </Routes>
    </MemoryRouter>,
  );
  const vars = await screen.findAllByTestId("shared-card");
  expect(vars).toHaveLength(1);
  expect(within(vars[0]).getByRole("link", { name: /Open variable/ })).toHaveAttribute(
    "href",
    "/library/variables?q=peer_m5tr2kxw_api_token",
  );
  expect(screen.getByTestId("shared-with-me")).toHaveTextContent("you set your own");
  await userEvent.click(within(vars[0]).getByTestId("shared-more"));
  await screen.findByRole("menuitem", { name: /Export as file/ });
  expect(screen.queryByTestId("shared-copy")).toBeNull();
});
