import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { ApiError, api } from "../lib/api";
import { PEER_REPO_ROUTE, peerRepoPath } from "../lib/routes";
import type { RemoteRepoDetail, RemoteRepoItem } from "../types/remoteRepos";
import PeerArtifactRepo from "./PeerArtifactRepo";

vi.mock("../lib/api", async () => {
  const actual = await vi.importActual<typeof import("../lib/api")>("../lib/api");
  return { ...actual, api: { remoteRepo: vi.fn(), openRemoteRepoItem: vi.fn() } };
});

const PEER = "p".repeat(32);
const NOW = Math.floor(Date.now() / 1000);

const item = (item_id: string, title: string): RemoteRepoItem => ({
  item_id,
  title,
  why: "",
  kind: "file",
  revision: 1,
  files: 1,
  bytes: 10,
  added_by: "host",
  updated_at: NOW,
  here: null,
  copy: null,
});

const detail = (repo_id: string, name: string, items: RemoteRepoItem[]): RemoteRepoDetail => ({
  peer_id: PEER,
  peer_name: "Stephan's lab",
  connected: true,
  repo_id,
  name,
  description: "",
  level: "read",
  expires_at: NOW + 86_400,
  revision: 1,
  items,
  bytes: 10,
  quota_bytes: 1000,
  updated_at: NOW,
  seen_at: NOW,
  items_seen_at: NOW,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(api.remoteRepo).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

async function flush() {
  await act(async () => {
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
  });
}

test("an empty first answer fills in from a later read, without a reload (#2347)", async () => {
  // The server answers a stale view with the list it had and refreshes from the host behind it.
  vi.mocked(api.remoteRepo)
    .mockResolvedValueOnce(detail("1-1", "test-reports", []))
    .mockResolvedValue(detail("1-1", "test-reports", [item("9-9", "Nightly summary")]));
  render(
    <MemoryRouter initialEntries={[peerRepoPath(PEER, "1-1")]}>
      <Routes>
        <Route path={PEER_REPO_ROUTE} element={<PeerArtifactRepo />} />
      </Routes>
    </MemoryRouter>,
  );
  await flush();
  expect(screen.queryByText("Nightly summary")).toBeNull();
  await act(async () => {
    vi.advanceTimersByTime(2500);
  });
  await flush();
  expect(screen.getByText("Nightly summary")).toBeInTheDocument();
  // Bounded at rest: one read every 10 s, not a tight loop.
  const before = vi.mocked(api.remoteRepo).mock.calls.length;
  await act(async () => {
    vi.advanceTimersByTime(30_000);
  });
  await flush();
  expect(vi.mocked(api.remoteRepo).mock.calls.length - before).toBeLessThanOrEqual(3);
});

test("moving from a repository that is not shared to one that is shows the second (#2347)", async () => {
  vi.mocked(api.remoteRepo).mockImplementation(async (_peer, repo) => {
    if (repo === "1-1") throw new ApiError(404, "this repository is not shared with this instance");
    return detail("2-2", "design-assets", []);
  });
  let go: (to: string) => void = () => {};
  function Nav() {
    go = useNavigate();
    return null;
  }
  render(
    <MemoryRouter initialEntries={[peerRepoPath(PEER, "1-1")]}>
      <Nav />
      <Routes>
        <Route path={PEER_REPO_ROUTE} element={<PeerArtifactRepo />} />
      </Routes>
    </MemoryRouter>,
  );
  await flush();
  expect(screen.getByTestId("peer-repo-missing")).toBeInTheDocument();
  await act(async () => {
    go(peerRepoPath(PEER, "2-2"));
  });
  await flush();
  expect(screen.queryByTestId("peer-repo-missing")).toBeNull();
  expect(screen.getByRole("heading", { name: "design-assets" })).toBeInTheDocument();
});
