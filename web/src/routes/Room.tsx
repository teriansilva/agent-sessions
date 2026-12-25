/** One room (#2527 P1, mockup board 7): the transcript, who is in it, and the composer.
 *
 *  A message that addresses a bot shows what became of it under the message (sending, working,
 *  queued, not sent, uncertain) until the bot's answer arrives as its own message. Nothing is
 *  sent twice by this page: Send again and Check again are the server's two operations.
 *
 *  The page polls for messages after the last one a poll handed it, page by page, so a backlog
 *  is drained and never skipped. An unfinished message the server no longer lists as unfinished
 *  is read again where it stands, whatever page it is on.
 *
 *  Everything here belongs to ONE room: the view is keyed by the room's id, so another room
 *  starts empty, and a read or a change that finishes after its room left the screen is dropped. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";

import { ApiError, api } from "../lib/api";
import { ROOMS_PATH, ROOM_ID_RE } from "../lib/routes";
import { sessionPathFromKey } from "../lib/format";
import { useT } from "../lib/i18n/useT";
import { useEngineRoster } from "../app/engineRoster";
import type { AnswersTo, Room, RoomDispatch, RoomMember, RoomMessage } from "../types/rooms";
import { Loader } from "../components/hud/Loader";
import { Stamp } from "../components/hud/Meters";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { AddBot } from "../components/rooms/AddBot";
import { InvitePeerDialog } from "../components/rooms/InvitePeer";
import { RoomLinkDialog } from "../components/rooms/RoomLinkDialog";
import { BotBackground } from "../components/rooms/BotBackground";
import { OnIt } from "../components/rooms/OnIt";
import { MessageFoot, Receipt } from "../components/chat/Receipt";
import { roomReceipt } from "../components/chat/receipt";
import { BotTurn } from "../components/rooms/BotTurn";
import { PeopleList } from "../components/rooms/PeopleList";
import { RoomComposer } from "../components/rooms/RoomComposer";
import { QuestionDock } from "../components/structured/QuestionDock";
import { DecisionDock, QuestionDockTarget } from "../components/structured/questionDockContext";
import { useDecisionDock } from "../components/structured/useDecisionDock";
import { UploadImage } from "../components/templates/UploadImage";
import compose from "../components/terminal/Compose.module.css";
import { Markdown } from "../components/structured/Markdown";
import { Paperclip } from "lucide-react";
import { GuardrailsDialog, RoomTitleDialog } from "../components/rooms/RoomDialogs";
import {
  BOT_GUARDRAILS_HINT,
  DEFAULT_BOT_GUARDRAILS,
  DEFAULT_ROOM_GUARDRAILS,
  GUARDRAILS_TAKE_EFFECT,
  ROOM_GUARDRAILS_HINT,
  guardrailsGist,
} from "../lib/roomGuardrails";
import {
  addressable,
  addressedLine,
  bots,
  clock,
  dispatchLine,
  receiptWords,
  underWay,
  visitors,
  instanceOf,
  isOpen,
  isPicture,
  backgroundCandidates,
  backgroundViews,
  liveViews,
  mergeDispatches,
  peers,
  mergeMessages,
  replaceAt,
  settled,
  toolsLine,
} from "../components/rooms/roomModel";
import page from "../components/artifacts/artifacts.module.css";
import styles from "../components/rooms/rooms.module.css";

const message = (e: unknown) =>
  e instanceof ApiError || e instanceof Error ? e.message : "The request failed. Try again.";

const POLL_MS = 3000;
/** Pages one poll drains before it lets the next poll go on (50 messages each). */
const DRAIN_MAX = 20;

const CONFIRM: Record<
  Confirm["kind"],
  { tag: string; title: (nick: string) => string; label: string; note: string }
> = {
  remove: {
    tag: "Remove bot",
    title: (nick) => `Remove @${nick} from this room?`,
    label: "Remove",
    note: "Its session stays in Sessions with its history. A message it is working on finishes; one it has not started is not sent.",
  },
  removePeerBot: {
    tag: "Remove bot",
    title: (nick) => `Remove @${nick} from this room?`,
    label: "Remove",
    note: "It runs on its owner's BattleLab: its session stays there, with its history. A message it has not answered yet gets no answer here.",
  },
  skip: {
    tag: "Skip approvals",
    title: (nick) => `Let @${nick} use tools without asking?`,
    label: "Skip approvals",
    note: "It will run commands and change files in its folder without asking you first, with your login. What it is doing now is stopped; its next message continues the conversation. This cannot be turned off again: to make it ask, remove the bot and add it again.",
  },
  archive: {
    tag: "Archive room",
    title: () => "Archive this room?",
    label: "Archive",
    note: "The room becomes read-only and messages waiting for a bot are not sent. You can restore it.",
  },
  end: {
    tag: "End access",
    title: (nick) => `End ${nick}'s access to this room?`,
    label: "End access",
    note: "They stop reading the room at once and can't write in it. What they wrote stays. A message of theirs a bot has not started is not sent.",
  },
  delete: {
    tag: "Delete room",
    title: () => "Delete this room and its messages?",
    label: "Delete",
    note: "The messages are gone for good. The bots' sessions are not touched.",
  },
};

type Confirm =
  | { kind: "remove"; member: RoomMember; returnTo: HTMLElement | null }
  | { kind: "removePeerBot"; member: RoomMember; returnTo: HTMLElement | null }
  | { kind: "skip"; member: RoomMember; returnTo: HTMLElement | null }
  | { kind: "end"; member: RoomMember; returnTo: HTMLElement | null }
  | { kind: "archive"; returnTo: HTMLElement | null }
  | { kind: "delete"; returnTo: HTMLElement | null };

export default function RoomView() {
  const { roomId = "" } = useParams();
  // Keyed by the room: its transcript, cursor, draft and errors never carry into another room.
  return <RoomBody key={roomId} roomId={roomId} />;
}

function RoomBody({ roomId }: { roomId: string }) {
  const t = useT();
  const navigate = useNavigate();
  const valid = ROOM_ID_RE.test(roomId);
  useEngineRoster(); // re-render when the roster loads: it says which agents can skip approvals

  const [room, setRoom] = useState<Room | null>(null);
  const [missing, setMissing] = useState(false);
  const [messages, setMessages] = useState<RoomMessage[]>([]);
  const [dispatches, setDispatches] = useState<Record<string, RoomDispatch>>({});
  const [moreBefore, setMoreBefore] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [adding, setAdding] = useState<{ returnTo: HTMLElement | null } | null>(null);
  // The guardrails editor (#2605): the room's (no member) or one bot's.
  const [guarding, setGuarding] = useState<{
    member: RoomMember | null;
    returnTo: HTMLElement | null;
  } | null>(null);
  const [inviting, setInviting] = useState<{ returnTo: HTMLElement | null } | null>(null);
  // Public link… (#2527 P5): the room's links dialog.
  const [linking, setLinking] = useState<{ returnTo: HTMLElement | null } | null>(null);
  const [renaming, setRenaming] = useState<{ returnTo: HTMLElement | null } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState(false);
  const [acting, setActing] = useState<string | null>(null);

  const endRef = useRef<HTMLDivElement>(null);
  // The room's decision dock (#2668 P2): the bot turns' requests portal into it.
  const roomDock = useDecisionDock();
  const [roomDockEl, setRoomDockEl] = useState<HTMLDivElement | null>(null);
  /** The last message a poll (or the first read) handed over, in order: the poll's cursor. A
   *  message this page posted does not move it, or the ones in between would never be read. */
  const cursor = useRef(0);
  const loaded = useRef(false);
  const polling = useRef(false);
  const settling = useRef(new Set<number>());
  const known = useRef<Record<string, RoomDispatch>>({});
  const shown = useRef<RoomMessage[]>([]);
  /** False once this room left the screen: what finishes later is not applied. */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const putMessages = useCallback((more: readonly RoomMessage[]) => {
    shown.current = mergeMessages(shown.current, more);
    setMessages(shown.current);
  }, []);
  const putDispatches = useCallback(
    (next: (have: Record<string, RoomDispatch>) => Record<string, RoomDispatch>) => {
      known.current = next(known.current);
      setDispatches(known.current);
    },
    [],
  );

  const fail = useCallback((e: unknown) => {
    if (!alive.current) return;
    if (e instanceof ApiError && e.status === 404) setMissing(true);
    else setError(message(e));
  }, []);

  const loadRoom = useCallback(
    () =>
      api.room(roomId).then((next) => {
        if (!alive.current) return;
        setRoom(next);
        putDispatches((have) => mergeDispatches(have, next.dispatches ?? []));
      }, fail),
    [roomId, fail, putDispatches],
  );

  /** The newest page. The first read also sets the poll's cursor to the page's last message. */
  const loadNewest = useCallback(
    () =>
      api.roomMessages(roomId).then((p) => {
        if (!alive.current) return;
        putMessages(p.messages);
        putDispatches((have) => mergeDispatches(have, [...p.dispatches, ...p.open]));
        setMoreBefore(p.more_before);
        if (!loaded.current) {
          loaded.current = true;
          cursor.current = p.messages[p.messages.length - 1]?.seq ?? 0;
        }
        setError("");
      }, fail),
    [roomId, fail, putMessages, putDispatches],
  );

  /** A message we show as unfinished that the server no longer lists as unfinished has ended
   *  (answered, failed, stopped, or its bot left): read that one message's dispatches again,
   *  whatever page it is on. */
  const settle = useCallback(
    (open: readonly RoomDispatch[]) => {
      for (const seq of new Set(settled(known.current, open).map((d) => d.seq))) {
        if (settling.current.has(seq)) continue;
        settling.current.add(seq);
        void api
          .roomMessages(roomId, { before: seq + 1, limit: 1 })
          .then(
            (p) => {
              if (!alive.current) return;
              const rows = p.messages[0]?.seq === seq ? p.dispatches : [];
              putDispatches((have) => replaceAt(have, seq, rows));
            },
            () => undefined, // the next poll asks again
          )
          .finally(() => settling.current.delete(seq));
      }
    },
    [roomId, putDispatches],
  );

  useEffect(() => {
    if (!valid) return;
    void loadRoom();
    void loadNewest();
  }, [valid, loadRoom, loadNewest]);

  useEffect(() => {
    if (!valid || missing) return;
    const tick = async () => {
      if (document.hidden || polling.current) return;
      polling.current = true;
      try {
        if (!loaded.current) {
          await loadNewest(); // the first read failed: it is the poll's job until it works
          return;
        }
        for (let n = 0; n < DRAIN_MAX; n++) {
          const p = await api.roomMessages(roomId, { after: cursor.current });
          if (!alive.current) return;
          putMessages(p.messages);
          putDispatches((have) => mergeDispatches(have, [...p.dispatches, ...p.open]));
          const last = p.messages[p.messages.length - 1]?.seq;
          // Only as far as the messages actually handed over; `last_seq` is the room's newest.
          if (last !== undefined) cursor.current = Math.max(cursor.current, last);
          settle(p.open);
          if (last === undefined || last >= p.last_seq) break;
        }
      } catch {
        // a failed poll is retried by the next one
      } finally {
        polling.current = false;
      }
    };
    const run = () => void tick();
    const timer = window.setInterval(run, POLL_MS);
    document.addEventListener("visibilitychange", run);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", run);
    };
  }, [valid, missing, roomId, loadNewest, putMessages, putDispatches, settle]);

  // Follow the conversation: a new message scrolls into view.
  const count = messages.length;
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [count]);

  // Nothing says yet whether other people read a message, so it can't say "everyone" (#2866 P2).
  const others = peers(room).length + visitors(room).length > 0;
  const names = useMemo(() => {
    const by = new Map<string, RoomMember>();
    for (const m of room?.members ?? []) by.set(m.id, m);
    return by;
  }, [room]);
  const open = useMemo(() => Object.values(dispatches).filter(isOpen), [dispatches]);
  const bySeq = useMemo(() => {
    const by = new Map<number, RoomDispatch[]>();
    for (const d of Object.values(dispatches)) {
      const list = by.get(d.seq) ?? [];
      list.push(d);
      by.set(d.seq, list);
    }
    return by;
  }, [dispatches]);

  // A bot's turn is read live only while the room is on screen: a hidden tab reads nothing.
  const [hidden, setHidden] = useState(() => document.hidden);
  useEffect(() => {
    const seen = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", seen);
    return () => document.removeEventListener("visibilitychange", seen);
  }, []);
  const live = useMemo(
    () => (hidden ? new Map<string, { key: string; turn: string }>() : liveViews(open, names)),
    [hidden, open, names],
  );

  // Background work that outlived an answer (#2547): watched per bot (its newest answer only),
  // in the session slots live turns leave free, until a read reports none. Nothing while hidden.
  const [released, setReleased] = useState<ReadonlySet<number>>(() => new Set());
  const release = useCallback(
    (seq: number) => setReleased((have) => (have.has(seq) ? have : new Set(have).add(seq))),
    [],
  );
  const background = useMemo(
    () =>
      hidden || room?.archived
        ? { watched: new Map<number, string>(), waiting: new Set<number>() }
        : backgroundViews(backgroundCandidates(messages, names, open, released), live),
    [hidden, room?.archived, messages, names, open, released, live],
  );

  const archived = !!room?.archived;
  const canAddress = addressable(room);

  /** A message this page posted: shown at once. The poll's cursor stays where it is, so what
   *  others wrote meanwhile is still read (and this message arrives again, merged by number). */
  const posted = useCallback(
    (out: { message: RoomMessage; dispatches: RoomDispatch[] }) => {
      if (!alive.current) return;
      setError("");
      putMessages([out.message]);
      putDispatches((have) => mergeDispatches(have, out.dispatches));
    },
    [putMessages, putDispatches],
  );

  const act = async (d: RoomDispatch, what: "send-again" | "check") => {
    setActing(d.id);
    setError("");
    try {
      const next =
        what === "send-again"
          ? await api.roomSendAgain(roomId, d.id)
          : await api.roomCheckAgain(roomId, d.id);
      if (!alive.current) return;
      putDispatches((have) => mergeDispatches(have, [next]));
      if (what === "check" && next.state === "uncertain")
        setStatus("Still unknown: the bot's session could not say. Open its session to look.");
    } catch (e) {
      fail(e);
    } finally {
      setActing(null);
    }
  };

  const loadOlder = async () => {
    const first = messages[0]?.seq;
    if (!first) return;
    try {
      const p = await api.roomMessages(roomId, { before: first });
      if (!alive.current) return;
      putMessages(p.messages);
      putDispatches((have) => mergeDispatches(have, p.dispatches));
      setMoreBefore(p.more_before);
    } catch (e) {
      fail(e);
    }
  };

  const setAnswers = async (member: RoomMember, answers_to: AnswersTo) => {
    try {
      await api.patchRoomBot(roomId, member.id, { answers_to });
      await loadRoom();
    } catch (e) {
      fail(e);
    }
  };

  const setPeerBots = async (member: RoomMember, n: number) => {
    try {
      await api.setRoomPeerBots(roomId, member.grant_id ?? "", n);
      const here = (room?.members ?? []).filter(
        (m) => m.kind === "peer_bot" && m.left === null && m.owner === member.id,
      ).length;
      setStatus(
        n === 0
          ? `${member.nickname} may bring no bots now.${here ? " Bots already here stay; new ones are refused." : ""}`
          : `${member.nickname} may bring up to ${n} ${n === 1 ? "bot" : "bots"} now.${here > n ? " Bots already here stay; new ones are refused." : ""}`,
      );
      await loadRoom();
    } catch (e) {
      fail(e);
    }
  };

  const confirmed = async () => {
    if (!confirm) return;
    setBusy(true);
    try {
      if (confirm.kind === "removePeerBot") {
        await api.removeRoomBot(roomId, confirm.member.id);
        setStatus(`@${confirm.member.nickname} left the room.`);
        await loadRoom();
        await loadNewest();
      } else if (confirm.kind === "remove") {
        await api.removeRoomBot(roomId, confirm.member.id);
        setStatus(`@${confirm.member.nickname} left the room. Its session is still in Sessions.`);
        await loadRoom();
        await loadNewest();
      } else if (confirm.kind === "skip") {
        await api.patchRoomBot(roomId, confirm.member.id, { skip_approvals: true });
        setStatus(`@${confirm.member.nickname} skips approvals now.`);
        await loadRoom();
      } else if (confirm.kind === "end") {
        await api.endRoomPeer(roomId, confirm.member.grant_id ?? "");
        setStatus(`${confirm.member.nickname}'s access ended. What they wrote stays.`);
        await loadRoom();
      } else if (confirm.kind === "archive") {
        setRoom(await api.patchRoom(roomId, { archived: true }));
        setStatus("Archived. The room is read-only now.");
        void loadRoom(); // the room as GET says it: what each bot's session says about approvals
      } else {
        await api.deleteRoom(roomId);
        if (alive.current) navigate(ROOMS_PATH);
        return;
      }
      setConfirm(null);
    } catch (e) {
      setConfirm(null);
      fail(e);
    } finally {
      setBusy(false);
    }
  };

  if (!valid || missing) {
    return (
      <div className={page.page} data-testid="room-missing">
        <div className={page.wrap}>
          <h1 className={page.h1}>No such room</h1>
          <p className={page.note}>It may have been deleted.</p>
          <div className={page.btnRow}>
            <Link className={page.ghost} to={ROOMS_PATH}>
              All rooms
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.roomPage} data-testid="room-page">
      <header className={styles.head}>
        <div className={styles.headText}>
          <p className={page.kicker}>
            <span className="nj-notch" aria-hidden="true" />
            <Link to={ROOMS_PATH}>Rooms</Link> <span aria-hidden="true">//</span>{" "}
            <b>
              {archived ? "Archived" : "Hosted here"}
              {!archived && room && peers(room).length > 0
                ? ` · shared with ${peers(room).length === 1 ? "1 instance" : `${peers(room).length} instances`}`
                : ""}
            </b>
          </p>
          <h1 className={page.h1}>{room?.title ?? "Room"}</h1>
        </div>
        {room && (
          <div className={styles.headActions}>
            {!archived && (
              <button
                type="button"
                className={page.ghost}
                onClick={(e) => setRenaming({ returnTo: e.currentTarget })}
              >
                Rename
              </button>
            )}
            {archived ? (
              <>
                <button
                  type="button"
                  className={page.ghost}
                  onClick={() =>
                    void api.patchRoom(roomId, { archived: false }).then((r) => {
                      setRoom(r);
                      setStatus("Restored.");
                      void loadRoom();
                    }, fail)
                  }
                >
                  Restore
                </button>
                <button
                  type="button"
                  className={page.dangerBtn}
                  onClick={(e) => setConfirm({ kind: "delete", returnTo: e.currentTarget })}
                >
                  Delete
                </button>
              </>
            ) : (
              <button
                type="button"
                className={page.ghost}
                onClick={(e) => setConfirm({ kind: "archive", returnTo: e.currentTarget })}
              >
                Archive
              </button>
            )}
          </div>
        )}
      </header>
      {error && (
        <p className={`${page.error} ${styles.banner}`} role="alert">
          {error}
        </p>
      )}
      <p className={`${page.status} ${styles.banner}`} role="status">
        {status}
      </p>
      {room === null ? (
        <Loader kind="acquire" label="Acquiring the room" testId="room-loading" />
      ) : (
        <div className={styles.room}>
          <section className={styles.talk} aria-label="Conversation">
            {/* ONE decision dock for the room (#2668 P2): every bot turn's request lands in it,
                above the composer, so a request never scrolls away with the conversation. */}
            <DecisionDock.Provider value={roomDock}>
            <QuestionDockTarget.Provider value={roomDockEl}>
            <div className={styles.msgs} data-testid="room-messages">
              {moreBefore && (
                <button type="button" className={page.ghost} onClick={() => void loadOlder()}>
                  Show earlier messages
                </button>
              )}
              {messages.length === 0 && (
                <div className={styles.empty} data-testid="room-empty">
                  <b>{bots(room).length === 0 ? "Nobody else is here yet" : "Nothing said yet"}</b>
                  <span>
                    {bots(room).length === 0
                      ? "Add a bot, or just write: a room works for notes alone too."
                      : "Pick who it goes to above the box, or type @ and a nickname."}
                  </span>
                </div>
              )}
              {messages.map((m) => {
                const author = names.get(m.author);
                const isVisitor = author?.kind === "peer_bot";
                const isBot = author?.kind === "bot" || isVisitor;
                const isPeer = author?.kind === "peer";
                const isGuest = author?.kind === "visitor";
                const mine = author?.kind === "operator";
                const asked = bySeq.get(m.seq) ?? [];
                const receipt = roomReceipt(asked.map((d) => d.state), others);
                const sentTo = addressedLine(m, names);
                const ran = toolsLine(m);
                // A paired instance's bot answered on its owner's instance (#2597).
                const did = isVisitor
                  ? `Answered on ${instanceOf(author, room)}${ran ? ` · ${ran}` : ""}`
                  : ran;
                const session = author?.session_key ? sessionPathFromKey(author.session_key) : null;
                return (
                  <article
                    key={m.seq}
                    className={`${styles.msg}${isBot ? ` ${styles.bot}` : ""}`}
                    data-seq={m.seq}
                  >
                    <p className={styles.who}>
                      <b>{author?.nickname ?? "Someone"}</b>
                      {isVisitor ? (
                        <Stamp>{author?.left ? "Bot · left" : instanceOf(author, room)}</Stamp>
                      ) : (
                        isBot && <Stamp>{author?.left ? "Bot · left" : "Bot · yours"}</Stamp>
                      )}
                      {isPeer && <Stamp>{author?.left ? "Peer · left" : "Peer"}</Stamp>}
                      {isGuest && <Stamp>Visitor · via link</Stamp>}
                      {!mine && (
                        <time dateTime={new Date(m.ts * 1000).toISOString()}>{clock(m.ts)}</time>
                      )}
                      {sentTo && <span className={styles.sentTo}>{sentTo}</span>}
                    </p>
                    {did && (
                      // What the bot ran for this answer: the count stays with the answer; the
                      // list itself is the session's history.
                      <p className={styles.did} data-testid="room-tools">
                        {did}
                        {session && (
                          <>
                            {" · "}
                            <Link to={session}>Open its session</Link>
                          </>
                        )}
                      </p>
                    )}
                    {m.text &&
                      (isBot ? (
                        // A bot answers in Markdown (#2527): the structured pane's safe renderer.
                        <div className={styles.txtMd} data-testid="room-bot-markdown">
                          <Markdown text={m.text} />
                        </div>
                      ) : (
                        <p className={styles.txt}>{m.text}</p>
                      ))}
                    {background.watched.has(m.seq) && (
                      <BotBackground
                        sessionKey={background.watched.get(m.seq)!}
                        onNone={() => release(m.seq)}
                      />
                    )}
                    {background.waiting.has(m.seq) && (
                      <p className={styles.did} data-testid="room-background-waiting">
                        Background work may still be running
                        {session && (
                          <>
                            {" · "}
                            <Link to={session}>Open its session</Link>
                          </>
                        )}
                      </p>
                    )}
                    {!!m.attachments?.length && (
                      <div className={styles.msgFiles} data-testid="room-files">
                        {m.attachments.map((f) =>
                          isPicture(f.name) ? (
                            // UploadImage's slot fills its parent: this box bounds one thumbnail.
                            <span key={f.stored} className={styles.msgImageBox}>
                              <UploadImage
                                path={f.stored}
                                alt={f.name}
                                className={styles.msgImage}
                                fallback={<span className={page.note}>{f.name}</span>}
                              />
                            </span>
                          ) : (
                            <span key={f.stored} className={compose.pill} title={f.name}>
                              <Paperclip size={14} aria-hidden />
                              <span className={compose.pn}>{f.name}</span>
                            </span>
                          ),
                        )}
                      </div>
                    )}
                    {mine && (
                      <MessageFoot>
                        <time dateTime={new Date(m.ts * 1000).toISOString()}>{clock(m.ts)}</time>
                        <Receipt
                          state={receipt}
                          label={receiptWords(t, receipt)}
                        />
                      </MessageFoot>
                    )}
                    {asked.map((d) => {
                      const target = names.get(d.target);
                      const nick = target?.nickname ?? "the bot";
                      // A paired instance's bot (#2597): its turn runs there; no Send again.
                      const line = dispatchLine(
                        d,
                        nick,
                        target?.kind === "peer_bot" ? instanceOf(target, room) : undefined,
                      );
                      if (!line) return null;
                      const to = target?.session_key
                        ? sessionPathFromKey(target.session_key)
                        : null;
                      return (
                        <div
                          key={d.id}
                          className={underWay(d) && !live.has(d.id) ? styles.onIt : styles.dispatch}
                          data-dispatch={d.state}
                        >
                          {underWay(d) && !live.has(d.id) ? (
                            <OnIt nick={nick} line={line} />
                          ) : (
                          <p className={styles.who}>
                            <b>{nick}</b>
                            {!live.has(d.id) && <Stamp tone={line.tone}>{line.label}</Stamp>}
                          </p>
                          )}
                          {/* The live view says what the bot is doing; the sentence would repeat it. */}
                          {!live.has(d.id) && !underWay(d) && <p className={styles.dtxt}>{line.text}</p>}
                          {live.has(d.id) && (
                            <BotTurn sessionKey={live.get(d.id)!.key} turn={live.get(d.id)!.turn} />
                          )}
                          <div className={styles.dacts}>
                            {line.action === "send-again" && !archived && (
                              <button
                                type="button"
                                className={styles.rowBtn}
                                disabled={acting === d.id}
                                onClick={() => void act(d, "send-again")}
                              >
                                Send again
                              </button>
                            )}
                            {line.action === "check" && (
                              <button
                                type="button"
                                className={styles.rowBtn}
                                disabled={acting === d.id}
                                onClick={() => void act(d, "check")}
                              >
                                Check again
                              </button>
                            )}
                            {to && (
                              <Link className={styles.rowBtn} to={to}>
                                Open its session
                              </Link>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </article>
                );
              })}
              <div ref={endRef} />
            </div>
            </QuestionDockTarget.Provider>
            </DecisionDock.Provider>
            <QuestionDock dock={roomDock} dockRef={setRoomDockEl} />
            {archived ? (
              <p className={`${page.note} ${styles.readOnly}`}>
                This room is archived. Restore it to write here again.
              </p>
            ) : (
              <RoomComposer
                roomId={roomId}
                canAddress={canAddress}
                onPosted={posted}
                onFail={fail}
                onRefused={() => void loadRoom()}
              />
            )}
          </section>
          <aside className={styles.side} aria-label="In this room">
            <PeopleList
              room={room}
              open={open}
              archived={archived}
              onAnswers={(m, answers_to) => void setAnswers(m, answers_to)}
              onSkip={(member, returnTo) => setConfirm({ kind: "skip", member, returnTo })}
              onRemove={(member, returnTo) =>
                setConfirm({
                  kind: member.kind === "peer_bot" ? "removePeerBot" : "remove",
                  member,
                  returnTo,
                })
              }
              onEndPeer={(member, returnTo) => setConfirm({ kind: "end", member, returnTo })}
              onPeerBots={(member, n) => void setPeerBots(member, n)}
              onGuardrails={(member, returnTo) => setGuarding({ member, returnTo })}
            />
            {!archived && (
              <div className={page.btnRow}>
                <button
                  type="button"
                  className={page.ghost}
                  onClick={(e) => setAdding({ returnTo: e.currentTarget })}
                  data-testid="room-add"
                >
                  Add a bot
                </button>
                <button
                  type="button"
                  className={page.ghost}
                  onClick={(e) => setInviting({ returnTo: e.currentTarget })}
                  data-testid="room-invite"
                >
                  Invite a peer…
                </button>
                <button
                  type="button"
                  className={page.ghost}
                  onClick={(e) => setLinking({ returnTo: e.currentTarget })}
                  data-testid="room-public-link"
                >
                  Public link…
                </button>
              </div>
            )}
            <section className={styles.guard} aria-label="Room guardrails" data-testid="room-guardrails">
              <h2 className={styles.peopleHead}>Room guardrails</h2>
              <p className={styles.guardText} data-testid="room-guardrails-gist">
                {room.guardrails
                  ? guardrailsGist(room.guardrails)
                  : "None. Every bot in the room would read them with each turn."}
              </p>
              {!archived && (
                <button
                  type="button"
                  className={page.ghost}
                  onClick={(e) => setGuarding({ member: null, returnTo: e.currentTarget })}
                  data-testid="room-guardrails-edit"
                >
                  {room.guardrails ? "Edit guardrails…" : "Set guardrails…"}
                </button>
              )}
            </section>
          </aside>
        </div>
      )}
      {adding && room && (
        <AddBot
          room={room}
          returnFocusTo={adding.returnTo}
          onCancel={() => setAdding(null)}
          onAdded={(member) => {
            setAdding(null);
            setStatus(`@${member.nickname} joined. Pick it in To to write to it.`);
            void loadRoom();
          }}
        />
      )}
      {guarding && room && (
        <GuardrailsDialog
          tag={guarding.member ? `@${guarding.member.nickname}` : "Room guardrails"}
          value={room.title}
          title={
            guarding.member
              ? `Guardrails for @${guarding.member.nickname}`
              : "Guardrails every bot in this room reads"
          }
          initial={(guarding.member ? guarding.member.guardrails : room.guardrails) ?? ""}
          label={guarding.member ? `Guardrails for @${guarding.member.nickname}` : "Room guardrails"}
          hint={guarding.member ? BOT_GUARDRAILS_HINT : ROOM_GUARDRAILS_HINT}
          placeholder={
            guarding.member
              ? "What this bot may and may not do in the room."
              : "What every bot in this room may and may not do."
          }
          defaultText={guarding.member ? DEFAULT_BOT_GUARDRAILS : DEFAULT_ROOM_GUARDRAILS}
          note={
            guarding.member
              ? `Only this bot is given these, after the room's guardrails. ${GUARDRAILS_TAKE_EFFECT}`
              : `Optional. Each bot can also have its own, in its ⋯ menu. ${GUARDRAILS_TAKE_EFFECT}`
          }
          testId={guarding.member ? "bot-guardrails-dialog" : "room-guardrails-dialog"}
          returnFocusTo={guarding.returnTo}
          onClose={() => setGuarding(null)}
          onSave={async (text) => {
            const who = guarding.member;
            if (who) await api.patchRoomBot(roomId, who.id, { guardrails: text });
            else setRoom(await api.patchRoom(roomId, { guardrails: text }));
            setGuarding(null);
            setStatus(
              who
                ? text
                  ? `@${who.nickname}'s guardrails are saved. Its turns from now on carry them.`
                  : `@${who.nickname} has no guardrails of its own now.`
                : text
                  ? "The room's guardrails are saved. Every bot's turns from now on carry them."
                  : "The room has no guardrails now.",
            );
            void loadRoom();
          }}
        />
      )}
      {renaming && room && (
        <RoomTitleDialog
          room={room}
          returnFocusTo={renaming.returnTo}
          onClose={() => setRenaming(null)}
          onSaved={(next) => {
            setRenaming(null);
            setRoom(next);
            void loadRoom();
          }}
        />
      )}
      {linking && room && (
        <RoomLinkDialog
          room={room}
          returnFocusTo={linking.returnTo}
          onClose={() => setLinking(null)}
        />
      )}
      {inviting && room && (
        <InvitePeerDialog
          room={room}
          returnFocusTo={inviting.returnTo}
          onClose={() => setInviting(null)}
          onInvited={(member) => {
            setInviting(null);
            setStatus(
              `${member.nickname} joined. They read the room from ${member.read_from && member.read_from > 1 ? "here on" : "its first message"}.`,
            );
            void loadRoom();
          }}
        />
      )}
      {confirm && (
        <ConfirmDialog
          tag={CONFIRM[confirm.kind].tag}
          title={CONFIRM[confirm.kind].title("member" in confirm ? confirm.member.nickname : "")}
          confirmLabel={CONFIRM[confirm.kind].label}
          danger={confirm.kind !== "archive"}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void confirmed()}
          returnFocusTo={confirm.returnTo}
        >
          <p className={page.note}>{CONFIRM[confirm.kind].note}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
