/** Secrets shared with a paired instance (#2500 P2): the API shapes of
 *  `/api/federation/variable-grants` (the owner) and `/api/federation/shared-variables` (the
 *  receiver), and the words the pages show for each state. Pure: no fetch, no clock of its own.
 *
 *  A value is never part of any shape here: the server returns ids, revisions, states and times. */
import type { FederationPeer } from "./federation";
import { formatDate, siteLocale } from "./i18n/format";
import { t } from "./i18n/runtime";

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

// Labels are getters: read when shown, so they follow the language (#2614).
export const LEASE_CHOICES = [
  { value: "3600", get label() { return t("variables.shares.lease.hour"); } },
  { value: "86400", get label() { return t("variables.shares.lease.day"); } },
  { value: "604800", get label() { return t("variables.shares.lease.week"); } },
] as const;
export const END_CHOICES = [
  { value: "86400", get label() { return t("variables.shares.end.day"); } },
  { value: "604800", get label() { return t("variables.shares.end.week"); } },
  { value: "2592000", get label() { return t("variables.shares.end.month"); } },
] as const;
export const DEFAULT_LEASE = "86400";
export const DEFAULT_END = "604800";

// The share dialog's consent, use, lease and cooperative-trust lines are its own messages
// (`variables.shares.dialog.*`, with the product name), rendered by `ShareSecretDialog`.

/** `14 Dec, 14:02` in local time, from epoch SECONDS. */
export function when(at: number): string {
  const d = new Date(at * 1000);
  const hm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `${formatDate(d, { day: "numeric", month: "short" }, siteLocale("GB"))}, ${hm}`;
}

export function peerName(peers: readonly FederationPeer[], peerId: string): string {
  return peers.find((p) => p.peer_id === peerId)?.name || t("variables.shares.instance", { id: peerId.slice(0, 8) });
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
  const name = peer?.name || t("variables.shares.instance", { id: g.peer_id.slice(0, 8) });
  const offline = peer !== null && peer.connected === false;
  const latest = g.latest_deletion_at !== null ? when(g.latest_deletion_at) : null;
  const by = latest ? ` ${t("variables.shares.grant.deletedBy", { latest })}` : "";
  const offlineChip = () => ({ text: t("variables.shares.chip.offline"), kind: "off" as const });
  if (g.state === "live") {
    if (g.refusal === "clock_skew" || g.refusal === "too_late") {
      const why =
        g.refusal === "clock_skew"
          ? t("variables.shares.grant.refusedClock", { name })
          : t("variables.shares.grant.refusedLate", { name });
      return {
        tone: "att",
        chips: [
          {
            text: g.refusal === "clock_skew" ? t("variables.shares.chip.clockSkew") : t("variables.shares.chip.pending"),
            kind: "warn",
          },
        ],
        line: `${why}${latest ? ` ${t("variables.shares.grant.untilThen", { latest })}` : ""}`,
        revocable: true,
      };
    }
    if (g.status === "delivered") {
      return {
        tone: "ok",
        chips: [{ text: t("variables.shares.chip.delivered"), kind: "live" }, ...(offline ? [offlineChip()] : [])],
        line: t("variables.shares.grant.delivered", {
          rev: String(g.acked_revision),
          at: g.acked_at ? when(g.acked_at) : "",
          ends: when(g.expires_at),
        }),
        revocable: true,
      };
    }
    return {
      tone: "att",
      chips: [{ text: t("variables.shares.chip.pending"), kind: "warn" }, ...(offline ? [offlineChip()] : [])],
      line: offline
        ? `${t("variables.shares.grant.offline", { rev: String(g.revision), name })}${by}`
        : t("variables.shares.grant.delivering", { rev: String(g.revision), name }),
      revocable: true,
    };
  }
  if (g.status === "revoking") {
    return {
      tone: "att",
      chips: [{ text: t("variables.shares.chip.revoking"), kind: "warn" }],
      line: `${endedWords(g)} ${
        latest
          ? t("variables.shares.grant.revokingBy", { name, latest })
          : t("variables.shares.grant.revokingLease", { name })
      }`,
      revocable: false,
    };
  }
  if (g.status === "lapsed") {
    return {
      tone: "done",
      chips: [{ text: t("variables.shares.chip.lapsed"), kind: "draft" }],
      line: t("variables.shares.grant.lapsed", { latest: latest ?? "" }),
      revocable: false,
    };
  }
  return {
    tone: "done",
    chips: [{ text: t("variables.shares.chip.deleted"), kind: "draft" }],
    line: `${endedWords(g)} ${
      g.acked_at === null ? t("variables.shares.grant.nothingReached") : t("variables.shares.grant.deletionConfirmed")
    }`,
    revocable: false,
  };
}

function endedWords(g: VariableGrant): string {
  const at = g.ended_at ? when(g.ended_at) : null;
  if (g.end_reason === "expired") return at ? t("variables.shares.ended.expiredAt", { at }) : t("variables.shares.ended.expired");
  if (g.end_reason === "variable_gone") return at ? t("variables.shares.ended.goneAt", { at }) : t("variables.shares.ended.gone");
  if (g.end_reason === "sign_in") return at ? t("variables.shares.ended.signInAt", { at }) : t("variables.shares.ended.signIn");
  return at ? t("variables.shares.ended.revokedAt", { at }) : t("variables.shares.ended.revoked");
}

/** What the owner's activity log says for one event. */
export function eventWords(e: VariableGrantEvent): string {
  const rev = e.revision !== null ? String(e.revision) : null;
  switch (e.event) {
    case "granted":
      return t("variables.shares.event.granted");
    case "delivered":
      return rev ? t("variables.shares.event.deliveredRev", { rev }) : t("variables.shares.event.delivered");
    case "rotated":
      return rev ? t("variables.shares.event.rotatedRev", { rev }) : t("variables.shares.event.rotated");
    case "acked":
      return rev ? t("variables.shares.event.ackedRev", { rev }) : t("variables.shares.event.acked");
    case "renewed":
      return t("variables.shares.event.renewed");
    case "revoked":
      return t("variables.shares.event.revoked");
    case "expired":
      return t("variables.shares.event.expired");
    case "variable_gone":
      return t("variables.shares.event.gone");
    case "sign_in":
      return t("variables.shares.event.signIn");
    case "revoke_acked":
      return t("variables.shares.event.revokeAcked");
    default:
      // An event this build has no words for is shown as its code, made readable.
      return e.event.startsWith("refused:")
        ? t("variables.shares.event.refused", { code: e.event.slice(8).replace(/_/g, " ") })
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
  const name = peer?.name || t("variables.shares.instance", { id: c.peer_id.slice(0, 8) });
  const offline = peer !== null && peer.connected === false;
  const off = offline ? [{ text: t("variables.shares.chip.offline"), kind: "off" as const }] : [];
  const until = when(c.lease_until);
  if (c.state === "lapsed") {
    const n = c.bindings.length;
    return {
      tone: "att",
      chips: [{ text: t("variables.shares.chip.lapsed"), kind: "warn" }, ...off],
      line: `${t("variables.shares.copy.lapsed", { until, name })}${
        n ? ` ${t("variables.shares.copy.lapsedBindings", { count: n, n: String(n), name })}` : ""
      }`,
    };
  }
  if (c.state === "needs_repair") {
    return {
      tone: "att",
      chips: [{ text: t("variables.shares.chip.waiting"), kind: "warn" }, ...off],
      line: t("variables.shares.copy.needsRepair", { name }),
    };
  }
  if (refusal?.code === "clock_skew") {
    return {
      tone: "att",
      chips: [{ text: t("variables.shares.chip.clockSkew"), kind: "warn" }, ...off],
      line: t("variables.shares.copy.clockSkew", { name, until }),
    };
  }
  return {
    tone: "ok",
    chips: [{ text: t("variables.shares.chip.live"), kind: "live" }, ...off],
    line: offline
      ? t("variables.shares.copy.liveOffline", { rev: String(c.revision), until, name })
      : t("variables.shares.copy.live", { rev: String(c.revision), until, name }),
  };
}

/** An instance whose deliveries this side refused and of which it holds no copy yet (a refused
 *  FIRST delivery): what to do about it. Never a copy. */
export function refusalRow(
  peer: FederationPeer | null,
  peerId: string,
  refusal: { code: string; at: number },
): CopyRow {
  const name = peer?.name || t("variables.shares.instance", { id: peerId.slice(0, 8) });
  if (refusal.code === "clock_skew") {
    return {
      tone: "att",
      chips: [{ text: t("variables.shares.chip.clockSkew"), kind: "warn" }],
      line: t("variables.shares.refusal.clockSkew", { name }),
    };
  }
  return {
    tone: "att",
    chips: [{ text: t("variables.shares.chip.refused"), kind: "warn" }],
    line: t("variables.shares.refusal.late", { name, at: when(refusal.at) }),
  };
}

/** The hint under one binding: what the switch allows. */
export function bindingHint(project: string, agentAccess: boolean, kind: SharedCopy["kind"] = "secret"): string {
  if (kind === "secret_file") {
    // A file is never a template value or an MCP credential setting (#2500 P3).
    return agentAccess
      ? t("variables.shares.hint.fileAgents", { project })
      : t("variables.shares.hint.fileOff", { project });
  }
  return agentAccess
    ? t("variables.shares.hint.agents", { project })
    : t("variables.shares.hint.mcpOnly", { project });
}
