/** Shared repositories between paired instances (#2347 P2): the pure wording — the Until choices
 *  bounded by the server, the copy's percent and HERE state, the facts of a peer's repository, who
 *  added an item, Settings → Peers' line, and a copy's provenance. */
import { expect, test } from "vitest";

import type { RemoteRepo } from "../../types/remoteRepos";
import {
  anyCopying,
  copyPercent,
  copyProvenance,
  dayLabel,
  defaultExpiry,
  expiryChoices,
  hereState,
  isPeerCopyKey,
  levelLabel,
  peerReposLine,
  remoteAddedBy,
  remoteFacts,
  seenLabel,
  sharedWithLabel,
} from "./remoteRepoModel";

const DAY = 86400;
// 2026-12-08 12:00 local time.
const NOW = new Date(2026, 11, 8, 12, 0).getTime() / 1000;

test("Until: 30 days, 90 days and 1 year for read, bounded by the level's longest", () => {
  expect(expiryChoices(365 * DAY).map((c) => c.label)).toEqual(["30 days", "90 days", "1 year"]);
  expect(expiryChoices(100 * DAY).map((c) => c.label)).toEqual(["30 days", "90 days"]);
  // A level that lasts at most 90 days (P3's contribute) gets the shorter set.
  expect(expiryChoices(90 * DAY).map((c) => c.label)).toEqual(["7 days", "30 days", "90 days"]);
  // Below every choice: the longest itself is the one choice.
  expect(expiryChoices(3 * DAY)).toEqual([{ id: "max", label: "3 days", seconds: 3 * DAY }]);
  // No bound given: the read set.
  expect(expiryChoices(undefined).map((c) => c.id)).toEqual(["30d", "90d", "1y"]);
});

test("the default Until is the server's default, else the longest under it", () => {
  const choices = expiryChoices(365 * DAY);
  expect(defaultExpiry(choices, 90 * DAY).label).toBe("90 days");
  expect(defaultExpiry(choices, 60 * DAY).label).toBe("30 days");
  expect(defaultExpiry(choices, undefined).label).toBe("30 days");
});

test("dates and times as the boards write them", () => {
  expect(dayLabel(NOW + 76 * DAY, NOW)).toBe("Feb 22, 2027");
  expect(dayLabel(NOW + 16 * DAY, NOW)).toBe("Dec 24");
  const morning = new Date(2026, 11, 8, 9, 14).getTime() / 1000;
  expect(seenLabel(morning, NOW)).toBe("09:14");
  expect(seenLabel(morning - 2 * DAY, NOW)).toBe("Dec 6, 09:14");
});

test("levels, the sharing fact and who added an item", () => {
  expect(levelLabel("read")).toBe("Read");
  expect(levelLabel("contribute")).toBe("Contribute");
  expect(sharedWithLabel(0)).toBe("not shared yet");
  expect(sharedWithLabel(1)).toBe("shared with 1 instance");
  expect(sharedWithLabel(2)).toBe("shared with 2 instances");
  expect(remoteAddedBy("host", "Stephan's lab")).toBe("Stephan's lab");
  expect(remoteAddedBy("you", "Stephan's lab")).toBe("this BattleLab");
  expect(remoteAddedBy("another instance", "Stephan's lab")).toBe("another instance");
});

test("a copy's percent never reads 100 while it copies, and HERE says where the item is", () => {
  expect(copyPercent({ done_bytes: 0, total_bytes: 0 })).toBe(0);
  expect(copyPercent({ done_bytes: 62, total_bytes: 100 })).toBe(62);
  expect(copyPercent({ done_bytes: 100, total_bytes: 100 })).toBe(99);
  const copy = { done_bytes: 0, total_bytes: 0, error: null, message: null, artifact_id: null };
  expect(hereState({ revision: 12, here: { artifact_id: "1", url: "/a/" }, copy: null })).toMatchObject({
    kind: "copied",
    label: "copied r12",
    artifactId: "1",
  });
  expect(
    hereState({ revision: 1, here: null, copy: { ...copy, state: "copying", done_bytes: 31, total_bytes: 50 } }),
  ).toEqual({ kind: "copying", label: "copying 62%", percent: 62 });
  expect(
    hereState({ revision: 1, here: null, copy: { ...copy, state: "failed", error: "checksum", message: "A file did not match." } }),
  ).toEqual({ kind: "failed", label: "Copy failed", message: "A file did not match." });
  expect(hereState({ revision: 1, here: null, copy: { ...copy, state: "failed", error: "x" } }).kind).toBe(
    "failed",
  );
  expect(hereState({ revision: 1, here: null, copy: null })).toEqual({ kind: "none", label: "not copied" });
  expect(anyCopying([{ here: null, copy: { ...copy, state: "copying" } }])).toBe(true);
  expect(anyCopying([{ here: null, copy: { ...copy, state: "failed" } }])).toBe(false);
});

const REMOTE: RemoteRepo = {
  peer_id: "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl",
  peer_name: "Stephan's lab",
  connected: true,
  repo_id: "4821-3307-9154-6602",
  name: "test-reports",
  description: "",
  level: "read",
  expires_at: NOW + 16 * DAY,
  revision: 1,
  items: 112,
  bytes: 0,
  quota_bytes: 0,
  updated_at: NOW,
  seen_at: NOW,
  items_seen_at: NOW,
};

test("a peer's repository facts: connected, or the list it was last seen with", () => {
  expect(remoteFacts(REMOTE, NOW)).toBe(
    "hosted by Stephan's lab · connected · 112 items · access until Dec 24",
  );
  const seen = new Date(2026, 11, 8, 9, 14).getTime() / 1000;
  expect(remoteFacts({ ...REMOTE, connected: false, seen_at: seen }, NOW)).toBe(
    "hosted by Stephan's lab · last seen 2 h ago · showing the list from 09:14 · 112 items · access until Dec 24",
  );
});

test("Settings → Peers: what is shared each way, or nothing at all", () => {
  const peer = REMOTE.peer_id;
  const grants = [
    { peer_id: peer, repo_name: "design-assets", level: "read" },
    { peer_id: "other", repo_name: "release-builds", level: "read" },
  ];
  expect(peerReposLine(peer, grants, [REMOTE])).toBe(
    "Repositories: you share design-assets (read) · they share test-reports with you",
  );
  expect(peerReposLine(peer, grants, [])).toBe("Repositories: you share design-assets (read)");
  expect(peerReposLine(peer, [], [REMOTE])).toBe("Repositories: they share test-reports with you");
  expect(peerReposLine("nobody", grants, [REMOTE])).toBeNull();
});

test("a copy's provenance names the repository and its host, never a session", () => {
  const p = { kind: "peer" as const, peer_id: REMOTE.peer_id, repo_id: "1", repo_name: "test-reports", item_id: "2", rev: 12 };
  expect(copyProvenance(p, "Stephan's lab")).toEqual({
    title: "Copy from test-reports",
    sub: "hosted by Stephan's lab · r12",
  });
  expect(copyProvenance(p, null).sub).toBe("hosted by a paired instance · r12");
  expect(copyProvenance({ kind: "peer" }, null)).toEqual({
    title: "Copy from a paired instance's repository",
    sub: "hosted by a paired instance",
  });
  expect(isPeerCopyKey(`peer:${REMOTE.peer_id}`)).toBe(true);
  expect(isPeerCopyKey("claude:abc")).toBe(false);
});
