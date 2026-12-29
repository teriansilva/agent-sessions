import { describe, expect, test } from "vitest";
import {
  alongText,
  canEdit,
  detachedLine,
  editOff,
  isMirrorShape,
  itemPath,
  kindLabel,
  localBase,
  mirrorIndex,
  needsSettle,
  sharedState,
  sharedViewPath,
  type SharedItem,
} from "./librarySharing";

// The pure rules of the Library sharing screens (#2128 P2).

const item = (over: Partial<SharedItem> = {}): SharedItem => ({
  peer_id: "m5tr2kxwq7ahd3ny6bpev4czj2osu7fl",
  peer_name: "lab-west",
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
  rejected: false,
  update: null,
  owner_online: true,
  ...over,
});
const UPDATE = { content: "c".repeat(64), digest: "d".repeat(64), size: 10, staged_at: 1 };

describe("the reserved mirror id (library_ids.py)", () => {
  test("only peer-<8 base32>- is the shape", () => {
    expect(isMirrorShape("peer-m5tr2kxw-citations")).toBe(true);
    expect(isMirrorShape("peer-M5TR2KXW-citations")).toBe(false);
    expect(isMirrorShape("peer-review")).toBe(false);
    expect(isMirrorShape("citations")).toBe(false);
  });
  test("a variable's name takes the underscore shape (#2128 P4b)", () => {
    expect(isMirrorShape("peer_m5tr2kxw_api_token")).toBe(true);
    expect(isMirrorShape("peer_review_token")).toBe(false);
    expect(isMirrorShape("peer-m5tr2kxw_api_token")).toBe(false);
    expect(localBase("peer_m5tr2kxw_api_token")).toBe("api_token");
  });
  test("a local copy starts from the owner's id, never the shape", () => {
    expect(localBase("peer-m5tr2kxw-citations")).toBe("citations");
    expect(localBase("peer-m5tr2kxw-")).toBe("shared");
    expect(localBase("citations")).toBe("citations");
  });
  test("the index finds a synced copy by kind and local id", () => {
    const idx = mirrorIndex([
      { peer_id: "p", peer_name: "lab", kind: "skill", local_id: "peer-aaaaaaaa-x", owner_item_id: "x" },
    ]);
    expect(idx.get("skill:peer-aaaaaaaa-x")?.peer_name).toBe("lab");
    expect(idx.get("playbook:peer-aaaaaaaa-x")).toBeUndefined();
    expect(mirrorIndex(undefined).size).toBe(0);
  });
});

describe("what a shared item says", () => {
  test("a waiting update wins over every other state, and the first copy says so", () => {
    expect(sharedState(item({ update: UPDATE, owner_online: false, in_sync: false })).kind).toBe("waiting");
    expect(sharedState(item({ update: UPDATE, local_id: null, in_sync: false }))).toEqual({
      kind: "first",
      led: "att",
      word: "Waiting for your review",
    });
  });
  test("green only for in sync; grey for an owner offline or a turned-down update", () => {
    expect(sharedState(item())).toEqual({ kind: "in_sync", led: "up", word: "In sync" });
    expect(sharedState(item({ owner_online: false })).led).toBe("idle");
    expect(sharedState(item({ in_sync: false, rejected: true })).kind).toBe("turned_down");
    expect(sharedState(item({ in_sync: false })).kind).toBe("checking");
  });
  test("a detached copy has no light, and says who ended it", () => {
    const st = sharedState(item({ state: "detached", end_reason: "ended" }));
    expect(st).toEqual({ kind: "detached", led: null, word: "No longer shared" });
    expect(detachedLine(item({ state: "detached", end_reason: "ended" }))).toMatch(/^lab-west stopped sharing it/);
    expect(detachedLine(item({ state: "detached", end_reason: "peer_revoked" }))).toMatch(/pairing with lab-west ended/);
    expect(detachedLine(item({ state: "detached", end_reason: "stopped" }))).toMatch(/^You stopped syncing it/);
  });
  test("what goes along, and the view's address", () => {
    expect(alongText(0)).toBe("");
    expect(alongText(undefined)).toBe("");
    expect(alongText(1)).toBe("+ 1 skill");
    expect(alongText(2)).toBe("+ 2 skills");
    expect(sharedViewPath("skill")).toBe("/library/skills?view=shared");
    expect(sharedViewPath("playbook")).toBe("/library/playbooks?view=shared");
    expect(sharedViewPath("specialist")).toBe("/library/specialists?view=shared");
  });
  test("a specialist (#2128 P4): its page, Use only, and the update that waits for a choice", () => {
    expect(itemPath("specialist", "peer-m5tr2kxw-captain")).toBe("/library/specialists/peer-m5tr2kxw-captain");
    expect(kindLabel("specialist")).toBe("Specialist");
    expect([canEdit("skill"), canEdit("playbook"), canEdit("specialist")]).toEqual([true, true, false]);
    const view = {
      title: "Captain",
      summary: "",
      capacity: 1,
      skills: [],
      suggests: { engine: null, model: null, effort: null },
      kept: null,
      settled: null,
      settle_reason: "Choose.",
      grade: null,
    };
    const it = { kind: "specialist", owner_id: "c", local_id: "peer-m5tr2kxw-c", title: "C", change: "new", files: [] };
    expect(needsSettle({ items: [{ ...it, specialist: view }] })?.owner_id).toBe("c");
    const settled = { engine: "claude", model: "default", effort: null };
    expect(needsSettle({ items: [{ ...it, specialist: { ...view, settled } }] })).toBeNull();
    expect(needsSettle(null)).toBeNull();
  });
  test("a template and a variable (#2128 P4b): their pages, views and Use only", () => {
    expect(itemPath("template", "peer-m5tr2kxw-deploy-note")).toBe("/templates/peer-m5tr2kxw-deploy-note");
    expect(itemPath("variable", "peer_m5tr2kxw_api_token")).toBe("/library/variables?q=peer_m5tr2kxw_api_token");
    expect(sharedViewPath("template")).toBe("/templates?view=shared");
    expect(sharedViewPath("variable")).toBe("/library/variables?view=shared");
    expect([kindLabel("template"), kindLabel("variable")]).toEqual(["Template", "Variable"]);
    expect([canEdit("template"), canEdit("variable")]).toEqual([false, false]);
    expect(editOff("variable")).toBe("A variable is shared to use only.");
  });
});
