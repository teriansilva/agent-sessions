/** Shared repositories between paired instances (#2347 P2): the pure wording — the Until choices
 *  bounded by the server, the copy's percent and HERE state, the facts of a peer's repository, who
 *  added an item, Settings → Peers' line, and a copy's provenance. */
import { expect, test } from "vitest";

import type { RemoteRepo } from "../../types/remoteRepos";
import {
  accessGivenLabel,
  anyCopying,
  anyOfferOpen,
  copyPercent,
  copyProvenance,
  dayLabel,
  defaultExpiry,
  expiryChoices,
  hereState,
  isOfferable,
  isPeerCopyKey,
  levelHint,
  levelLabel,
  longestNote,
  offerOpen,
  offerOutcome,
  offerStateLabel,
  peerReposLine,
  remoteAddedBy,
  remoteFacts,
  seenLabel,
  sharedWithLabel,
  storageLeftLabel,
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

// ── Contribute (#2347 P3) ────────────────────────────────────────────

test("Until per level: Contribute 7 / 30 (default) / 90 days, Read 30 / 90 (default) / 1 year", () => {
  const byLevel = { read: 365 * DAY, contribute: 90 * DAY };
  const defaults = { read: 90 * DAY, contribute: 30 * DAY };
  const contribute = expiryChoices(byLevel.contribute);
  expect(contribute.map((c) => c.label)).toEqual(["7 days", "30 days", "90 days"]);
  expect(defaultExpiry(contribute, defaults.contribute).label).toBe("30 days");
  const read = expiryChoices(byLevel.read);
  expect(read.map((c) => c.label)).toEqual(["30 days", "90 days", "1 year"]);
  expect(defaultExpiry(read, defaults.read).label).toBe("90 days");
  expect(longestNote("contribute", byLevel.contribute)).toBe("Contribute lasts at most 90 days.");
  expect(longestNote("read", byLevel.read)).toBeNull();
  expect(longestNote("contribute", undefined)).toBeNull();
});

test("Contribute's hint and the storage its additions may use", () => {
  expect(levelHint("contribute")).toContain(
    "This BattleLab checks every file they send (size, hidden and key files, secrets) before it stores anything.",
  );
  expect(storageLeftLabel(412 * 2 ** 20, 2 * 2 ** 30)).toBe("1.6 GB left of 2 GB");
  expect(storageLeftLabel(3 * 2 ** 30, 2 * 2 ** 30)).toBe("0 B left of 2 GB");
  expect(accessGivenLabel("Stephan's lab", "contribute", "design-assets", NOW + 30 * DAY, NOW)).toBe(
    "Stephan's lab may read and add to design-assets until Jan 7, 2027.",
  );
  expect(accessGivenLabel("", "read", "design-assets", NOW + 10 * DAY, NOW)).toBe(
    "That instance may read design-assets until Dec 18.",
  );
});

test("an offer's state in the manual's words, and which are still on their way", () => {
  expect(["sending", "pulling", "judging", "stored", "refused", "unknown"].map(offerStateLabel)).toEqual(
    ["sending", "receiving", "checking", "added", "refused", "unknown"],
  );
  expect(["sending", "pulling", "judging"].every(offerOpen)).toBe(true);
  expect(["stored", "refused", "unknown"].some(offerOpen)).toBe(false);
  expect(anyOfferOpen([{ state: "stored" }, { state: "judging" }])).toBe(true);
  expect(anyOfferOpen([{ state: "stored" }, { state: "refused" }])).toBe(false);
  expect(anyOfferOpen([])).toBe(false);
});

test("what an offer became: the item and revision it was added as, or the server's reason", () => {
  const items = [{ item_id: "1111-2222-3333-4444", title: "Nightly e2e summary" }];
  const base = { message: null, item_id: null, result_item: null, result_rev: null };
  expect(offerOutcome({ ...base, state: "judging" }, items)).toBeNull();
  expect(
    offerOutcome({ ...base, state: "stored", result_item: "5555-6666-7777-8888", result_rev: 1 }, items),
  ).toBe("Added as a new item, r1.");
  expect(
    offerOutcome(
      { ...base, state: "stored", item_id: items[0].item_id, result_item: items[0].item_id, result_rev: 13 },
      items,
    ),
  ).toBe("Added as r13 of “Nightly e2e summary”.");
  expect(offerOutcome({ ...base, state: "stored", item_id: "9999-0000-1111-2222" }, items)).toBe(
    "Added as a new revision of its item.",
  );
  const secret = "The host refused it: a file looks like it holds a secret. Nothing was stored.";
  expect(offerOutcome({ ...base, state: "refused", message: secret }, items)).toBe(secret);
  expect(offerOutcome({ ...base, state: "refused" }, items)).toBe(
    "The host did not add it. Nothing was stored; try again.",
  );
  expect(offerOutcome({ ...base, state: "unknown" }, items)).toContain("access to that repository ended");
});

test("a copy from another instance's repository is never offered", () => {
  expect(isOfferable({ provenance: null })).toBe(true);
  expect(isOfferable({})).toBe(true);
  expect(isOfferable({ provenance: { kind: "peer", peer_id: "p" } })).toBe(false);
});
