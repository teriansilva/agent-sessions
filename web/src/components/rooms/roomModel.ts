/** Rooms (#2527 P1): the pure parts of the room view — wording, mention completion, merging a
 *  poll into what is shown. Kept apart from the components (the fast-refresh rule) and tested on
 *  their own. */
import { t as tr } from "../../lib/i18n/runtime";
import type { Room, RoomDispatch, RoomMember, RoomMessage } from "../../types/rooms";
import type { ReaderRow, ReceiptState } from "../chat/receipt";

/** The server's rule (`rooms.NICK_RE`, `rooms.RESERVED_NICKS`), checked here only to say why
 *  before the request; the server decides. */
export const NICK_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const RESERVED = new Set(["hq", "you", "me", "all", "everyone", "here", "room", "operator"]);

export function nickProblem(nick: string, room: Room | null): string | null {
  // A paired instance's own bots (#2597) share the room's nicknames.
  const taken = (room?.members ?? [])
    .filter((m) => (m.kind === "bot" || m.kind === "peer_bot") && m.left === null)
    .map((m) => m.nickname);
  return nickProblemAmong(nick, taken);
}

/** The same rule against the nicknames of the bots in the room now. */
export function nickProblemAmong(nick: string, taken: readonly string[]): string | null {
  if (!nick) return null;
  if (!NICK_RE.test(nick))
    return tr("rooms.nick.shape");
  if (RESERVED.has(nick.toLowerCase())) return tr("rooms.nick.reserved", { nick });
  const lower = nick.toLowerCase();
  return taken.some((t) => t.toLowerCase() === lower) ? tr("rooms.nick.taken", { nick }) : null;
}

/** The bots a message can address now: in the room, with a session; and a paired instance's
 *  own bots that answer everyone (#2597: one that answers only its owner refuses this side). */
export function addressable(room: Room | null): RoomMember[] {
  return (room?.members ?? []).filter(
    (m) =>
      m.left === null &&
      ((m.kind === "bot" && !!m.session_key) ||
        (m.kind === "peer_bot" && m.answers_to === "everyone")),
  );
}

export function bots(room: Room | null): RoomMember[] {
  return (room?.members ?? []).filter((m) => m.kind === "bot" && m.left === null);
}

/** The people who wrote through a public link (#2527 P5), by the name each gave. */
export function visitors(room: Room | null): RoomMember[] {
  return (room?.members ?? []).filter((m) => m.kind === "visitor" && m.left === null);
}

/** Which of this instance's bots a link's visitor can wake (#2527 P5): the server's rule. Only
 *  this instance's own bots set to answer everyone, and never one that skips approvals: a
 *  visitor's turn is unattended, and a session that skips approvals refuses unattended turns.
 *  A paired instance's bot never answers a visitor. */
export function visitorBots(room: Room | null): {
  wake: RoomMember[];
  skips: RoomMember[];
  onlyMe: RoomMember[];
} {
  const own = bots(room);
  return {
    wake: own.filter((b) => b.answers_to === "everyone" && b.skip_approvals !== true),
    skips: own.filter((b) => b.answers_to === "everyone" && b.skip_approvals === true),
    onlyMe: own.filter((b) => b.answers_to === "only_me"),
  };
}

/** The people on paired instances in the room now (#2594). */
export function peers(room: Room | null): RoomMember[] {
  return (room?.members ?? []).filter((m) => m.kind === "peer" && m.left === null);
}

/** A paired instance's own bots in the room now (#2597). They run on their owner's instance. */
export function peerBots(room: Room | null): RoomMember[] {
  return (room?.members ?? []).filter((m) => m.kind === "peer_bot" && m.left === null);
}

/** The instance a paired instance's bot runs on: its owner's name here. */
export function instanceOf(member: RoomMember | undefined, room: Room | null): string {
  const owner = (room?.members ?? []).find((m) => m.id === member?.owner);
  return owner?.peer_name || owner?.nickname || tr("rooms.model.aPairedInstance");
}

/** A paired instance's bot in the host's people list, in full: what it is doing for this room,
 *  whose it is, where it runs and who it answers. */
export function peerBotLine(
  member: RoomMember,
  instance: string,
  open: readonly RoomDispatch[],
): string {
  const mine = open.filter((d) => d.target === member.id);
  const doing = mine.some((d) => d.state === "sent" || d.state === "queued")
    ? tr("rooms.peerBot.working")
    : mine.some((d) => d.state === "pending")
      ? tr("rooms.peerBot.waitingFor", { instance })
      : null;
  return [
    doing,
    tr("rooms.peerBot.botOf", { instance }),
    tr("rooms.peerBot.runsThere"),
    member.answers_to === "everyone" ? tr("rooms.peerBot.answersEveryone") : tr("rooms.peerBot.answersOwner"),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function peerBotTone(member: RoomMember, open: readonly RoomDispatch[]): BotTone {
  const mine = open.filter((d) => d.target === member.id);
  if (mine.some((d) => d.state === "sent" || d.state === "queued")) return "working";
  return "ready";
}

/** A person on a paired instance, in the host's people list: "peer · here now · until Jan 11";
 *  an access that is no longer live says so. `botsHere`: how many of its own bots are in the
 *  room (#2597), said against what it may bring when it may bring any. */
export function peerLine(
  m: RoomMember,
  day: (epochS: number) => string,
  botsHere = 0,
): string {
  const parts = [tr("rooms.peer.peer")];
  const state = m.access?.state;
  if (state === "live") {
    if (m.here) parts.push(tr("rooms.peer.hereNow"));
    if (m.access?.expires_at) parts.push(tr("rooms.peer.until", { day: day(m.access.expires_at) }));
    const allowed = m.access?.bots ?? 0;
    if (allowed > 0 || botsHere > 0)
      parts.push(tr("rooms.peer.botsOf", { here: String(botsHere), allowed: String(allowed) }));
  } else if (state === "expired") parts.push(tr("rooms.peer.expired"));
  else if (state === "unknown") parts.push(tr("rooms.peer.unknown"));
  else if (state) parts.push(tr("rooms.peer.ended"));
  return parts.join(" · ");
}

/** "Only you" / "You · 2 bots", then when the last message was. */
export function roomFacts(room: Room, now: number = Date.now() / 1000): string {
  const n = bots(room).length;
  const who = n === 0 ? tr("rooms.facts.onlyYou") : tr("rooms.facts.youAndBots", { count: n, n: String(n) });
  if (room.last_message === null) return tr("rooms.facts.empty", { who });
  return tr("rooms.facts.last", { who, when: ago(room.last_message, now) });
}

export function ago(ts: number, now: number = Date.now() / 1000): string {
  const s = Math.max(0, now - ts);
  if (s < 60) return tr("rooms.ago.now");
  if (s < 3600) return tr("rooms.ago.minutes", { n: String(Math.floor(s / 60)) });
  if (s < 86400) return tr("rooms.ago.hours", { n: String(Math.floor(s / 3600)) });
  return tr("rooms.ago.days", { n: String(Math.floor(s / 86400)) });
}

export function clock(ts: number): string {
  return new Date(ts * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** What a room message's symbol says (#2866). */
export function receiptWords(t: (id: string) => string, state: ReceiptState): string {
  switch (state) {
    case "pending":
      return t("structured.receipt.sending");
    case "sent":
      return t("structured.receipt.sent");
    case "delivered":
      return t("structured.receipt.readSome");
    case "read":
      return t("structured.receipt.readAll");
    case "failed":
      return t("structured.receipt.failed");
    default:
      return t("structured.receipt.unknown");
  }
}

/** The words of a message's reader list (#2866). */
export function readerWords(t: (id: string, values?: Record<string, string | number>) => string) {
  return {
    list: t("structured.receipt.readers"),
    bot: t("structured.receipt.bot"),
    more: (n: number) => t("structured.receipt.moreReaders", { count: n }),
    note: (r: ReaderRow): string => {
      if (r.at !== null) return clock(r.at);
      switch (r.note) {
        case "read":
          return t("structured.receipt.note.read");
        case "none":
          return t("structured.receipt.note.none");
        case "left":
          return t("structured.receipt.note.left");
        case "sent":
        case "working":
          return t("structured.receipt.note.working");
        case "answered":
          return t("structured.receipt.note.answered");
        case "pending":
        case "queued":
          return t("structured.receipt.note.queued");
        case "interrupted":
          return t("structured.receipt.note.stopped");
        case "failed":
          return t("structured.receipt.note.failed");
        case "not_sent":
          return t("structured.receipt.failed");
        case "uncertain":
          return t("structured.receipt.unknown");
        default:
          return t("structured.receipt.note.cantTell");
      }
    },
  };
}

/** The dispatch states of a bot that is simply on it (either side's wire words): the bars and its
 *  name, no card and no sentence. One that asks the operator first is not. */
const UNDER_WAY = new Set(["pending", "queued", "sent", "working"]);
export const underWay = (d: { state: string; turn_state?: string | null }): boolean =>
  UNDER_WAY.has(d.state) && d.turn_state !== "awaiting_approval";

/** Whether a message is long enough to fold: more than a paragraph or so. */
export const isLong = (text: string): boolean =>
  text.length > 700 || text.split("\n").length > 12;

/** A message a bot never took or answered, once that bot is gone: said in one sentence. Nothing
 *  can be sent to it again, so there is no reason to read and no button. */
export function leftLine(d: RoomDispatch, nick: string): string | null {
  if (d.state === "not_sent") return tr("rooms.dispatch.left", { nick });
  if (d.state === "uncertain" || d.state === "failed" || d.state === "interrupted")
    return tr("rooms.dispatch.leftUnanswered", { nick });
  return null;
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
 *  bot's own message below. `elsewhere` (#2597): the paired instance the bot runs on. Its owner
 *  runs the turn there, so nothing here can send it again (write the message again instead) and
 *  its approvals are answered over there. */
export function dispatchLine(d: RoomDispatch, nick: string, elsewhere?: string): DispatchLine | null {
  if (elsewhere !== undefined) {
    switch (d.state) {
      case "answered":
        return null;
      case "pending":
        return {
          tone: "hud",
          label: tr("rooms.dispatch.label.waitingFor", { elsewhere }),
          text: tr("rooms.dispatch.peer.pending", { elsewhere, nick }),
          action: null,
        };
      case "queued":
        return {
          tone: "hud",
          label: tr("rooms.dispatch.label.queued"),
          text: tr("rooms.dispatch.peer.queued", { elsewhere, nick }),
          action: null,
        };
      case "sent":
      case "uncertain":
        return {
          tone: "ok",
          label: tr("rooms.dispatch.label.working"),
          text: tr("rooms.dispatch.peer.working", { elsewhere, nick }),
          action: null,
        };
      case "not_sent":
        return {
          tone: "warn",
          label: tr("rooms.dispatch.label.notSent"),
          text:
            d.reason === "left"
              ? tr("rooms.dispatch.left", { nick })
              : d.reason
                ? tr("rooms.dispatch.peer.notTakenReason", { nick, reason: d.reason })
                : tr("rooms.dispatch.peer.notTaken", { nick }),
          action: null,
        };
      case "interrupted":
        return {
          tone: "down",
          label: tr("rooms.dispatch.label.stopped"),
          text: tr("rooms.dispatch.peer.stopped", { elsewhere, nick }),
          action: null,
        };
      case "failed":
        return {
          tone: "down",
          label: tr("rooms.dispatch.label.failed"),
          text: d.reason
            ? tr("rooms.dispatch.failedReason", { nick, reason: d.reason })
            : tr("rooms.dispatch.failed", { nick }),
          action: null,
        };
    }
  }
  switch (d.state) {
    case "answered":
      return null;
    case "pending":
      return {
        tone: "hud",
        label: tr("rooms.dispatch.label.sending"),
        text: tr("rooms.dispatch.pending", { nick }),
        action: null,
      };
    case "queued":
      return {
        tone: "hud",
        label: tr("rooms.dispatch.label.queued"),
        text: tr("rooms.dispatch.queued", { nick }),
        action: null,
      };
    case "sent":
      return d.turn_state === "awaiting_approval"
        ? {
            tone: "warn",
            label: tr("rooms.dispatch.label.needsYou"),
            text: tr("rooms.dispatch.asks", { nick }),
            action: null,
          }
        : {
            tone: "ok",
            label: tr("rooms.dispatch.label.working"),
            text: tr("rooms.dispatch.working", { nick }),
            action: null,
          };
    case "not_sent":
      return {
        tone: "warn",
        label: tr("rooms.dispatch.label.notSent"),
        text:
          d.reason === "left"
            ? tr("rooms.dispatch.left", { nick })
            : d.reason
              ? tr("rooms.dispatch.notSentReason", { nick, reason: d.reason })
              : tr("rooms.dispatch.notSent", { nick }),
        action: d.reason === "left" ? null : "send-again",
      };
    case "uncertain":
      return {
        tone: "warn",
        label: tr("rooms.dispatch.label.uncertain"),
        text: tr("rooms.dispatch.uncertain", { nick }),
        action: "check",
      };
    case "interrupted":
      return {
        tone: "down",
        label: tr("rooms.dispatch.label.stopped"),
        text: tr("rooms.dispatch.stopped", { nick }),
        action: null,
      };
    case "failed":
      return {
        tone: "down",
        label: tr("rooms.dispatch.label.failed"),
        text: d.reason
          ? tr("rooms.dispatch.failedReason", { nick, reason: d.reason })
          : tr("rooms.dispatch.failed", { nick }),
        action: null,
      };
  }
}

/** How a bot treats tool requests, as its session says it (#2527). */
export function approvalsLine(member: RoomMember): string {
  if (member.skip_approvals === true) return tr("rooms.approvals.skips");
  if (member.skip_approvals === null) return tr("rooms.approvals.unknown");
  return tr("rooms.approvals.asks");
}

/** A bot's line in the members panel, from its newest unfinished dispatch. */
export function botStatus(member: RoomMember, open: readonly RoomDispatch[]): string {
  if (!member.session_key) return tr("rooms.botStatus.starting");
  const mine = open.filter((d) => d.target === member.id);
  if (mine.some((d) => d.state === "sent" && d.turn_state === "awaiting_approval"))
    return tr("rooms.botStatus.asks");
  if (mine.some((d) => d.state === "sent" || d.state === "pending")) return tr("rooms.botStatus.working");
  if (mine.some((d) => d.state === "queued")) return tr("rooms.botStatus.working");
  return tr("rooms.botStatus.ready");
}

/** The name people see for an upload: its stored name without the timestamp it starts with
 *  (the server's `rooms._STAMP`, the API chat's rule). A collision counter stays: nothing tells
 *  it from a file whose own name starts with a number. */
export function fileName(stored: string): string {
  return stored.replace(/^\d{8}-\d{6}-/, "") || stored;
}

/** Whether a file is shown as a picture (what `GET /api/uploads/{stored}` serves). */
export function isPicture(name: string): boolean {
  return /\.(png|jpe?g|gif|webp)$/i.test(name);
}

/** How many bots' sessions a room reads live at once (#2547). Each live view is one reader of
 *  that bot's session, as its own pane would be; the rest keep their one-line status. */
export const LIVE_VIEWS_MAX = 3;

/** Which unfinished dispatches show the bot's turn live: one per bot session (the turn it is
 *  working on before one that waits, then the oldest), at most `max` sessions, oldest message
 *  first. A dispatch with no turn in a session yet (still on its way) has nothing to show. */
export function liveViews(
  open: readonly RoomDispatch[],
  members: ReadonlyMap<string, RoomMember>,
  max: number = LIVE_VIEWS_MAX,
): Map<string, { key: string; turn: string }> {
  const rank = (d: RoomDispatch) => (d.state === "sent" ? 0 : 1);
  const bySession = new Map<string, RoomDispatch>();
  for (const d of [...open].sort((a, b) => rank(a) - rank(b) || a.seq - b.seq)) {
    if ((d.state !== "sent" && d.state !== "queued") || !d.turn) continue;
    const key = members.get(d.target)?.session_key;
    if (key && !bySession.has(key)) bySession.set(key, d);
  }
  const out = new Map<string, { key: string; turn: string }>();
  for (const [key, d] of [...bySession].sort((a, b) => a[1].seq - b[1].seq).slice(0, max))
    out.set(d.id, { key, turn: d.turn as string });
  return out;
}

/** How often a bot's session is read for background work that outlived its answer (#2547). */
export const BACKGROUND_READ_MS = 15_000;

/** A bot's answer whose session may still have background work running. */
export interface BackgroundCandidate {
  /** The answer's sequence number: what a release is remembered by. */
  seq: number;
  key: string;
}

/** The sessions to watch for background work after their answer (#2547): a bot's NEWEST answer
 *  among the loaded messages, when it says the session still had background work and no later
 *  read has said "none" (`released`). Never one per historical answer. A bot that left, has no
 *  session, or whose session took a new message (sent or queued) is not a candidate: its live
 *  turn owns the session.
 *  Oldest answer first. */
export function backgroundCandidates(
  messages: readonly RoomMessage[],
  members: ReadonlyMap<string, RoomMember>,
  open: readonly RoomDispatch[],
  released: ReadonlySet<number>,
): BackgroundCandidate[] {
  const newest = new Map<string, RoomMessage>();
  for (const m of messages)
    if (m.dispatch && (newest.get(m.author)?.seq ?? -1) < m.seq) newest.set(m.author, m);
  // Only a message the session ADMITTED hands the session to a live turn. One that was refused
  // (it stays open for Send again), is uncertain or has not been delivered yet runs nothing
  // there, so the work the last answer left is still shown.
  const busy = new Set(
    open.filter((d) => d.state === "sent" || d.state === "queued").map((d) => d.target),
  );
  const out: BackgroundCandidate[] = [];
  for (const [author, m] of newest) {
    const member = members.get(author);
    if (!m.tools?.background || released.has(m.seq) || busy.has(author)) continue;
    if (!member || member.kind !== "bot" || member.left || !member.session_key) continue;
    out.push({ seq: m.seq, key: member.session_key });
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** Who gets the session slots live turns left free (#2547): live turns always win; the
 *  background-only sessions take what is left of `max`, oldest answer first. `watched`: answer
 *  → session read now. `waiting`: answers whose session is read when a slot frees. */
export function backgroundViews(
  candidates: readonly BackgroundCandidate[],
  live: ReadonlyMap<string, { key: string; turn: string }>,
  max: number = LIVE_VIEWS_MAX,
): { watched: Map<number, string>; waiting: Set<number> } {
  const taken = new Set([...live.values()].map((v) => v.key));
  const watched = new Map<number, string>();
  const waiting = new Set<number>();
  for (const c of candidates) {
    if (taken.has(c.key)) continue; // its live view shows the strip already
    if (taken.size < max) {
      taken.add(c.key);
      watched.set(c.seq, c.key);
    } else waiting.add(c.seq);
  }
  return { watched, waiting };
}

/** "12 commands & tools" under a bot's answer, in the API chat's own words; null for none. */
export function toolsLine(message: RoomMessage): string | null {
  const t = message.tools;
  if (!t || t.count <= 0) return null;
  // `StructuredPane.toolCount`
  return t.more
    ? tr("rooms.tools.latest", { n: String(t.count) })
    : tr("rooms.tools.count", { n: String(t.count) });
}

/** The dot beside a bot's name: what it is doing for this room now. */
export type BotTone = "starting" | "needs" | "working" | "ready";

export function botTone(member: RoomMember, open: readonly RoomDispatch[]): BotTone {
  if (!member.session_key) return "starting";
  const mine = open.filter((d) => d.target === member.id);
  if (mine.some((d) => d.state === "sent" && d.turn_state === "awaiting_approval")) return "needs";
  if (mine.some((d) => d.state === "sent" || d.state === "pending" || d.state === "queued"))
    return "working";
  return "ready";
}

/** The bots the text addresses by a typed `@nick` (the server's rule, `rooms.mentions`: a whole
 *  nickname, whatever its case), in the order typed, each once. Python's `\w` knows every
 *  script's letters, so the boundary here does too: "für@pixel" addresses nobody on both sides. */
export function mentioned(text: string, members: readonly RoomMember[]): string[] {
  const by = new Map(members.map((m) => [m.nickname.toLowerCase(), m.id]));
  const out: string[] = [];
  for (const m of text.matchAll(/(?<![\p{L}\p{N}_@])@([A-Za-z0-9][A-Za-z0-9_-]{0,31})/gu)) {
    const id = by.get(m[1].toLowerCase());
    if (id && !out.includes(id)) out.push(id);
  }
  return out;
}

/** Who a message goes to: the bots picked in To, then the ones the text mentions, each once,
 *  and only bots that can be addressed now. */
export function recipients(
  picked: readonly string[],
  text: string,
  members: readonly RoomMember[],
): string[] {
  const can = new Set(members.map((m) => m.id));
  const out = picked.filter((id) => can.has(id));
  for (const id of mentioned(text, members)) if (!out.includes(id)) out.push(id);
  return out;
}

/** What the send button says will happen. */
export function sendLabel(count: number): string {
  if (count === 0) return tr("rooms.send.note");
  return tr("rooms.send.toBots", { count, n: String(count) });
}

/** The bots a stored message was addressed to that its own text does not name: "to @pixel". */
export function addressedLine(
  message: RoomMessage,
  names: ReadonlyMap<string, RoomMember>,
): string | null {
  const ids = message.addressed ?? [];
  if (!ids.length) return null;
  const all = [...names.values()];
  const typed = new Set(mentioned(message.text, all));
  const silent = ids.filter((id) => !typed.has(id));
  if (!silent.length) return null;
  const to = silent.map((id) => `@${names.get(id)?.nickname ?? tr("rooms.model.aBot")}`).join(" ");
  return tr("rooms.model.addressedTo", { to });
}

/** Drop the `@partial` the caret is in (the bot was picked into To instead). */
export function dropMention(text: string, caret: number): { text: string; caret: number } {
  const at = mentionAt(text, caret);
  if (!at) return { text, caret };
  const next = text.slice(0, at.start) + text.slice(caret).replace(/^ /, "");
  return { text: next, caret: at.start };
}

/** The `@partial` the caret is in, or null. `start` is the index of the `@`. */
export function mentionAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const m = /(^|[^\p{L}\p{N}_@])@([A-Za-z0-9_-]*)$/u.exec(before);
  if (!m) return null;
  return { start: before.length - m[2].length - 1, query: m[2].toLowerCase() };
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
