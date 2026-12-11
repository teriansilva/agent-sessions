/** Rooms (#2527 P1): the shapes `/api/rooms` answers with (`rooms.py`). */

export type AnswersTo = "everyone" | "only_me";

export interface RoomMember {
  id: string;
  kind: "operator" | "bot";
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
}
