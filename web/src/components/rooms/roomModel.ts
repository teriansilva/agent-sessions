/** Rooms (#2527 P1): the pure parts of the room view — wording, mention completion, merging a
 *  poll into what is shown. Kept apart from the components (the fast-refresh rule) and tested on
 *  their own. */
import type { Room, RoomDispatch, RoomMember, RoomMessage } from "../../types/rooms";

/** The server's rule (`rooms.NICK_RE`, `rooms.RESERVED_NICKS`), checked here only to say why
 *  before the request; the server decides. */
export const NICK_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const RESERVED = new Set(["hq", "you", "me", "all", "everyone", "here", "room", "operator"]);

export function nickProblem(nick: string, room: Room | null): string | null {
  if (!nick) return null;
  if (!NICK_RE.test(nick))
    return "1 to 32 letters, digits, - or _, starting with a letter or digit.";
  if (RESERVED.has(nick.toLowerCase())) return `“${nick}” is reserved. Pick another nickname.`;
  const taken = (room?.members ?? []).some(
    (m) => m.kind === "bot" && m.left === null && m.nickname.toLowerCase() === nick.toLowerCase(),
  );
  return taken ? `@${nick} is already in this room.` : null;
}

/** The bots a message can address now: in the room, with a session. */
export function addressable(room: Room | null): RoomMember[] {
  return (room?.members ?? []).filter(
    (m) => m.kind === "bot" && m.left === null && !!m.session_key,
  );
}

export function bots(room: Room | null): RoomMember[] {
  return (room?.members ?? []).filter((m) => m.kind === "bot" && m.left === null);
}

/** "Only you" / "You · 2 bots", then when the last message was. */
export function roomFacts(room: Room, now: number = Date.now() / 1000): string {
  const n = bots(room).length;
  const who = n === 0 ? "Only you" : `You · ${n} bot${n === 1 ? "" : "s"}`;
  if (room.last_message === null) return `${who} · empty`;
  return `${who} · last message ${ago(room.last_message, now)}`;
}

export function ago(ts: number, now: number = Date.now() / 1000): string {
  const s = Math.max(0, now - ts);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

export function clock(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export type DispatchTone = "ok" | "warn" | "down" | "hud";

export interface DispatchLine {
  tone: DispatchTone;
  /** The stamp's word. */
  label: string;
  /** One plain sentence. */
  text: string;
  action: "send-again" | "check" | null;
}

/** What one message-to-a-bot says about itself. `null` once it is answered: the answer is the
 *  bot's own message below. */
export function dispatchLine(d: RoomDispatch, nick: string): DispatchLine | null {
  switch (d.state) {
    case "answered":
      return null;
    case "pending":
      return { tone: "hud", label: "Sending", text: `On its way to ${nick}.`, action: null };
    case "queued":
      return {
        tone: "hud",
        label: "Queued",
        text: `Waits until ${nick} finishes its current turn.`,
        action: null,
      };
    case "sent":
      return d.turn_state === "awaiting_approval"
        ? {
            tone: "warn",
            label: "Needs you",
            text: `${nick} asks before it uses a tool. Answer in its session.`,
            action: null,
          }
        : { tone: "ok", label: "Working", text: `${nick} is working on your message.`, action: null };
    case "not_sent":
      return {
        tone: "warn",
        label: "Not sent",
        text:
          d.reason === "left"
            ? `${nick} left the room before it got this message.`
            : `${nick} did not get this message${d.reason ? `: ${d.reason}` : "."}`,
        action: d.reason === "left" ? null : "send-again",
      };
    case "uncertain":
      return {
        tone: "warn",
        label: "Uncertain",
        text: `The message may or may not have reached ${nick}. Nothing is sent twice by itself.`,
        action: "check",
      };
    case "interrupted":
      return { tone: "down", label: "Stopped", text: `${nick}'s turn was stopped.`, action: null };
    case "failed":
      return {
        tone: "down",
        label: "Failed",
        text: `${nick}'s turn ended without an answer${d.reason ? `: ${d.reason}` : "."}`,
        action: null,
      };
  }
}

/** How a bot treats tool requests, as its session says it (#2527). */
export function approvalsLine(member: RoomMember): string {
  if (member.skip_approvals === true) return "skips approvals";
  if (member.skip_approvals === null) return "approvals unknown";
  return "asks you before tools";
}

/** A bot's line in the members panel, from its newest unfinished dispatch. */
export function botStatus(member: RoomMember, open: readonly RoomDispatch[]): string {
  if (!member.session_key) return "Starting…";
  const mine = open.filter((d) => d.target === member.id);
  if (mine.some((d) => d.state === "sent" && d.turn_state === "awaiting_approval"))
    return "Asks you before a tool";
  if (mine.some((d) => d.state === "sent" || d.state === "pending")) return "Working";
  if (mine.some((d) => d.state === "queued")) return "Working";
  return "Ready";
}

/** The `@partial` the caret is in, or null. `start` is the index of the `@`. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|[^\w@])@([A-Za-z0-9_-]*)$/.exec(before);
  if (!m) return null;
  return { start: before.length - m[2].length - 1, query: m[2].toLowerCase() };
}

/** Put `@nick ` where the caret's partial mention is, or at the caret. Returns the new text and
 *  where the caret goes. */
export function insertMention(
  text: string,
  caret: number,
  nick: string,
): { text: string; caret: number } {
  const at = mentionAt(text, caret);
  const start = at ? at.start : caret;
  const lead = !at && start > 0 && !/\s$/.test(text.slice(0, start)) ? " " : "";
  const piece = `${lead}@${nick} `;
  const next = text.slice(0, start) + piece + text.slice(caret).replace(/^ /, "");
  return { text: next, caret: start + piece.length };
}

/** Which bots to offer for the mention being typed: all of them with no partial, else by prefix. */
export function suggest(members: readonly RoomMember[], query: string | null): RoomMember[] {
  if (query === null || query === "") return [...members];
  return members.filter((m) => m.nickname.toLowerCase().startsWith(query));
}

/** Messages by sequence number, each once, in order. */
export function mergeMessages(
  have: readonly RoomMessage[],
  more: readonly RoomMessage[],
): RoomMessage[] {
  const by = new Map<number, RoomMessage>();
  for (const m of have) by.set(m.seq, m);
  for (const m of more) by.set(m.seq, m);
  return [...by.values()].sort((a, b) => a.seq - b.seq);
}

/** Dispatches by id; a newer read replaces an older one. */
export function mergeDispatches(
  have: Readonly<Record<string, RoomDispatch>>,
  more: readonly RoomDispatch[],
): Record<string, RoomDispatch> {
  const out = { ...have };
  for (const d of more) {
    const cur = out[d.id];
    if (!cur || d.updated >= cur.updated) out[d.id] = d;
  }
  return out;
}

const OPEN = new Set(["pending", "sent", "queued", "not_sent", "uncertain"]);
export const isOpen = (d: RoomDispatch) => OPEN.has(d.state);

/** The dispatches we show as unfinished that the server no longer lists as unfinished: each
 *  has ended (answered, failed, stopped, or its bot left) and its end has to be read. A reply
 *  on screen does not settle it here: the page that carries a reply carries the dispatches of
 *  ITS messages, not of the older message it answers. */
export function settled(
  have: Readonly<Record<string, RoomDispatch>>,
  open: readonly RoomDispatch[],
): RoomDispatch[] {
  const still = new Set(open.map((d) => d.id));
  return Object.values(have).filter((d) => isOpen(d) && !still.has(d.id));
}

/** What the server says about ONE message's dispatches, read just now: a row it no longer has
 *  is dropped, the others replace ours unless ours is newer (a Send again that just returned). */
export function replaceAt(
  have: Readonly<Record<string, RoomDispatch>>,
  seq: number,
  rows: readonly RoomDispatch[],
): Record<string, RoomDispatch> {
  const kept = new Set(rows.map((d) => d.id));
  const out: Record<string, RoomDispatch> = {};
  for (const d of Object.values(have)) if (d.seq !== seq || kept.has(d.id)) out[d.id] = d;
  return mergeDispatches(out, rows);
}
