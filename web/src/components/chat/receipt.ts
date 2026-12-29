/** Message receipts (#2866): the closed set of symbols a sent message can carry, and one adapter
 *  per place that knows a message's state. Pure and free of app imports: the public share bundle
 *  uses it too. A state nobody knows reads "unknown", never as a tick. */

/** `pending` on its way or held in this browser · `sent` the server has it · `delivered` the
 *  agent (or, in a room, some of its readers) has it · `read` the agent picked it up (or everyone
 *  has read it) · `failed` not sent · `unknown` not confirmed. */
export type ReceiptState = "pending" | "sent" | "delivered" | "read" | "failed" | "unknown";

/** A message in an API session's conversation, by its turn. `waiting`: the agent is running a
 *  turn of its own first (#1475), so it has the message and has not started on it. `failed` and
 *  `interrupted` say how a turn ended, not whether it began: only something the agent did or said
 *  proves that. */
export function turnReceipt(
  turn: {
    state: string;
    reply?: string | null;
    tools?: readonly unknown[];
    not_sent?: unknown;
  },
  waiting = false,
): ReceiptState {
  if (turn.not_sent) return "failed";
  switch (turn.state) {
    case "queued":
    case "delivering":
      return "sent";
    case "delivered":
      return "delivered";
    case "running":
    case "awaiting_approval":
      return waiting ? "delivered" : "read";
    case "completed":
      return "read";
    case "failed":
    case "interrupted":
      return turn.reply || turn.tools?.length ? "read" : "sent";
    default:
      return "unknown";
  }
}

/** A message to an HTTP chat agent (#853). Its turn is stored before the endpoint is asked, so
 *  "pending" proves nothing: only a tool call, a proposed edit, a decision it waits for or a
 *  finished reply shows that the endpoint has read it. */
export function chatReceipt(turn: {
  status: string;
  reply?: string | null;
  tools?: readonly unknown[];
  proposals?: readonly unknown[];
}): ReceiptState {
  switch (turn.status) {
    case "awaiting_approval":
    case "done":
      return "read";
    case "pending":
    case "failed":
      return turn.reply || turn.tools?.length || turn.proposals?.length ? "read" : "sent";
    default:
      return "unknown";
  }
}

/** A message still in this browser's outbox (#1465). */
export function outboxReceipt(entry: { phase: string; recorded: boolean }): ReceiptState {
  switch (entry.phase) {
    case "waiting":
      return "pending";
    case "sending":
      return entry.recorded ? "sent" : "pending";
    case "refused":
      return "failed";
    default:
      return "unknown";
  }
}

/** A message sent to a session another instance shares, by the owner's answer (#2057). */
export function remoteReceipt(delivery: string): ReceiptState {
  switch (delivery) {
    case "sending":
      return "pending";
    case "sent":
    case "queued":
      return "sent";
    case "not_sent":
      return "failed";
    default:
      return "unknown";
  }
}

/** The dispatch states that prove a bot took the message up: its turn began. A turn that failed
 *  or was stopped may never have, so neither counts. */
const TAKEN_UP = new Set(["sent", "working", "answered"]);

/** A person who can read a conversation, and how far they have (`rooms.readers`). */
export interface Reader {
  id: string;
  kind: string;
  /** Null for the host as a paired instance hears of them: the page has its own name for them. */
  name: string | null;
  /** The newest message they have seen; 0 nothing yet; null: their build can't tell. */
  seq: number | null;
  /** When that last moved (epoch seconds). */
  at: number | null;
  /** The first message they may read. */
  from: number;
  left: boolean;
}

/** What a poll says about reading: only when `tag` is not the one it was asked with. */
export interface Reads {
  tag: string;
  people: Reader[];
  /** Readers beyond the names listed. */
  more: number;
}

const hasRead = (r: Reader, seq: number) => r.seq !== null && r.seq >= seq;
/** Who "everyone" waits for: the people in it now who may read this message. A visitor on a
 *  public link is listed when they read, but nobody waits for one. */
const counts = (r: Reader, seq: number) => !r.left && r.kind !== "visitor" && r.from <= seq;

/** A stored room message, by who has read it: the people, and the bots it addressed (a bot has
 *  once its turn began). A bot that did not get it is said on that bot's own line: the message
 *  itself is in the room either way, so it never reads "failed". `people` null: nothing is known
 *  about their reading; `others` then says whether there are any, which rules out "read". */
export function roomReceipt(
  bots: readonly string[],
  others: boolean,
  seq = 0,
  people: readonly Reader[] | null = null,
): ReceiptState {
  const taken = bots.filter((s) => TAKEN_UP.has(s)).length;
  const read = people?.some((r) => hasRead(r, seq)) ?? false;
  if (taken === 0 && !read) return "sent";
  const waitFor = people?.filter((r) => counts(r, seq)) ?? [];
  const everyone =
    taken === bots.length &&
    (people ? waitFor.every((r) => hasRead(r, seq)) : !others) &&
    waitFor.length + bots.length > 0;
  return everyone ? "read" : "delivered";
}

/** What a visitor's poll adds to `Reads`: their newest messages' bots. */
export interface VisitorBots {
  bots: { seq: number; started: number; of: number }[];
  /** Below this message it is not known. */
  bots_from: number;
}

/** A visitor's own message in a room (#2866): they hear of the host's reading and how many of the
 *  bots they addressed took it up, never of anyone else's. `peers`: people they can't hear about
 *  are in the room, so it never says "everyone" then. */
export function visitorReceipt(
  seq: number,
  reads: (Reads & VisitorBots) | null,
  peers: boolean,
): ReceiptState {
  if (!reads) return "sent";
  const mine = reads.bots.find((b) => b.seq === seq);
  const bots = Array.from({ length: mine?.of ?? 0 }, (_, i) =>
    i < (mine?.started ?? 0) ? "sent" : "pending",
  );
  const state = roomReceipt(bots, true, seq, reads.people);
  return state === "read" && (peers || (!mine && seq < reads.bots_from)) ? "delivered" : state;
}

/** The readers of a message in a shared session (#2866): everyone but who wrote it. A turn without
 *  an author is the owner's. */
export function otherReaders(
  people: readonly Reader[],
  author: { via?: string; name?: string | null } | null | undefined,
): Reader[] {
  const wrote = author?.via === "peer" ? "peer" : author?.via === "public_link" ? "visitor" : "host";
  return people.filter((r) => r.kind !== wrote || (wrote !== "host" && r.name !== author?.name));
}

/** One line of a message's reader list. */
export interface ReaderRow {
  key: string;
  name: string;
  bot: boolean;
  state: ReceiptState;
  /** `read` with a time when it is known, `none` not yet, `unknown` can't tell, `left`, or a
   *  bot's own dispatch state. */
  note: string;
  at: number | null;
}

/** The lines of a message's reader list: the people who may read it, then its bots. */
export function readerRows(
  seq: number,
  people: readonly Reader[],
  bots: readonly { key: string; name: string; state: string }[],
  nameOf: (r: Reader) => string,
): ReaderRow[] {
  const rows: ReaderRow[] = [];
  for (const r of people) {
    const read = hasRead(r, seq);
    if (r.from > seq || (r.left && !read) || (r.kind === "visitor" && !read)) continue;
    rows.push({
      key: r.id,
      name: nameOf(r),
      bot: false,
      state: read ? "read" : r.seq === null ? "unknown" : "sent",
      note: r.left ? "left" : read ? "read" : r.seq === null ? "unknown" : "none",
      // Only the last message they saw has a time of its own; an older one was read by then.
      at: read && r.seq === seq ? r.at : null,
    });
  }
  for (const b of bots) {
    rows.push({
      key: b.key,
      name: b.name,
      bot: true,
      state: TAKEN_UP.has(b.state) ? "read" : b.state === "uncertain" ? "unknown" : "sent",
      note: b.state,
      at: null,
    });
  }
  return rows;
}
