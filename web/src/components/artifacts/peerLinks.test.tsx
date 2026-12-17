/** Deep links for peers (#2709) in the pages: the host's Copy link for peers (one grantee a
 *  button, several a menu, none disabled; the path alone for a relay peer) on the repository page
 *  and on each item, and the receiver's item page that a link opens: it starts the open itself,
 *  once, through the CSRF-protected POST, polls the copy and offers Open; and says "no access, or it
 *  expired" or "not paired" in words. */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { ApiError } from "../../lib/api";
import { ARTIFACT_REPO_ROUTE, PEER_REPO_ITEM_ROUTE, artifactRepoPath, peerRepoItemPath } from "../../lib/routes";
import type { ArtifactRepo, ArtifactRepoItem } from "../../types/artifacts";
import type { RemoteRepoItemView, RepoAccessList, RepoGrant } from "../../types/remoteRepos";
import ArtifactRepoPage from "../../routes/ArtifactRepo";
import PeerArtifactRepoItem from "../../routes/PeerArtifactRepoItem";

vi.mock("../../lib/api", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../lib/api")>();
  return {
    ...real,
    api: {
      artifactRepo: vi.fn(),
      artifactRepoItems: vi.fn(),
      artifactRepoAccess: vi.fn(),
      federation: vi.fn().mockResolvedValue({ peers: [] }),
      remoteRepoItem: vi.fn(),
      openRemoteRepoItem: vi.fn(),
      projectEntities: vi.fn().mockResolvedValue({ projects: [] }),
      missions: vi.fn().mockResolvedValue({ missions: [] }),
      session: vi.fn().mockResolvedValue({ title: "x" }),
    },
  };
});
const { api } = await import("../../lib/api");

const HOST = "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl";
const REPO: ArtifactRepo = {
  id: "4821-3307-9154-6602",
  name: "design-assets",
  description: "",
  quota_bytes: 2 * 2 ** 30,
  bytes: 0,
  items: 1,
  created_at: 0,
  updated_at: 0,
};
const ITEM: ArtifactRepoItem = {
  id: "5505-6606-7707-8808",
  repository_id: REPO.id,
  title: "Load test",
  why: "",
  kind: "file",
  revision: 1,
  added_by: { kind: "operator" },
  source_artifact: null,
  created_at: 0,
  updated_at: 0,
  files: 1,
  bytes: 10,
  entry: "a.pdf",
  url: "/artifacts/i/5505-6606-7707-8808/",
};
const grant = (id: string, name: string, base: string | null): RepoGrant => ({
  grant_id: id,
  repo_id: REPO.id,
  peer_id: `${id}`.padEnd(32, "a"),
  peer_name: name,
  repo_name: REPO.name,
  level: "read",
  expires_at: 2_000_000_000,
  revision: 1,
  state: "live",
  created_at: 0,
  ended_at: null,
  end_reason: null,
  link_base: base,
});
const access = (grants: RepoGrant[]): RepoAccessList => ({
  grants,
  host_peer_id: HOST,
  levels: ["read"],
  default_level: "read",
  default_expires_in: { read: 90 * 86400 },
  max_expires_in_by_level: { read: 365 * 86400 },
});

let clip: string[];
beforeEach(() => {
  clip = [];
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: vi.fn(async (t: string) => void clip.push(t)) },
  });
});
afterEach(() => vi.clearAllMocks());

function host(grants: RepoGrant[]) {
  vi.mocked(api.artifactRepo).mockResolvedValue(REPO);
  vi.mocked(api.artifactRepoItems).mockResolvedValue({ items: [ITEM], total: 1, next_cursor: null });
  vi.mocked(api.artifactRepoAccess).mockResolvedValue(access(grants));
  return render(
    <MemoryRouter initialEntries={[artifactRepoPath(REPO.id)]}>
      <Routes>
        <Route path={ARTIFACT_REPO_ROUTE} element={<ArtifactRepoPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

test("one grantee: the page's button copies the full link and says so", async () => {
  host([grant("g1", "Stephan's lab", "https://lab.example.org/bl")]);
  const btn = await screen.findByRole("button", {
    name: "Copy a link to design-assets for Stephan's lab",
  });
  await userEvent.click(btn);
  expect(clip).toEqual([
    `https://lab.example.org/bl/library/artifacts/repositories/from/${HOST}/${REPO.id}`,
  ]);
  expect(await screen.findByRole("status")).toHaveTextContent("Link copied for Stephan's lab");
  // the item's own button names the item
  await userEvent.click(screen.getByRole("button", { name: "Copy a link to Load test for Stephan's lab" }));
  expect(clip[1]).toBe(
    `https://lab.example.org/bl/library/artifacts/repositories/from/${HOST}/${REPO.id}/items/${ITEM.id}`,
  );
});

test("several grantees: a menu, one entry each; a relay peer copies the path only", async () => {
  host([grant("g1", "Stephan's lab", "https://lab.example.org"), grant("g2", "Office box", null)]);
  const [pageTrigger] = await screen.findAllByRole("button", { name: /^Copy a link to design-assets for/ });
  await userEvent.click(pageTrigger);
  const office = await screen.findByRole("menuitem", { name: /Office box/ });
  expect(within(office).getByText("path only")).toBeInTheDocument();
  await userEvent.click(office);
  expect(clip).toEqual([`/library/artifacts/repositories/from/${HOST}/${REPO.id}`]);
  expect(await screen.findByRole("status")).toHaveTextContent(
    "paste it after their instance's address",
  );
});

test("nobody has access: the page's button is disabled and items have none", async () => {
  host([]);
  const btn = await screen.findByTestId("repo-copy-link");
  expect(btn).toBeDisabled();
  expect(screen.queryByTestId("item-copy-link")).toBeNull();
});

// ── the receiver ──────────────────────────────────────────────────────

const PEER_ITEM = {
  item_id: ITEM.id,
  title: "Load test",
  why: "",
  kind: "file" as const,
  revision: 1,
  files: 1,
  bytes: 10,
  added_by: "host",
  updated_at: 0,
};
const view = (over: Partial<RemoteRepoItemView>): RemoteRepoItemView => ({
  peer_id: HOST,
  repo_id: REPO.id,
  item_id: ITEM.id,
  paired: true,
  peer_name: "Stephan's lab",
  connected: true,
  seen_at: 0,
  repo: { name: "design-assets", description: "", level: "read", expires_at: 2_000_000_000 },
  item: null,
  copy: null,
  kept: null,
  ...over,
});

function receiver() {
  return render(
    <MemoryRouter initialEntries={[peerRepoItemPath(HOST, REPO.id, ITEM.id)]}>
      <Routes>
        <Route path={PEER_REPO_ITEM_ROUTE} element={<PeerArtifactRepoItem />} />
      </Routes>
    </MemoryRouter>,
  );
}

test("a cold link: the page opens the item once, shows the copy, then Open", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    vi.mocked(api.remoteRepoItem)
      .mockResolvedValueOnce(view({}))
      .mockResolvedValueOnce(
        view({
          item: { ...PEER_ITEM, here: null },
          copy: { state: "copying", done_bytes: 4, total_bytes: 10, error: null, message: null, artifact_id: null },
        }),
      )
      .mockResolvedValue(
        view({ item: { ...PEER_ITEM, here: { artifact_id: "3141-5926-5358-9793", url: "/a/" } } }),
      );
    vi.mocked(api.openRemoteRepoItem).mockResolvedValue({
      state: "copying",
      done_bytes: 0,
      total_bytes: 10,
      error: null,
      message: null,
      artifact_id: null,
    });
    receiver();
    expect(await screen.findByTestId("peer-item-copying")).toBeInTheDocument();
    expect(await screen.findByText(/40% ·/)).toBeInTheDocument();
    expect(screen.getByTestId("peer-item-level")).toHaveTextContent("Read until");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    const open = await screen.findByTestId("peer-item-open");
    expect(open).toHaveAttribute("href", expect.stringContaining("/artifacts/3141-5926-5358-9793/"));
    expect(api.openRemoteRepoItem).toHaveBeenCalledTimes(1);
    expect(api.openRemoteRepoItem).toHaveBeenCalledWith(HOST, REPO.id, ITEM.id);
  } finally {
    vi.useRealTimers();
  }
});

test("a copy already here but outside the mirror: the open's answer gives Open (#2709 review)", async () => {
  // The read names neither the item nor a copy (a restart dropped the finished copy's record), only
  // an older kept revision; the open's `done` answer is what proves the latest one is here.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    vi.mocked(api.remoteRepoItem).mockResolvedValue(
      view({ kept: { rev: 1, artifact_id: "2718-2818-2845-9045", url: "/k/", copied_at: 5 } }),
    );
    vi.mocked(api.openRemoteRepoItem).mockResolvedValue({
      state: "done",
      artifact_id: "3141-5926-5358-9793",
      url: "/a/",
    });
    receiver();
    const open = await screen.findByTestId("peer-item-open");
    expect(open).toHaveAttribute("href", expect.stringContaining("/artifacts/3141-5926-5358-9793/"));
    const reads = vi.mocked(api.remoteRepoItem).mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(vi.mocked(api.remoteRepoItem).mock.calls.length).toBe(reads); // no endless loading poll
    expect(api.openRemoteRepoItem).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

test("an item already here opens without asking the host", async () => {
  vi.mocked(api.remoteRepoItem).mockResolvedValue(
    view({ item: { ...PEER_ITEM, here: { artifact_id: "3141-5926-5358-9793", url: "/a/" } } }),
  );
  receiver();
  expect(await screen.findByTestId("peer-item-ready")).toBeInTheDocument();
  expect(api.openRemoteRepoItem).not.toHaveBeenCalled();
});

test("no grant: one wording for revoked and expired, and a kept copy stays usable", async () => {
  vi.mocked(api.remoteRepoItem).mockResolvedValue(view({ repo: null }));
  vi.mocked(api.openRemoteRepoItem).mockRejectedValue(
    new ApiError(404, "no access", { code: "no_access", detail: "no access" }),
  );
  const first = receiver();
  expect(await screen.findByTestId("peer-item-no-access")).toHaveTextContent(
    "You no longer have access to this repository, or it expired.",
  );
  first.unmount();
  vi.mocked(api.remoteRepoItem).mockResolvedValue(
    view({ repo: null, kept: { rev: 2, artifact_id: "2718-2818-2845-9045", url: "/x/", copied_at: 0 } }),
  );
  receiver();
  expect(await screen.findByTestId("peer-item-kept")).toHaveTextContent("the host no longer shares this");
  expect(screen.getByTestId("peer-item-open")).toHaveAttribute(
    "href",
    expect.stringContaining("/artifacts/2718-2818-2845-9045/"),
  );
});

test("an unpaired host: said in words, and nothing is opened", async () => {
  vi.mocked(api.remoteRepoItem).mockResolvedValue(view({ paired: false, peer_name: "", repo: null }));
  receiver();
  expect(await screen.findByTestId("peer-item-unpaired")).toBeInTheDocument();
  await waitFor(() => expect(api.remoteRepoItem).toHaveBeenCalled());
  expect(api.openRemoteRepoItem).not.toHaveBeenCalled();
});

test("deleted on the host and host offline", async () => {
  vi.mocked(api.remoteRepoItem).mockResolvedValue(view({}));
  vi.mocked(api.openRemoteRepoItem).mockRejectedValueOnce(
    new ApiError(404, "gone", { code: "gone", detail: "gone" }),
  );
  const first = receiver();
  expect(await screen.findByTestId("peer-item-gone")).toBeInTheDocument();
  first.unmount();
  vi.mocked(api.remoteRepoItem).mockResolvedValue(view({ connected: false }));
  vi.mocked(api.openRemoteRepoItem).mockRejectedValueOnce(
    new ApiError(503, "offline", { code: "peer_offline", detail: "offline" }),
  );
  receiver();
  expect(await screen.findByTestId("peer-item-offline")).toHaveTextContent("Stephan's lab is not connected");
});
