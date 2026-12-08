/** Secrets shared with a paired instance (#2500 P2): the API shapes of
 *  `/api/federation/variable-grants` (the owner) and `/api/federation/shared-variables` (the
 *  receiver), and the words the pages show for each state. Pure: no fetch, no clock of its own.
 *
 *  A value is never part of any shape here: the server returns ids, revisions, states and times. */
import type { FederationPeer } from "./federation";

export type GrantStatus = "pending" | "delivered" | "revoking" | "deleted" | "lapsed";

/** One variable grant as the owner's API returns it (`secret_delivery.public`). */
export interface VariableGrant {
  grant_id: string;
  variable_id: string;
  peer_id: string;
  kind: "variable";
  level: "use";
  expires_at: number;
  lease_seconds: number;
  revision: number;
  acked_revision: number;
  acked_at: number | null;
  latest_deletion_at: number | null;
  /** The receiver's last refusal code (`clock_skew`, `too_late`, `revoked`, `stale`, …). */
  refusal: string | null;
  state: "live" | "ended";
  status: GrantStatus;
  created_at: number;
  ended_at: number | null;
  end_reason: string | null;
}

export interface VariableGrantList {
  grants: VariableGrant[];
  risk: string;
  level: "use";
  value_max_bytes: number;
  default_expires_in: number;
  max_expires_in: number;
  default_lease_seconds: number;
  max_lease_seconds: number;
  deletion_slack_s: number;
}

export interface VariableGrantEvent {
  at: number;
  event: string;
  revision: number | null;
  renewal_seq: number | null;
}

export interface SharedBinding {
  project_id: string;
  name: string;
  agent_access: boolean;
}

/** One copy a peer delivered here (`secret_delivery._mirror_view`). */
export interface SharedCopy {
  mirror_id: string;
  peer_id: string;
  grant_id: string;
  variable_uid: string;
  revision: number;
  lease_until: number;
  state: "live" | "lapsed" | "needs_repair";
  /** #2500 P3: a scalar secret or a secret FILE (its display name and size; never content). */
  kind?: "secret" | "secret_file";
  file?: { name: string; size: number } | null;
  bindings: SharedBinding[];
}

export interface SharedCopies {
  variables: SharedCopy[];
  /** Per peer, the last refusal this operator can act on (in the server's memory). */
  refusals?: Record<string, { code: string; at: number }>;
}

export const LEASE_CHOICES = [
  { value: "3600", label: "1 hour" },
  { value: "86400", label: "24 hours" },
  { value: "604800", label: "7 days" },
] as const;
export const END_CHOICES = [
  { value: "86400", label: "1 day" },
  { value: "604800", label: "7 days" },
  { value: "2592000", label: "30 days" },
] as const;
export const DEFAULT_LEASE = "86400";
export const DEFAULT_END = "604800";

export const SHARE_ACK = "I understand that the value leaves this BattleLab and cannot be taken back.";
export const USE_LINE =
  "Their operator binds it to their projects. Their agents and MCP servers use it there. Nobody sees it in BattleLab, and it cannot be shared onward.";
export const LEASE_LINE =
  "The lease. While both are connected it renews by itself. If they go offline or you unpair, their copy is deleted when the lease ends.";
export const COOPERATIVE_LINE =
  "These are BattleLab's promises, not a lock. That host's administrator can copy a value BattleLab delivered. If that matters, rotate the secret after revoking.";

/** `14 Dec, 14:02` in local time, from epoch SECONDS. */
export function when(at: number): string {
  const d = new Date(at * 1000);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}, ${hm}`;
}

export function peerName(peers: readonly FederationPeer[], peerId: string): string {
  return peers.find((p) => p.peer_id === peerId)?.name || `instance ${peerId.slice(0, 8)}`;
}

/** Whether the share dialog may confirm: an instance chosen and the operator's explicit word. */
export function canShare(peerId: string, acknowledged: boolean): boolean {
  return peerId !== "" && acknowledged;
}

export type Tone = "ok" | "att" | "done";

export interface GrantRow {
  tone: Tone;
  /** Upper-case chips beside the instance's name. */
  chips: { text: string; kind: "live" | "warn" | "draft" | "off" }[];
  line: string;
  /** Whether the row offers Revoke (a live grant). */
  revocable: boolean;
}

/** What the owner's sharing panel says about ONE grant. `peer` is the instance as Settings →
 *  Peers knows it (`null`: no longer paired). */
export function grantRow(g: VariableGrant, peer: FederationPeer | null): GrantRow {
  const name = peer?.name || `instance ${g.peer_id.slice(0, 8)}`;
  const offline = peer !== null && peer.connected === false;
  const latest = g.latest_deletion_at !== null ? when(g.latest_deletion_at) : null;
  const by = latest ? ` Without that, their copy is deleted by ${latest} at the latest.` : "";
  if (g.state === "live") {
    if (g.refusal === "clock_skew" || g.refusal === "too_late") {
      const why =
        g.refusal === "clock_skew"
          ? `${name} refused the last delivery: its clock and this one differ by more than 2 minutes. Set both clocks from NTP.`
          : `${name} refused the last delivery: it arrived too late to apply. It is sent again.`;
      return {
        tone: "att",
        chips: [{ text: g.refusal === "clock_skew" ? "CLOCK SKEW" : "PENDING", kind: "warn" }],
        line: `${why}${latest ? ` Until then nothing is delivered, and their copy is deleted by ${latest} at the latest.` : ""}`,
        revocable: true,
      };
    }
    if (g.status === "delivered") {
      return {
        tone: "ok",
        chips: [{ text: "DELIVERED", kind: "live" }, ...(offline ? [{ text: "OFFLINE", kind: "off" as const }] : [])],
        line: `Revision ${g.acked_revision} confirmed ${g.acked_at ? when(g.acked_at) : ""}. Renews while connected. The share ends ${when(g.expires_at)}.`,
        revocable: true,
      };
    }
    return {
      tone: "att",
      chips: [{ text: "PENDING", kind: "warn" }, ...(offline ? [{ text: "OFFLINE", kind: "off" as const }] : [])],
      line: offline
        ? `Revision ${g.revision} is not confirmed: ${name} is offline. It is sent when ${name} reconnects.${by}`
        : `Revision ${g.revision} is being delivered to ${name}.`,
      revocable: true,
    };
  }
  if (g.status === "revoking") {
    return {
      tone: "att",
      chips: [{ text: "REVOKING", kind: "warn" }],
      line: `${endedWords(g)} Deleted when ${name} confirms, or at the latest ${latest ?? "when its lease ends"}: the lease end plus 2.5 minutes.`,
      revocable: false,
    };
  }
  if (g.status === "lapsed") {
    return {
      tone: "done",
      chips: [{ text: "LAPSED", kind: "draft" }],
      line: `Ended without a confirmation. The copy's lease ended ${latest ?? ""}, so it is gone.`,
      revocable: false,
    };
  }
  return {
    tone: "done",
    chips: [{ text: "DELETED", kind: "draft" }],
    line: `${endedWords(g)} ${g.acked_at === null ? "Nothing had reached them." : "The deletion was confirmed."}`,
    revocable: false,
  };
}

function endedWords(g: VariableGrant): string {
  const at = g.ended_at ? ` ${when(g.ended_at)}` : "";
  if (g.end_reason === "expired") return `The share ended${at}.`;
  if (g.end_reason === "variable_gone") return `Ended${at}: the secret was deleted or is no longer a set secret.`;
  if (g.end_reason === "sign_in") return `Ended${at}: the file became an MCP server's sign-in, and a sign-in is never shared.`;
  return `Revoked${at}.`;
}

/** What the owner's activity log says for one event. */
export function eventWords(e: VariableGrantEvent): string {
  const rev = e.revision !== null ? `revision ${e.revision} ` : "";
  switch (e.event) {
    case "granted":
      return "shared · use";
    case "delivered":
      return `${rev}delivered`;
    case "rotated":
      return `rotated to ${rev}`.trim();
    case "acked":
      return `${rev}confirmed`;
    case "renewed":
      return "lease renewed";
    case "revoked":
      return "revoked";
    case "expired":
      return "the share ended";
    case "variable_gone":
      return "ended: the secret is gone";
    case "sign_in":
      return "ended: the file became a sign-in";
    case "revoke_acked":
      return "deletion confirmed";
    default:
      return e.event.startsWith("refused:")
        ? `refused: ${e.event.slice(8).replace(/_/g, " ")}`
        : e.event.replace(/_/g, " ");
  }
}

export interface CopyRow {
  tone: Tone;
  chips: { text: string; kind: "live" | "warn" | "draft" | "off" }[];
  line: string;
}

/** What the receiver's "Shared with you" says about ONE copy. */
export function copyRow(
  c: SharedCopy,
  peer: FederationPeer | null,
  refusal: { code: string; at: number } | undefined,
): CopyRow {
  const name = peer?.name || `instance ${c.peer_id.slice(0, 8)}`;
  const offline = peer !== null && peer.connected === false;
  const off = offline ? [{ text: "OFFLINE", kind: "off" as const }] : [];
  if (c.state === "lapsed") {
    const n = c.bindings.length;
    return {
      tone: "att",
      chips: [{ text: "LAPSED", kind: "warn" }, ...off],
      line: `Its lease ended ${when(c.lease_until)} and ${name} did not renew it, so the copy is gone.${n ? ` Its ${n === 1 ? "binding stays" : `${n} bindings stay`} but serve${n === 1 ? "s" : ""} nothing until ${name} sends it again.` : ""}`,
    };
  }
  if (c.state === "needs_repair") {
    return {
      tone: "att",
      chips: [{ text: "WAITING", kind: "warn" }, ...off],
      line: `The stored copy could not be read, so nothing uses it. It is repaired when ${name} sends it again.`,
    };
  }
  if (refusal?.code === "clock_skew") {
    return {
      tone: "att",
      chips: [{ text: "CLOCK SKEW", kind: "warn" }, ...off],
      line: `${name}'s deliveries are refused: its clock and this one differ by more than 2 minutes. Set both clocks from NTP. The current copy still works until ${when(c.lease_until)}, then lapses.`,
    };
  }
  return {
    tone: "ok",
    chips: [{ text: "LIVE", kind: "live" }, ...off],
    line: `Revision ${c.revision}. The copy lasts until ${when(c.lease_until)}${offline ? `; ${name} is offline, so it is not renewed` : `, and renews while ${name} is connected`}.`,
  };
}

/** An instance whose deliveries this side refused and of which it holds no copy yet (a refused
 *  FIRST delivery): what to do about it. Never a copy. */
export function refusalRow(
  peer: FederationPeer | null,
  peerId: string,
  refusal: { code: string; at: number },
): CopyRow {
  const name = peer?.name || `instance ${peerId.slice(0, 8)}`;
  if (refusal.code === "clock_skew") {
    return {
      tone: "att",
      chips: [{ text: "CLOCK SKEW", kind: "warn" }],
      line: `${name} tried to share a secret with you, but its clock and this one differ by more than 2 minutes, so it was refused. Set both clocks from NTP; ${name} sends it again by itself.`,
    };
  }
  return {
    tone: "att",
    chips: [{ text: "REFUSED", kind: "warn" }],
    line: `A secret from ${name} arrived too late to apply (${when(refusal.at)}). ${name} sends it again by itself.`,
  };
}

/** The hint under one binding: what the switch allows. */
export function bindingHint(project: string, agentAccess: boolean, kind: SharedCopy["kind"] = "secret"): string {
  if (kind === "secret_file") {
    // A file is never a template value or an MCP credential setting (#2500 P3).
    return agentAccess
      ? `Agents in ${project} can ask for the file through the secrets tool (every use is logged).`
      : `Nothing in ${project} uses the file until agents may ask for it.`;
  }
  return agentAccess
    ? `Agents in ${project} can ask for it through the secrets tool (every use is logged), and template sends there can type it.`
    : `${project}'s MCP servers can use it as a credential. Agents and template sends cannot.`;
}
