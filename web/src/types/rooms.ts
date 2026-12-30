/** Rooms (#2527 P1): the shapes `/api/rooms` answers with (`rooms.py`). */

import type { Reads } from "../components/chat/receipt";

export type AnswersTo = "everyone" | "only_me";

/** A paired instance's access to a room hosted here (#2594), as `rooms_fed.public` says it NOW;
 *  `{state: "unknown"}` when the federation store could not be read. */
export interface RoomAccess {
  state: "live" | "revoked" | "expired" | "left" | "unknown";
  grant_id?: string;
  expires_at?: number;
  ended_at?: number | null;
  end_reason?: string | null;
  /** How many of its own bots the member may bring (#2597): 0, 1 or 3. */
  bots?: number;
}

export interface RoomMember {
  id: string;
  /** `peer_bot` (#2597): a paired instance's own bot. It runs on its owner's instance; here
   *  it has no session, engine or folder, only its nickname, who it answers and `owner`. */
  kind: "operator" | "bot" | "peer" | "peer_bot" | "visitor";
  /** `visitor` (#2527 P5): someone on a public link, under the name they gave (self-chosen, not
   *  an identity; the server adds " (2)" when it collides). */
  nickname: string;
  joined: number;
  left: number | null;
  /** Bots only. `session_key` is null until its session exists: it can't be addressed yet. */
  engine?: string;
  cwd?: string;
  session_key?: string | null;
  answers_to?: AnswersTo;
  specialist?: { id: string; version: number; title: string } | null;
  /** Whether the bot's session runs tools without asking (#2527): what the session says now;
   *  `null` when it could not be read; the owner's recorded choice while it has no session. */
  skip_approvals?: boolean | null;
  /** People on paired instances (#2594): which instance, the grant that decides what it may do,
   *  the first message it reads, its access now, the name this instance gave it, and whether it
   *  read the room within the last minute. */
  peer_id?: string;
  grant_id?: string;
  read_from?: number;
  access?: RoomAccess;
  peer_name?: string | null;
  here?: boolean;
  /** `peer_bot` only: the `peer` member whose bot it is. */
  owner?: string;
  /** A bot of this instance (#2605): its owner's guardrails, sent with each of its turns. */
  guardrails?: string;
}

export type DispatchState =
  | "pending"
  | "sent"
  | "queued"
  | "not_sent"
  | "uncertain"
  | "answered"
  | "failed"
  | "interrupted";

/** One message on its way to one bot. */
export interface RoomDispatch {
  id: string;
  seq: number;
  target: string;
  state: DispatchState;
  /** `not_sent` only: the bot's session holds the refused turn (Send again takes its successor). */
  recorded: boolean;
  turn_state: string | null;
  reason: string | null;
  reply_seq: number | null;
  created: number;
  updated: number;
  /** The operation id in use: the turn this message is in the bot's session (#2547). */
  attempt?: string;
  /** The turn that carries the message NOW: the attempt, unless the session moved it into
   *  another turn (Send now). What the room shows of the bot's work is this turn's. */
  turn?: string;
}

/** A file a message carries: its upload name and the name people see. */
export interface RoomFile {
  stored: string;
  name: string;
}

export interface RoomMessage {
  seq: number;
  author: string;
  text: string;
  ts: number;
  /** The dispatch this message answers (a bot's reply), else null. */
  dispatch: string | null;
  /** The bots it was addressed to (member ids, To first, then mentions); null on a message
   *  from before the To row and on a bot's reply (#2547). */
  addressed?: string[] | null;
  attachments?: RoomFile[];
  /** A bot's answer: the commands and tools its turn ran (`more`: the session listed only its
   *  newest ones); null when there were none or it is not known. `background`: the session
   *  reported background work still running when the answer was read. */
  tools?: { count: number; more: boolean; background?: boolean } | null;
}

export interface Room {
  id: string;
  title: string;
  created: number;
  archived: number | null;
  last_seq: number;
  last_message: number | null;
  members: RoomMember[];
  /** The room's guardrails (#2605): every bot in it reads them with each turn. "" = none. */
  guardrails?: string;
  /** Always send now: a message to a busy bot goes ahead of its running turn's end, whoever in
   *  the room wrote it. */
  send_now?: boolean;
  /** The answer to switching it off: messages handed over before, which may still go in now. */
  on_the_way?: number;
  /** `GET /api/rooms/{id}` only: the tag of who is in the room as this answer shows it. */
  roster?: string;
  /** `GET /api/rooms/{id}` only: the dispatches that are not finished. */
  dispatches?: RoomDispatch[];
}

export interface RoomList {
  rooms: Room[];
}

export interface RoomPage {
  messages: RoomMessage[];
  dispatches: RoomDispatch[];
  last_seq: number;
  more_before: boolean;
  open: RoomDispatch[];
  /** Who has read how far (#2866); only when it is not the block asked with (`reads=`). */
  reads?: Reads;
  /** The room's roster tag; only when it is not the one asked with (`roster=`). */
  roster?: string;
}

export interface RoomPosted {
  message: RoomMessage;
  dispatches: RoomDispatch[];
}

export interface AddBotBody {
  operation_id: string;
  nickname: string;
  cwd: string;
  answers_to: AnswersTo;
  engine?: string;
  specialist?: { id: string; version: number };
  /** The owner's choice (#2527); sent only when chosen. */
  skip_approvals?: true;
  /** Its own guardrails (#2605); sent only when written. */
  guardrails?: string;
}

/** `GET /api/rooms/{id}/peers`: who Invite a peer offers. */
export interface RoomPeerCandidates {
  peers: { peer_id: string; name: string; in_room: boolean }[];
  /** The room's messages so far: what "also share the earlier messages" would show. */
  earlier_messages: number;
  expires_in_choices: number[];
  default_expires_in: number;
  /** How many of their own bots an invite may let them bring (#2597); absent on older builds. */
  bots_choices?: number[];
}

// ── Rooms a paired instance invited this one into (#2594): `/api/federation/remote-rooms` ──

export interface RemoteRoomRow {
  peer_id: string;
  peer_name: string;
  room_id: string;
  title: string;
  /** This operator's name in that room. */
  nick: string;
  expires_at: number;
  seen_at: number;
  /** Whether the host is connected now; null when federation is off here. */
  connected: boolean | null;
}

export type RemoteDispatchState = "working" | "queued" | "answered" | "not_sent" | "failed";

export interface RemoteRoomMessage {
  seq: number;
  ts: number;
  author: { kind: "host" | "peer" | "bot"; name: string | null; mine: boolean };
  text: string;
  /** Bot handles it was addressed to. */
  to: string[];
  /** File names only: the bytes stay on the host. */
  files: string[];
  reply: boolean;
}

export interface RemoteRoomDispatch {
  seq: number;
  bot: string;
  state: RemoteDispatchState;
  reply_seq: number | null;
  mark: number;
}

export interface RemoteRoomMember {
  handle: string;
  kind: "host" | "peer" | "bot";
  name?: string;
  mine?: boolean;
  here?: boolean;
  answers_everyone?: boolean;
  ready?: boolean;
  working?: boolean;
  specialist?: string;
}

interface RemoteRoomRead {
  title: string;
  read_from: number;
  last_seq: number;
  messages: RemoteRoomMessage[];
  /** Messages the host could not show (a page it withheld); the cursor moved past them. */
  withheld: number;
  dispatches: RemoteRoomDispatch[];
  members: RemoteRoomMember[];
}

export interface RemoteRoomEvents extends RemoteRoomRead {
  next_after: number;
  more: boolean;
  next_since: number;
  more_dispatches: boolean;
  expires_at?: number;
  /** Who has read how far (#2866): only when it changed, and only from a host that knows. */
  reads?: Reads;
}

export interface RemoteRoomHistory extends RemoteRoomRead {
  next_before: number;
  more_before: boolean;
}

// ── This operator's own bots in a room a paired instance hosts (#2597): they run HERE ──

export type PeerBotTurnState =
  | "pending"
  | "sent"
  | "queued"
  | "uncertain"
  | "answered"
  | "not_sent"
  | "failed"
  | "interrupted";

export interface PeerBot {
  id: string;
  peer_id: string;
  room_id: string;
  nickname: string;
  engine: string;
  cwd: string;
  specialist: { id: string; version: number; title: string } | null;
  answers_to: AnswersTo;
  /** The bot's member handle in the host's room; null until the host took it. */
  handle: string | null;
  /** Its session on this instance; null until it exists. */
  session_key: string | null;
  joined: number;
  left: number | null;
  /** Whether the host has the bot as this instance has it now. */
  synced: boolean;
  /** Its guardrails (#2605): kept on this instance, never sent to the host. */
  guardrails?: string;
}

/** What became of one message the host handed one of these bots. */
export interface PeerBotTurn {
  dispatch: string;
  bot: string;
  state: PeerBotTurnState;
  reason: string | null;
  /** What this instance reported to the host; `refused`: the answer was NOT posted in the room
   *  (it stays in the bot's session). */
  reported: string | null;
  turn: string | null;
  created: number;
  updated: number;
}

export interface PeerBotsRead {
  /** How many bots the host lets this operator bring; null when it could not be asked now. */
  allowed: 0 | 1 | 3 | null;
  /** The host's build doesn't take bots yet. */
  host_needs_update: boolean;
  bots: PeerBot[];
  turns: PeerBotTurn[];
}

export interface AddPeerBotBody {
  operation_id: string;
  nickname: string;
  cwd: string;
  answers_to: AnswersTo;
  engine?: string;
  specialist?: { id: string; version: number };
  /** Its guardrails (#2605); kept here, never sent to the host. */
  guardrails?: string;
}
