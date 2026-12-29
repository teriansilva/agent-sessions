import { expect, test } from "vitest";
import type { FederationPeer } from "./federation";
import { bindingHint, canShare, copyRow, eventWords, grantRow, type SharedCopy, type VariableGrant } from "./secretShares";

const peer = (connected: boolean): FederationPeer => ({
  peer_id: "a".repeat(32), name: "Office box", state: "trusted", connected, refused: false, reachable_by: [], created_at: 1, last_seen_at: 1, revision: 1,
});
const g = (patch: Partial<VariableGrant> = {}): VariableGrant => ({
  grant_id: "G".repeat(22), variable_id: "v", peer_id: "a".repeat(32), kind: "variable", level: "use", expires_at: 2e9, lease_seconds: 86400,
  revision: 3, acked_revision: 2, acked_at: 1.9e9, latest_deletion_at: 1.9e9 + 86550, refusal: null, state: "live", status: "pending",
  created_at: 1, ended_at: null, end_reason: null, ...patch,
});
const c = (patch: Partial<SharedCopy> = {}): SharedCopy => ({
  mirror_id: "m", peer_id: "a".repeat(32), grant_id: "G", variable_uid: "0".repeat(32), revision: 3, lease_until: 1.9e9, state: "live", bindings: [], ...patch,
});

test("an offline pending copy names when it is deleted at the latest", () => {
  const row = grantRow(g(), peer(false));
  expect(row.chips.map(x => x.text)).toEqual(["PENDING", "OFFLINE"]);
  expect(row.line).toMatch(/Office box is offline.*deleted by .* at the latest/);
  expect(row.revocable).toBe(true);
});

test("an ended grant is never revocable and says why it ended", () => {
  expect(grantRow(g({ state: "ended", status: "deleted", end_reason: "variable_gone", ended_at: 1.9e9 }), peer(true))).toMatchObject({ revocable: false, tone: "done" });
  expect(grantRow(g({ state: "ended", status: "deleted", end_reason: "variable_gone", ended_at: 1.9e9 }), peer(true)).line).toMatch(/secret was deleted/);
  expect(grantRow(g({ state: "ended", status: "deleted", end_reason: "sign_in", ended_at: 1.9e9 }), peer(true)).line).toMatch(/sign-in is never shared/);
  expect(grantRow(g({ state: "ended", status: "lapsed" }), null).chips[0].text).toBe("LAPSED");
});

test("the receiver's states", () => {
  expect(copyRow(c({ state: "lapsed", bindings: [{ project_id: "p", name: "n", agent_access: false }] }), peer(false), undefined).line).toMatch(/binding stays but serves nothing/);
  expect(copyRow(c({ state: "needs_repair" }), peer(true), undefined).chips[0].text).toBe("WAITING");
  expect(copyRow(c(), peer(true), { code: "clock_skew", at: 1 }).chips[0].text).toBe("CLOCK SKEW");
  expect(copyRow(c(), peer(true), undefined).chips[0].text).toBe("LIVE");
});

test("consent and words", () => {
  expect(canShare("", true)).toBe(false);
  expect(canShare("p", false)).toBe(false);
  expect(canShare("p", true)).toBe(true);
  expect(bindingHint("Atlas", false)).toMatch(/Agents and template sends cannot/);
  expect(eventWords({ at: 1, event: "refused:clock_skew", revision: null, renewal_seq: null })).toBe("refused: clock skew");
  expect(eventWords({ at: 1, event: "acked", revision: 3, renewal_seq: null })).toBe("revision 3 confirmed");
});
