/** Deep links for peers (#2709): the link a host copies (0 / 1 / n grantees, the deployment prefix,
 *  the relay's path-only fallback, ids never names) and the state of the item page a link opens. */
import { describe, expect, test } from "vitest";

import { loginRedirectUrl } from "../../lib/api";
import { PEER_REPO_ITEM_ROUTE, peerRepoItemPath } from "../../lib/routes";
import type { RemoteRepoItemView, RepoAccessList, RepoGrant } from "../../types/remoteRepos";
import { cleanBase, copiedLabel, itemPageState, peerLinks, pollMs } from "./peerLinkModel";

const HOST = "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl";
const REPO = "4821-3307-9154-6602";
const ITEM = "5505-6606-7707-8808";

const grant = (over: Partial<RepoGrant>): RepoGrant => ({
  grant_id: "g1",
  repo_id: REPO,
  peer_id: "b7nd4qzse2vkx6mhp3ytw5caj4ruo2gf",
  peer_name: "Stephan's lab",
  repo_name: "design-assets",
  level: "read",
  expires_at: 2_000_000_000,
  revision: 1,
  state: "live",
  created_at: 1,
  ended_at: null,
  end_reason: null,
  link_base: "https://lab.example.org",
  ...over,
});

const access = (grants: RepoGrant[], host: string | null = HOST): RepoAccessList => ({
  grants,
  host_peer_id: host,
  levels: ["read", "contribute"],
  default_level: "read",
  default_expires_in: {},
  max_expires_in_by_level: {},
});

describe("the link a host copies", () => {
  test("nobody with access: no link", () => {
    expect(peerLinks(access([]), REPO)).toEqual([]);
    expect(peerLinks(null, REPO)).toEqual([]);
  });

  test("one grantee: its browser base, this BattleLab's fingerprint, the ids", () => {
    const [link] = peerLinks(access([grant({})]), REPO, ITEM);
    expect(link.text).toBe(
      `https://lab.example.org/library/artifacts/repositories/from/${HOST}/${REPO}/items/${ITEM}`,
    );
    expect(link.pathOnly).toBe(false);
    expect(peerLinks(access([grant({})]), REPO)[0].text).toBe(
      `https://lab.example.org/library/artifacts/repositories/from/${HOST}/${REPO}`,
    );
  });

  test("several grantees: one link each, in order; only this repository's live grants", () => {
    const links = peerLinks(
      access([
        grant({}),
        grant({ grant_id: "g2", peer_name: "Office box", link_base: null }),
        grant({ grant_id: "g3", peer_name: "QA rig", link_base: "https://qa.example.net/battlelab/" }),
        grant({ grant_id: "g4", repo_id: "1111-2222-3333-4444" }),
        grant({ grant_id: "g5", state: "revoked" }),
      ]),
      REPO,
      ITEM,
    );
    expect(links.map((l) => [l.grantId, l.peerName, l.pathOnly])).toEqual([
      ["g1", "Stephan's lab", false],
      ["g2", "Office box", true],
      ["g3", "QA rig", false],
    ]);
    // the deployment prefix is kept, its trailing slash is not doubled
    expect(links[2].text).toBe(
      `https://qa.example.net/battlelab/library/artifacts/repositories/from/${HOST}/${REPO}/items/${ITEM}`,
    );
  });

  test("a relay or unknown address copies the path alone, with words saying where to paste it", () => {
    const [link] = peerLinks(access([grant({ link_base: null })]), REPO);
    expect(link.text).toBe(`/library/artifacts/repositories/from/${HOST}/${REPO}`);
    expect(link.pathOnly).toBe(true);
    expect(copiedLabel(link, "repository")).toMatch(/paste it after their instance.s address/);
    expect(copiedLabel(peerLinks(access([grant({})]), REPO)[0], "item")).toMatch(
      /opens this item on their instance/,
    );
  });

  test("a base the server sent is re-checked: anything but plain http(s) is path only", () => {
    expect(cleanBase("https://lab.example.org/bl/")).toBe("https://lab.example.org/bl");
    expect(cleanBase("http://10.0.0.5:7681")).toBe("http://10.0.0.5:7681");
    for (const bad of ["javascript:alert(1)", "ftp://x.example", "https://x.example/?a=1", "https://u:p@x.example", "", null, undefined, "not a url"])
      expect(cleanBase(bad as string | null | undefined)).toBeNull();
    expect(peerLinks(access([grant({ link_base: "javascript:alert(1)" })]), REPO)[0].pathOnly).toBe(true);
  });

  test("ids, never names: renaming the repository or the peer leaves the link unchanged", () => {
    const before = peerLinks(access([grant({})]), REPO, ITEM)[0].text;
    const after = peerLinks(
      access([grant({ repo_name: "renamed-assets", peer_name: "Lab (new name)" })]),
      REPO,
      ITEM,
    )[0].text;
    expect(after).toBe(before);
    expect(before).not.toContain("design-assets");
  });

  test("without this BattleLab's own fingerprint there is no link to copy", () => {
    expect(peerLinks(access([grant({})], null), REPO)).toEqual([]);
  });
});

describe("the receiver's route", () => {
  test("the item path matches the item route and survives the sign-in redirect", () => {
    const path = peerRepoItemPath(HOST, REPO, ITEM);
    expect(PEER_REPO_ITEM_ROUTE).toBe("/library/artifacts/repositories/from/:peerId/:repoId/items/:itemId");
    expect(loginRedirectUrl({ pathname: path, search: "" })).toBe(
      `/login?next=${encodeURIComponent(path)}`,
    );
  });
});

const view = (over: Partial<RemoteRepoItemView>): RemoteRepoItemView => ({
  peer_id: HOST,
  repo_id: REPO,
  item_id: ITEM,
  paired: true,
  peer_name: "Stephan's lab",
  connected: true,
  seen_at: 1,
  repo: { name: "test-reports", description: "", level: "read", expires_at: 2_000_000_000 },
  item: null,
  copy: null,
  kept: null,
  ...over,
});
const ITEM_ROW = {
  item_id: ITEM,
  title: "Load test, 2k users",
  why: "",
  kind: "file" as const,
  revision: 3,
  files: 1,
  bytes: 10,
  added_by: "host",
  updated_at: 1,
  here: null,
};
const KEPT = { rev: 2, artifact_id: "2718-2818-2845-9045", url: "/artifacts/x/", copied_at: 5 };

describe("the item page's state", () => {
  test("loading, then copying with progress, then ready", () => {
    expect(itemPageState(null, null).kind).toBe("loading");
    expect(itemPageState(view({}), null).kind).toBe("loading");
    const copying = itemPageState(
      view({
        item: ITEM_ROW,
        copy: { state: "copying", done_bytes: 3, total_bytes: 10, error: null, message: null, artifact_id: null },
      }),
      null,
    );
    expect(copying).toEqual({ kind: "copying", done: 3, total: 10 });
    expect(pollMs(copying)).toBe(1500);
    const ready = itemPageState(
      view({ item: { ...ITEM_ROW, here: { artifact_id: "3141-5926-5358-9793", url: "/a/" } } }),
      null,
    );
    expect(ready).toEqual({ kind: "ready", artifactId: "3141-5926-5358-9793", rev: 3 });
    expect(pollMs(ready)).toBeNull();
  });

  test("an open that answered done is ready even when the read names neither item nor copy", () => {
    const keptOnly = view({ kept: KEPT });
    expect(itemPageState(keptOnly, null).kind).toBe("loading"); // a kept older revision proves nothing
    const ready = itemPageState(keptOnly, null, { artifactId: "3141-5926-5358-9793" });
    expect(ready).toEqual({ kind: "ready", artifactId: "3141-5926-5358-9793", rev: null });
    expect(pollMs(ready)).toBeNull();
    expect(itemPageState(keptOnly, { code: "gone", message: "" }, { artifactId: "x" }).kind).toBe("kept");
  });

  test("not paired, whatever else", () => {
    expect(itemPageState(view({ paired: false }), null).kind).toBe("unpaired");
    expect(itemPageState(view({}), { code: "unpaired", message: "" }).kind).toBe("unpaired");
  });

  test("no access (revoked or expired: one wording), and a kept copy after it", () => {
    expect(itemPageState(view({ repo: null }), { code: "no_access", message: "" }).kind).toBe(
      "no_access",
    );
    expect(itemPageState(view({ repo: null, kept: KEPT }), { code: "no_access", message: "" })).toEqual({
      kind: "kept",
      artifactId: KEPT.artifact_id,
      rev: 2,
      copiedAt: 5,
    });
  });

  test("deleted on the host, offline (read again every 5 s), and other failures in words", () => {
    expect(itemPageState(view({}), { code: "gone", message: "" }).kind).toBe("gone");
    const offline = itemPageState(view({ connected: false }), { code: "peer_offline", message: "" });
    expect(offline.kind).toBe("offline");
    expect(pollMs(offline)).toBe(5000);
    expect(itemPageState(view({}), { code: "store_full", message: "The store is full." })).toEqual({
      kind: "failed",
      code: "store_full",
      message: "The store is full.",
    });
    // a copy that failed in the background reads its own code
    expect(
      itemPageState(
        view({
          item: ITEM_ROW,
          copy: { state: "failed", done_bytes: 0, total_bytes: 0, error: "gone", message: "x", artifact_id: null },
        }),
        null,
      ).kind,
    ).toBe("gone");
  });
});
