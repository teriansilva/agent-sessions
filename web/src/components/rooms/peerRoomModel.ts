/** A room a paired instance hosts (#2594, mockup boards 3–6): what the page shows, as pure
 *  functions. The room is read live from its host; nothing of it is kept here except this tab's
 *  unconfirmed messages (the outbox), until the host confirms them.
 *
 *  The outbox lives in `sessionStorage`: one tab, gone when the tab closes, never in Sent. Each
 *  entry keeps the key the browser made for it, so Send again is the same message on the host
 *  (a message that did arrive is never stored twice). */
import type {
  PeerBot,
  PeerBotTurn,
  PeerBotsRead,
  RemoteDispatchState,
  RemoteRoomDispatch,
  RemoteRoomMember,
  RemoteRoomMessage,
} from "../../types/rooms";

/** `sending`: on its way. `unconfirmed`: the answer was lost; it may have arrived (Check again).
 *  `unknown`: the host has no record of it yet (Send again / Stop tracking). */
export type OutboxState = "sending" | "unconfirmed" | "unknown";

export interface OutboxEntry {
  key: string;
  text: string;
  /** Bot handles picked in To, and their names as shown when it was written. */
  to: string[];
  toNames: string[];
  ts: number;
  state: OutboxState;
}

const outboxKey = (peerId: string, roomId: string) => `rooms.outbox.${peerId}.${roomId}`;

const isEntry = (x: unknown): x is OutboxEntry => {
  if (!x || typeof x !== "object") return false;
  const e = x as Record<string, unknown>;
  return (
    typeof e.key === "string" &&
    /^[A-Za-z0-9_-]{8,64}$/.test(e.key) &&
    typeof e.text === "string" &&
    Array.isArray(e.to) &&
    e.to.every((h) => typeof h === "string") &&
    Array.isArray(e.toNames) &&
    typeof e.ts === "number" &&
    (e.state === "sending" || e.state === "unconfirmed" || e.state === "unknown")
  );
};

/** This tab's outbox for one room. An entry that was `sending` when the tab reloaded did not
 *  hear its answer: it is `unconfirmed` now. Unreadable storage reads as empty. */
export function readOutbox(peerId: string, roomId: string): OutboxEntry[] {
  try {
    const raw = window.sessionStorage.getItem(outboxKey(peerId, roomId));
    const list: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(list)) return [];
    return list
      .filter(isEntry)
      .map((e) => (e.state === "sending" ? { ...e, state: "unconfirmed" as const } : e));
  } catch {
    return [];
  }
}

export function writeOutbox(peerId: string, roomId: string, list: readonly OutboxEntry[]): void {
  try {
    if (list.length) window.sessionStorage.setItem(outboxKey(peerId, roomId), JSON.stringify(list));
    else window.sessionStorage.removeItem(outboxKey(peerId, roomId));
  } catch {
    // Storage full or off: the entry lives as long as the page does.
  }
}

/** A key for one message, made here and never by the server (32 hex characters). */
export function newMessageKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** A new message for the outbox, with a fresh key. */
export function outboxEntry(text: string, to: string[], toNames: string[]): OutboxEntry {
  return { key: newMessageKey(), text, to, toNames, ts: Date.now() / 1000, state: "sending" };
}

/** Messages by number, in order; a later read of the same number replaces it. */
export function mergeRemoteMessages(
  have: readonly RemoteRoomMessage[],
  more: readonly RemoteRoomMessage[],
): RemoteRoomMessage[] {
  if (!more.length) return have as RemoteRoomMessage[];
  const by = new Map<number, RemoteRoomMessage>();
  for (const m of have) by.set(m.seq, m);
  for (const m of more) by.set(m.seq, m);
  return [...by.values()].sort((a, b) => a.seq - b.seq);
}

const dispatchId = (d: RemoteRoomDispatch) => `${d.seq}:${d.bot}`;

/** One row per (message, bot); a change with a higher mark wins, so an older answer arriving
 *  late never turns an answered message back into a working one. */
export function mergeRemoteDispatches(
  have: Record<string, RemoteRoomDispatch>,
  more: readonly RemoteRoomDispatch[],
): Record<string, RemoteRoomDispatch> {
  if (!more.length) return have;
  const next = { ...have };
  for (const d of more) {
    const id = dispatchId(d);
    const old = next[id];
    if (!old || d.mark >= old.mark) next[id] = d;
  }
  return next;
}

/** What a peer sees of a bot's work on one message: never the tools, approvals or session. An
 *  answered message shows nothing: the answer is its own message. */
export function remoteDispatchLine(
  state: RemoteDispatchState,
): { label: string; tone: "ok" | "hud" | "warn" | "down" } | null {
  switch (state) {
    case "working":
      return { label: "Working", tone: "ok" };
    case "queued":
      return { label: "Queued", tone: "hud" };
    case "not_sent":
      return { label: "Not sent", tone: "warn" };
    case "failed":
      return { label: "Failed", tone: "down" };
    default:
      return null;
  }
}

/** Who wrote a message, as this instance shows it. This operator's own bot (#2597) is `mine`
 *  too, and is named. */
export function remoteAuthor(m: RemoteRoomMessage, hostName: string): string {
  if (m.author.mine && m.author.kind === "bot") return m.author.name ?? "Your bot";
  if (m.author.mine) return "You";
  if (m.author.kind === "host") return hostName;
  return m.author.name ?? (m.author.kind === "bot" ? "A bot" : "Someone");
}

/** The bots a person here may address: the ones that answer everyone in the room, and this
 *  operator's own (#2597), which answer their owner either way. */
export const addressableBots = (members: readonly RemoteRoomMember[]) =>
  members.filter((m) => m.kind === "bot" && (m.answers_everyone || m.mine));

/** One member's line in the people list. */
export function remoteMemberLine(m: RemoteRoomMember): string {
  if (m.kind === "host") return m.here ? "host · here now" : "host";
  if (m.kind === "bot" && m.mine)
    return `your bot · runs here · ${m.answers_everyone ? "answers everyone" : "answers only you"}`;
  if (m.kind === "peer") return m.mine ? "member" : m.here ? "member · here now" : "member";
  const doing = m.working ? "working" : m.ready === false ? "not ready" : "ready";
  return m.answers_everyone ? `${doing} · answers everyone` : "answers only its owner";
}

/** "until Jan 11": a day's resolution. */
export function untilLabel(seconds: number): string {
  return new Date(seconds * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

/** What an outbox entry says under the message. */
export function outboxLine(e: OutboxEntry, hostName: string): { stamp: string; text: string } {
  if (e.state === "sending") return { stamp: "Sending", text: "" };
  if (e.state === "unconfirmed")
    return {
      stamp: "Not confirmed",
      text: `The connection to ${hostName} dropped while this was sent. It may have arrived; checking with the host…`,
    };
  return {
    stamp: "Not found on the host yet",
    text: `${hostName} has no record of it yet. It may still arrive.`,
  };
}

/** A refusal's code (`{detail, code}` rides on `ApiError.record`). */
export function errorCode(record: unknown): string {
  const code = (record as { code?: unknown } | undefined)?.code;
  return typeof code === "string" ? code : "";
}

/** Whether a failed post was certainly NOT stored on the host: the server answered with a
 *  refusal (4xx), or said nothing was sent (503: the host is not connected, or the room can't be
 *  read). Everything else may have arrived — a lost answer (504), a host answer this instance
 *  refused (502), and a browser that never heard back at all (a network error, not an
 *  `ApiError`: `status` null) — and stays tracked under its own key. */
export function certainlyNotStored(status: number | null): boolean {
  if (status === null) return false; // no answer from this instance at all
  return (status >= 400 && status < 500) || status === 503;
}

// ── This operator's own bots in the room (#2597): they run HERE ──

/** The bots still in the room, oldest first. */
export const currentBots = (read: PeerBotsRead | null): PeerBot[] =>
  (read?.bots ?? []).filter((b) => b.left === null).sort((a, b) => a.joined - b.joined);

/** Whether "Add my bot" can go on, and the line beside it: the host decides how many. */
export function addMyBot(
  read: PeerBotsRead | null,
  hostName: string,
): { can: boolean; hint: string; note: string } {
  if (read === null) return { can: false, hint: "", note: "" };
  if (read.host_needs_update)
    return {
      can: false,
      hint: "",
      note: `${hostName} needs an update before it takes bots from paired instances. You can still read, write and address its bots.`,
    };
  if (read.allowed === null)
    return {
      can: false,
      hint: "",
      note: `${hostName} can't be asked right now how many of your bots it allows. It is asked again in a moment.`,
    };
  if (read.allowed === 0)
    return {
      can: false,
      hint: "",
      note: `${hostName} hasn't allowed bots from paired instances in this room. You can still read, write and address its bots.`,
    };
  const n = currentBots(read).length;
  return { can: n < read.allowed, hint: `${n} of ${read.allowed} allowed`, note: "" };
}

/** What became of the newest message the host handed one of these bots, in a word and a
 *  sentence; null when it has had none. `reported: "refused"`: the answer was NOT posted in the
 *  room; it stays in the bot's session here. */
export function myBotTurnLine(
  turns: readonly PeerBotTurn[],
  bot: PeerBot,
): { label: string; tone: "ok" | "hud" | "warn" | "down"; text: string } | null {
  const t = turns
    .filter((x) => x.bot === bot.id)
    .reduce<PeerBotTurn | null>((a, x) => (a === null || x.updated >= a.updated ? x : a), null);
  if (t === null) return null;
  const why = t.reason ? `: ${t.reason}` : ".";
  if (t.reported === "refused")
    return {
      label: "Not posted",
      tone: "warn",
      text: `Its answer stays in @${bot.nickname}'s session here; nothing was posted${why}`,
    };
  switch (t.state) {
    case "pending":
      return { label: "Starting", tone: "hud", text: "A message from the room is on its way into its session." };
    case "sent":
      return { label: "Working", tone: "ok", text: "Working on a message from the room." };
    case "queued":
      return { label: "Queued", tone: "hud", text: "Waits until its current turn finishes." };
    case "uncertain":
      return { label: "Uncertain", tone: "warn", text: "A message may or may not have reached its session. Open it to look." };
    case "answered":
      // Finished HERE; posted only once the host confirmed it (`reported`).
      if (t.reported === "answered")
        return { label: "Answered", tone: "ok", text: "Its answer was posted to the room." };
      if (t.reason)
        return { label: "Not posted yet", tone: "warn", text: `Its answer waits in its session here: ${t.reason}` };
      return { label: "Posting", tone: "hud", text: "Its answer is on its way to the room." };
    case "not_sent":
      return { label: "Not sent", tone: "warn", text: `A message from the room started no turn${why}` };
    case "failed":
      return { label: "Failed", tone: "down", text: `Its turn ended without an answer${why}` };
    case "interrupted":
      return { label: "Stopped", tone: "down", text: "Its turn was stopped." };
  }
}

/** Its line in My bots, in full: where it runs and who it answers. */
export function myBotLine(bot: PeerBot): string {
  return [
    bot.handle === null ? "joining the room" : null,
    "runs here",
    bot.answers_to === "everyone" ? "answers everyone" : "answers only you",
  ]
    .filter(Boolean)
    .join(" · ");
}
