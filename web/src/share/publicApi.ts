/** The visitor's client for a public share link (#1404 P4). It talks ONLY to `/api/public/*`.
 *
 *  This module is the viewer bundle's whole network surface. It must never import the operator's
 *  client (`lib/api.ts`): no admin CSRF token, no operator route, no auth gate that would bounce a
 *  visitor to `/login`. `shareBundle.test.ts` walks the viewer's imports to keep it that way.
 *
 *  The share cookie is HttpOnly and scoped to `/api/public`, so the browser sends it on these
 *  calls by itself; the visitor's CSRF token comes from the unlock (or `GET /api/public/share`)
 *  answer and is sent on every mutation, as the server's `require_share(send=True)` demands. */
import { brandFromPage, STOCK_BRAND } from "../app/brand";
import type { ShareKind, ShareMode } from "../lib/shareFormat";
import type { Reads, VisitorBots } from "../components/chat/receipt";
import { t } from "../lib/i18n/translate";
import { keep, type Said } from "../lib/i18n/said";

export interface VisitorShare {
  /** The link's opaque identity. The share cookie is one per browser, so another tab unlocking
   *  another link changes what this page's reads return: every snapshot and events page carries
   *  the link it is for, and the view refuses one that isn't this. */
  link: string;
  kind: ShareKind;
  mode: ShareMode;
  title: string;
  expires_at: number | null;
  /** The name the visitor gave — self-chosen, a label, not an identity. */
  name: string | null;
  /** A send link whose visitor hasn't named themselves yet: ask before the composer. */
  name_required: boolean;
}

export interface Unlocked {
  share: VisitorShare;
  csrf: string;
}

export interface PublicAttachment {
  name: string;
  mime: string;
  /** Opaque handle, read back through `/api/public/uploads/{image}`. */
  image?: string;
}

export interface PublicTool {
  name: string | null;
  outcome: string | null;
  summary: string | null;
}

export interface PublicTurn {
  /** `agent`: a turn the agent ran for itself (#1438) — no text, attachments or author. */
  kind?: "operator" | "agent";
  turn_id: string;
  /** Where its message stands in the session (#2866); absent from an older instance. */
  position?: number;
  state: string;
  delivery?: string | null;
  text?: string | null;
  text_truncated?: boolean;
  reply: string | null;
  reply_ts: number | null;
  reply_truncated: boolean;
  attachments?: PublicAttachment[];
  tools: PublicTool[];
  tools_truncated: boolean;
  /** Who else caused this turn: a link's visitor, or a paired instance (#2057), named as the
   *  OWNER shows that peer; `edited` when the owner changed a suggestion before approving it. */
  author?:
    | { name: string; via: "public_link" }
    | { name: string; via: "peer"; actor?: string; edited?: boolean }
    | null;
  /** Sent through THIS link — what the server checks Send now against (never the name). */
  mine?: boolean;
  /** Only from another instance (#2054): the sender cut this turn to fit its byte budget, and
   *  how many steps it left out doing so. A public link never sets them. */
  truncated?: boolean;
  tools_omitted?: number;
}

export interface PublicRequest {
  request_id: string;
  turn_id: string;
  /** Absent on a background task's request (#1725): a visitor reads only that one is waiting. */
  kind?: string;
  summary: string;
}

export interface PublicSnapshot {
  link: string;
  revision: number;
  event_cursor: number;
  state: string;
  active_turn: string | null;
  turns: PublicTurn[];
  omitted_turns: number;
  pending_requests: PublicRequest[];
  read_only: boolean;
  images: boolean;
  /** The engine takes any file, not only pictures (#2518). */
  files?: boolean;
  /** A `send` link's uploads it can still attach (#2518); any other it would restore is expired. */
  held_uploads?: string[];
  can_send: boolean;
  mission_held: boolean;
  /** A background task runs with no turn running (#1430). */
  background?: boolean;
  /** The operator's avatar version for `?v=`, or null when none is set (#1931). */
  operator_avatar?: string | null;
  /** The display name the operator chose to show visitors (#1942), or null: then "Operator". */
  operator_name?: string | null;
  /** How many people have this session open right now, this browser included (#1931). */
  present?: number;
  /** How far the owner has read (#2866): for a visitor who gave a name on a `send` link. */
  reads?: Reads;
  /** This link takes calls (#2518 P3): null when it offers none, else whether one can start now,
   *  one is in progress, or the link's call time is used up. */
  calls?: { state: "ready" | "busy" | "spent" } | null;
}

/** Who wrote a room message, as a link's visitor sees it (#2527 P5). `person`: the host's
 *  operator, `peer`: someone on a paired instance, `visitor`: someone on a public link (the
 *  name they gave), `bot`: a bot. `you`: written through THIS link under this name. */
export type RoomAuthorKind = "person" | "bot" | "visitor" | "peer";

export interface PublicRoomMember {
  id: string;
  kind: RoomAuthorKind;
  name: string;
  /** A bot that takes a turn when this visitor addresses it (the server's rule). */
  answers_you: boolean;
}

export interface PublicRoom {
  title: string;
  mode: ShareMode;
  can_send: boolean;
  name_required: boolean;
  name: string | null;
  last_seq: number;
  members: PublicRoomMember[];
  /** The bots working on a turn now, by name. */
  working: string[];
}

export interface PublicRoomMessage {
  seq: number;
  author: { kind: RoomAuthorKind; name: string; you: boolean };
  text: string;
  at: number;
}

export interface PublicRoomPage {
  messages: PublicRoomMessage[];
  /** The whole room's newest seq: not where this page ends. */
  last_seq: number;
  /** The highest seq this page covered (withheld rows included): the next `after`. A forward
   *  read with `through < last_seq` has more pages. */
  through: number;
  more_before: boolean;
  /** Who has read how far (#2866), when it changed: the host, and for this visitor's newest
   *  messages how many of the bots they addressed took them up. Below `bots_from` that is not
   *  known. */
  reads?: Reads & VisitorBots;
}

export interface PublicRoomPosted {
  /** An acknowledgement, not the message: the view shows it from its next read. */
  message: { seq: number; at: number };
  /** The bots this message woke, and the ones it named that don't answer visitors. */
  woke: string[];
  skipped: string[];
}

export interface PublicEventPage {
  link: string;
  revision: number;
  next_cursor: number;
}

/** A refused public call. `status` drives the viewer: 404 = the link is gone (revoked, expired,
 *  session gone), 401 = the share cookie is missing or too old (unlock again). */
export class PublicError extends Error {
  status: number;
  body: Record<string, unknown>;
  /** What a page shows for it, kept: the server's own text as it came, or this page's words as a
   *  message id, resolved at render so a language that lands later still changes it. */
  said: Said;
  constructor(status: number, message: string, body: Record<string, unknown> = {}, said: Said = message) {
    super(message);
    this.status = status;
    this.body = body;
    this.said = said;
  }
}

/** The share refusal "the link's token changed" (another tab unlocked again): by its `code` since
 *  #2969, else by the English a server from before the codes sent. The text fallback goes with the
 *  release that translates the detail. */
export function isBadCsrf(e: unknown): boolean {
  return e instanceof PublicError && e.status === 403 && (e.body.code === "bad_csrf" || e.message === "bad csrf");
}

/** The share refusal "give your name first", by its `code` (#2969), else by its old English. */
export function isNameRequired(e: unknown): boolean {
  return e instanceof PublicError && e.status === 403 && (e.body.code === "name_required" || /name/.test(e.message));
}

async function call<T>(
  path: string,
  init: { method?: string; csrf?: string; json?: unknown; body?: Blob; type?: string } = {},
): Promise<T> {
  const headers: Record<string, string> = {};
  if (init.csrf) headers["X-CSRF-Token"] = init.csrf;
  let body: BodyInit | undefined;
  if (init.json !== undefined) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(init.json);
  } else if (init.body) {
    headers["Content-Type"] = init.type || "application/octet-stream";
    body = init.body;
  }
  let r: Response;
  try {
    r = await fetch(path, {
      method: init.method ?? "GET",
      credentials: "same-origin",
      // The token is in the page's own path: never let a request carry it as a Referer.
      referrerPolicy: "no-referrer",
      cache: "no-store",
      headers,
      body,
    });
  } catch {
    const values = { product: (brandFromPage() ?? STOCK_BRAND).name };
    throw new PublicError(0, t("publicPage.unreachable", values), {}, keep("publicPage.unreachable", values));
  }
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await r.json()) as Record<string, unknown>;
  } catch {
    /* an empty or non-JSON body */
  }
  if (!r.ok) {
    const detail = typeof parsed.detail === "string" ? parsed.detail : `HTTP ${r.status}`;
    throw new PublicError(r.status, detail, parsed);
  }
  return parsed as T;
}

export const publicApi = {
  /** `name` re-sends the name a visitor already gave, so unlocking again (the 12 h cookie ran
   *  out) doesn't ask a `send` visitor for it twice. */
  unlock: (token: string, password?: string, name?: string | null) =>
    call<Unlocked>("/api/public/unlock", {
      method: "POST",
      json: { token, ...(password ? { password } : {}), ...(name ? { name } : {}) },
    }),
  share: () => call<Unlocked>("/api/public/share"),
  setName: (csrf: string, name: string) =>
    call<{ share: VisitorShare }>("/api/public/name", { method: "POST", csrf, json: { name } }),
  session: () => call<PublicSnapshot>("/api/public/session"),
  /** How far this visitor has read the session (#2866). */
  seen: (csrf: string, seq: number) =>
    call<{ moved: boolean }>("/api/public/seen", { method: "POST", csrf, json: { seq } }),
  events: (after: number) => call<PublicEventPage>(`/api/public/events?after=${after}&limit=1`),
  turn: (
    csrf: string,
    body: { client_key: string; text: string; attachments: string[] },
  ) => call<{ state: string | null }>("/api/public/turns", { method: "POST", csrf, json: body }),
  interrupt: (csrf: string, turnId: string) =>
    call<{ interrupted: boolean }>("/api/public/interrupt", {
      method: "POST",
      csrf,
      json: { turn_id: turnId },
    }),
  sendNow: (csrf: string, queuedTurnId: string) =>
    call<{ sent: boolean }>("/api/public/send-now", {
      method: "POST",
      csrf,
      json: { queued_turn_id: queuedTurnId },
    }),
  /** A room link (#2527 P5): the room, who is in it, and what this visitor may do. */
  room: () => call<PublicRoom>("/api/public/room"),
  /** A page of the room's messages: newer than `after`, or older than `before`. */
  roomMessages: (q: { after?: number; before?: number; limit?: number; reads?: string } = {}) => {
    const p = new URLSearchParams();
    if (q.after !== undefined) p.set("after", String(q.after));
    if (q.before !== undefined) p.set("before", String(q.before));
    if (q.limit !== undefined) p.set("limit", String(q.limit));
    if (q.reads !== undefined) p.set("reads", q.reads);
    const qs = p.toString();
    return call<PublicRoomPage>(`/api/public/room/messages${qs ? `?${qs}` : ""}`);
  },
  /** How far this visitor has read the room (#2866). */
  roomSeen: (csrf: string, seq: number) =>
    call<{ moved: boolean }>("/api/public/room/seen", { method: "POST", csrf, json: { seq } }),
  postRoomMessage: (csrf: string, body: { text: string; to?: string[]; client_key: string }) =>
    call<PublicRoomPosted>("/api/public/room/messages", { method: "POST", csrf, json: body }),
  /** Admit a call on this link (#2518 P3); its socket is `PUBLIC_CALL_SOCKET`. */
  startCall: (csrf: string) =>
    call<{ id: string; state: string; max_s: number }>("/api/public/calls", { method: "POST", csrf }),
  endCall: (csrf: string, id: string) =>
    call<{ id: string; state: string }>(`/api/public/calls/${encodeURIComponent(id)}`, {
      method: "DELETE",
      csrf,
    }),
  /** The raw file as the body. `name` only lends a file its extension; the server names it. */
  upload: (csrf: string, file: Blob, name?: string) =>
    call<{ stored: string; image: string | null; mime: string }>(
      `/api/public/upload${name ? `?name=${encodeURIComponent(name)}` : ""}`,
      { method: "POST", csrf, body: file, type: file.type },
    ),
};

/** The operator's avatar, versioned so a new upload shows at once (#1931). */
export function operatorAvatarUrl(version: string): string {
  return `/api/public/avatar?v=${encodeURIComponent(version)}`;
}

export function imageUrl(handle: string): string {
  return `/api/public/uploads/${encodeURIComponent(handle)}`;
}

/** The token in `/p/<token>`, or null on the bare `/p/` the viewer moves to after unlocking. */
export function tokenFromPath(pathname: string): string | null {
  const m = /^\/p\/([A-Za-z0-9_-]+)\/?$/.exec(pathname);
  return m ? m[1] : null;
}

/** A link's call socket (#2518 P3): under `/api/public`, where the share cookie goes. */
export const PUBLIC_CALL_SOCKET = "/api/public/voice";

/** Where the viewer moves the address bar once the token has been traded for a cookie. */
export const VIEWER_PATH = "/p/";
