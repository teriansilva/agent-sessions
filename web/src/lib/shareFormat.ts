/** Public share links (#1404 P4): the words both sides use for a link — the operator's dialog and
 *  Settings → Sharing, and the visitor's viewer. Pure: no React, no fetch, no import from the
 *  operator app, so the viewer bundle can use it without pulling the operator's code in. Times are
 *  epoch SECONDS, as the server sends them.
 *
 *  Its words are the public `publicPage` catalog's (#2614 L1), read at USE time through the shared
 *  `t` (never the operator's runtime), so the viewers and the operator's dialogs both get the
 *  active language, and so are its dates and the coarse time-left / "ago" units (#2614 L2). */
import { formatDate, siteLocale } from "./i18n/format";
import { t } from "./i18n/translate";

export type ShareMode = "view" | "send";
/** `room` (#2527 P5): a link to a room, not a session; its `session_key` is empty. */
export type ShareKind = "api" | "terminal" | "room";

/** An operator-facing link row (`Share.public()`): never the token. */
export interface PublicShare {
  share_id: string;
  session_key: string;
  kind: ShareKind;
  mode: ShareMode;
  title: string;
  has_password: boolean;
  expires_at: number | null;
  created_at: number;
  revoked_at: number | null;
  revoked_reason: string | null;
  open_count: number;
  last_opened_at: number | null;
  /** The owner's agent-only instructions (#2518). Only the operator's own list carries them. */
  guardrails?: string;
  /** The link takes calls (#2518 P3): a send link only, off unless the owner turned it on. */
  allow_calls?: boolean;
  /** A room link (#2527 P5): the room it opens. */
  room_id?: string;
}

/** What a link is to, in the operator's lists: a room link names its room, a session link its
 *  title (or, without one, its session key). */
export function shareSubject(share: Pick<PublicShare, "kind" | "title" | "session_key">): string {
  if (share.kind === "room")
    return t("publicPage.format.roomSubject", { title: share.title || t("publicPage.format.untitled") });
  return share.title || share.session_key;
}

export interface ShareList {
  /** False in `AUTH_MODE=none`: nothing new can be made, existing links can still be revoked. */
  available: boolean;
  reason: string | null;
  shares: PublicShare[];
}

export interface CreatedShare {
  share: PublicShare;
  /** The link. The server returns it ONCE, in this response, and keeps only its digest. */
  url: string;
  /** A `send` link restates the risk the operator accepted. */
  risk?: string;
}

export type ExpiryPreset = "never" | "1h" | "1d" | "7d" | "date";

/** A choice whose label is read in the active language each time it is shown. */
function choice<I extends string>(id: I, label: () => string): { readonly id: I; readonly label: string } {
  return {
    id,
    get label() {
      return label();
    },
  };
}

export const EXPIRY_PRESETS: { id: ExpiryPreset; label: string }[] = [
  choice("never", () => t("publicPage.expiry.never")),
  choice("1h", () => t("publicPage.expiry.hour")),
  choice("1d", () => t("publicPage.expiry.day")),
  choice("7d", () => t("publicPage.expiry.week")),
  choice("date", () => t("publicPage.expiry.pickDate")),
];

const PRESET_S: Record<Exclude<ExpiryPreset, "never" | "date">, number> = {
  "1h": 3600,
  "1d": 86400,
  "7d": 7 * 86400,
};

/** The `expires_at` (epoch seconds) a preset asks for; null = never, NaN = a picked date that
 *  isn't a valid time. `picked` is an `<input type="datetime-local">` value, read as local time. */
export function expiryFor(preset: ExpiryPreset, nowS: number, picked = ""): number | null {
  if (preset === "never") return null;
  if (preset === "date") {
    const ms = picked ? new Date(picked).getTime() : NaN;
    return Number.isFinite(ms) ? Math.floor(ms / 1000) : NaN;
  }
  return Math.floor(nowS) + PRESET_S[preset];
}

const DAY_MONTH = { day: "numeric", month: "short" } as const;
const FULL_TIME = { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" } as const;

/** "13 Oct 2026, 14:20" in the browser's time zone. */
export function formatWhen(epochS: number): string {
  return formatDate(epochS * 1000, FULL_TIME, siteLocale("GB"));
}

/** How long is left, coarsely: "40 MIN", "23 H", "6 D". Never "0": under a minute is "1 MIN". */
export function timeLeft(expiresAtS: number, nowS: number): string {
  const left = Math.max(0, expiresAtS - nowS);
  if (left < 3600) return t("publicPage.format.left.min", { n: Math.max(1, Math.floor(left / 60)) });
  if (left < 86400) return t("publicPage.format.left.h", { n: Math.floor(left / 3600) });
  return t("publicPage.format.left.d", { n: Math.floor(left / 86400) });
}

/** The expiry chip: "EXPIRES IN 6 D" / "NEVER EXPIRES". */
export function expiryChip(expiresAtS: number | null, nowS: number): string {
  return expiresAtS == null
    ? t("publicPage.format.neverExpires")
    : t("publicPage.format.expiresIn", { left: timeLeft(expiresAtS, nowS) });
}

/** "just now", "5 min ago", "2 h ago", "yesterday", "3 d ago". */
export function ago(epochS: number, nowS: number): string {
  const d = Math.max(0, nowS - epochS);
  if (d < 60) return t("publicPage.format.ago.now");
  if (d < 3600) return t("publicPage.format.ago.min", { n: Math.floor(d / 60) });
  if (d < 86400) return t("publicPage.format.ago.h", { n: Math.floor(d / 3600) });
  if (d < 2 * 86400) return t("publicPage.format.ago.yesterday");
  return t("publicPage.format.ago.d", { n: Math.floor(d / 86400) });
}

/** "Created 6 Oct". */
export function createdLabel(createdAtS: number): string {
  return t("publicPage.format.created", { date: formatDate(createdAtS * 1000, DAY_MONTH, siteLocale("GB")) });
}

/** "not opened yet" / "opened 4× · last 2 h ago". */
export function openedLabel(share: Pick<PublicShare, "open_count" | "last_opened_at">, nowS: number): string {
  if (!share.open_count) return t("publicPage.format.notOpened");
  return share.last_opened_at != null
    ? t("publicPage.format.openedLast", { n: share.open_count, ago: ago(share.last_opened_at, nowS) })
    : t("publicPage.format.opened", { n: share.open_count });
}

/** The access chip, in the words the dialog's tiles use. */
export function modeChip(mode: ShareMode): string {
  return mode === "send" ? t("publicPage.format.canSend") : t("publicPage.format.viewOnly");
}

export function nowSeconds(): number {
  return Date.now() / 1000;
}

/** The presence count (#1931), as words: `1 connected`, `3 connected`. */
export function presentLabel(n: number): string {
  return t("publicPage.format.connected", { n });
}

/** The share viewer's top-bar chip, in the bar's uppercase. */
export function presentChip(n: number): string {
  return presentLabel(n).toUpperCase();
}

/** The operator's presence tooltip (#1931): you, then each visitor by the name they gave. */
export function presenceTitle(p: { visitors: { name: string | null }[] }): string {
  const names = p.visitors.map((v) =>
    v.name ? t("publicPage.format.visitorNamed", { name: v.name }) : t("publicPage.format.visitorUnnamed"),
  );
  return [t("publicPage.format.connectedNow"), t("publicPage.format.you"), ...names].join("\n");
}

/** A reply link (#1956), as listed: never the key (shown once, at creation) nor the envelope. */
export interface ReplyShare {
  share_id: string;
  session_key: string;
  turn_id: string;
  agent: string;
  has_password: boolean;
  expires_at: number | null;
  created_at: number;
  revoked_at: number | null;
  revoked_reason: string | null;
  open_count: number;
  last_opened_at: number | null;
  live: boolean;
}

export interface CreatedReplyShare {
  share: ReplyShare;
  /** The key, base64url — the ONLY time it exists outside the link. */
  key: string;
  /** `/r/<id>` on this origin. */
  path: string;
}

/** The expiries a reply link offers (the server's `reply_share.EXPIRY_CHOICES`). */
export const REPLY_EXPIRY = [
  choice("1h", () => t("publicPage.expiry.hour")),
  choice("1d", () => t("publicPage.expiry.day")),
  choice("7d", () => t("publicPage.expiry.week")),
  choice("30d", () => t("publicPage.expiry.month")),
  choice("never", () => t("publicPage.expiry.never")),
] as const;
export type ReplyExpiry = (typeof REPLY_EXPIRY)[number]["id"];

/** The link a visitor opens: this page's own origin (whatever domain the operator is on), the
 *  viewer path, and the key in the fragment — which a browser never sends to a server. */
export function replyLink(path: string, key: string, origin = window.location.origin): string {
  return `${new URL(path, origin).toString()}#k=${key}`;
}
