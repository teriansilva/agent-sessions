/** A room a paired instance hosts (#2594, mockup boards 4, 5 and 6): this operator is a member.
 *
 *  The room is read live from its host and never copied here; with the host offline it does
 *  not open. A member writes text only, may pick only the bots that answer everyone in the
 *  room, and sees of a bot's work only that it is working, queued, answered or not sent.
 *
 *  A post is sent once. When its answer is lost it is NOT CONFIRMED: this page asks the host
 *  by the message's key whether it arrived. Unknown there, Send again reuses the key (never a
 *  second copy) and Stop tracking forgets it on this tab only. Unconfirmed messages live in
 *  this tab's `sessionStorage` (the outbox), never in Sent.
 *
 *  It polls every 3 s while visible, after the last message a read handed over; dispatch
 *  changes ride on their own counter (`since`). Access ended (`no_grant`) shows the ended
 *  board and forgets the outbox.
 *
 *  My bots (#2597, mockup boards 1–3 and 7): this operator's own bots in the room. They run
 *  HERE, as API sessions on this BattleLab, always asking before a tool; the host decides how
 *  many it takes. They are read from this instance (`…/bots`, which asks the host how many it
 *  allows) every 10 s while visible and after every change. */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import {
  ExternalLink,
  MessageSquare,
  MoreHorizontal,
  Paperclip,
  ShieldCheck,
  UserMinus,
} from "lucide-react";

import { ApiError, api } from "../lib/api";
import { PEER_ID_RE, ROOMS_PATH, ROOM_ID_RE } from "../lib/routes";
import { sessionPathFromKey } from "../lib/format";
import { useT } from "../lib/i18n/useT";
import type {
  AnswersTo,
  PeerBot,
  PeerBotsRead,
  RemoteRoomDispatch,
  RemoteRoomEvents,
  RemoteRoomMember,
  RemoteRoomMessage,
  RemoteRoomRow,
} from "../types/rooms";
import { Loader } from "../components/hud/Loader";
import { Stamp } from "../components/hud/Meters";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { GuardrailsDialog } from "../components/rooms/RoomDialogs";
import {
  BOT_GUARDRAILS_HINT,
  DEFAULT_BOT_GUARDRAILS,
  GUARDRAILS_TAKE_EFFECT,
} from "../lib/roomGuardrails";
import { receiptWords, clock, underWay } from "../components/rooms/roomModel";
import { OnIt } from "../components/rooms/OnIt";
import { MessageFoot, Receipt } from "../components/chat/Receipt";
import { roomReceipt } from "../components/chat/receipt";
import { AddBot } from "../components/rooms/AddBot";
import { MenuPopover, type MenuAnchor, type RowMenuEntry } from "../components/sidebar/RowMenu";
import {
  type OutboxEntry,
  addMyBot,
  addressableBots,
  currentBots,
  myBotLine,
  myBotTurnLine,
  errorCode,
  certainlyNotStored,
  mergeRemoteDispatches,
  mergeRemoteMessages,
  outboxEntry,
  outboxLine,
  readOutbox,
  remoteAuthor,
  remoteDispatchLine,
  remoteMemberLine,
  untilLabel,
  writeOutbox,
} from "../components/rooms/peerRoomModel";
import compose from "../components/terminal/Compose.module.css";
import { Markdown } from "../components/structured/Markdown";
import page from "../components/artifacts/artifacts.module.css";
import styles from "../components/rooms/rooms.module.css";

const POLL_MS = 3000;
/** How often My bots is read: each read also asks the host how many bots it allows. */
const BOTS_POLL_MS = 10_000;
/** Pages one poll drains before the next poll goes on. */
const DRAIN_MAX = 10;

const message = (e: unknown) =>
  e instanceof ApiError || e instanceof Error ? e.message : "The request failed. Try again.";
const ended = (e: unknown) => e instanceof ApiError && errorCode(e.record) === "no_grant";

export default function PeerRoom() {
  const { peerId = "", roomId = "" } = useParams();
  return <PeerRoomBody key={`${peerId}/${roomId}`} peerId={peerId} roomId={roomId} />;
}

function PeerRoomBody({ peerId, roomId }: { peerId: string; roomId: string }) {
  const t = useT();
  const navigate = useNavigate();
  const valid = PEER_ID_RE.test(peerId) && ROOM_ID_RE.test(roomId);

  const [entry, setEntry] = useState<RemoteRoomRow | null>(null);
  const [head, setHead] = useState<Pick<RemoteRoomEvents, "title" | "read_from" | "expires_at"> | null>(
    null,
  );
  const [members, setMembers] = useState<RemoteRoomMember[]>([]);
  const [messages, setMessages] = useState<RemoteRoomMessage[]>([]);
  const [dispatches, setDispatches] = useState<Record<string, RemoteRoomDispatch>>({});
  const [moreBefore, setMoreBefore] = useState(false);
  const [withheld, setWithheld] = useState(0);
  const [gone, setGone] = useState(false);
  /** What a read said last (cleared by the next read that works) and what an action said. */
  const [readError, setReadError] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [outbox, setOutbox] = useState<OutboxEntry[]>(() =>
    valid ? readOutbox(peerId, roomId) : [],
  );
  const [draft, setDraft] = useState("");
  const [to, setTo] = useState<string[]>([]);
  const [leaving, setLeaving] = useState<{ returnTo: HTMLElement | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [myBots, setMyBots] = useState<PeerBotsRead | null>(null);
  const [adding, setAdding] = useState<{ returnTo: HTMLElement | null } | null>(null);
  // One of my bots' own guardrails (#2605): kept here, never sent to the host.
  const [guarding, setGuarding] = useState<{ bot: PeerBot; returnTo: HTMLElement | null } | null>(
    null,
  );
  const [botMenu, setBotMenu] = useState<{
    id: string;
    anchor: MenuAnchor;
    trigger: HTMLElement | null;
  } | null>(null);
  const menuOwner = useRef<HTMLButtonElement | null>(null);
  const [removing, setRemoving] = useState<{ bot: PeerBot; returnTo: HTMLElement | null } | null>(
    null,
  );

  const cursor = useRef<{ after: number; since: number } | null>(null);
  /** Where the next older page starts: the host's own `next_before`, which moves past a page
   *  it withheld entirely, so it is never derived from the messages shown. */
  const older = useRef<number | null>(null);
  const polling = useRef(false);
  const alive = useRef(true);
  const box = useRef<OutboxEntry[]>(outbox);
  const endRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const hostName = entry?.peer_name ?? "The host";

  const putOutbox = useCallback(
    (next: (have: OutboxEntry[]) => OutboxEntry[]) => {
      box.current = next(box.current);
      writeOutbox(peerId, roomId, box.current);
      if (alive.current) setOutbox(box.current);
    },
    [peerId, roomId],
  );

  const end = useCallback(() => {
    if (!alive.current) return;
    setGone(true);
    putOutbox(() => []); // "your unconfirmed messages for it are forgotten"
  }, [putOutbox]);

  const fail = useCallback(
    (e: unknown) => {
      if (!alive.current) return;
      if (ended(e)) end();
      else setError(message(e));
    },
    [end],
  );

  const take = useCallback((p: RemoteRoomEvents) => {
    setHead({ title: p.title, read_from: p.read_from, expires_at: p.expires_at });
    setMembers(p.members);
    setMessages((have) => mergeRemoteMessages(have, p.messages));
    setDispatches((have) => mergeRemoteDispatches(have, p.dispatches));
    if (p.withheld) setWithheld((n) => n + p.withheld);
  }, []);

  // The list row: the host's name and whether it is connected.
  useEffect(() => {
    if (!valid) return;
    void api.remoteRooms().then(
      (list) => {
        if (!alive.current) return;
        setEntry(list.rooms.find((r) => r.peer_id === peerId && r.room_id === roomId) ?? null);
      },
      () => undefined,
    );
  }, [valid, peerId, roomId]);

  /** Ask the host whether one unconfirmed message arrived. */
  const check = useCallback(
    async (key: string) => {
      try {
        const s = await api.remoteRoomPostStatus(peerId, roomId, key);
        if (s.known) putOutbox((have) => have.filter((e) => e.key !== key));
        else
          putOutbox((have) =>
            have.map((e) => (e.key === key ? { ...e, state: "unknown" as const } : e)),
          );
      } catch (e) {
        if (ended(e)) end();
        // Otherwise it stays unconfirmed; Check again asks once more.
      }
    },
    [peerId, roomId, putOutbox, end],
  );

  const poll = useCallback(async () => {
    if (polling.current || gone) return;
    polling.current = true;
    try {
      for (let n = 0; n < DRAIN_MAX; n++) {
        const at = cursor.current;
        const p = await api.remoteRoomEvents(peerId, roomId, at ?? {});
        if (!alive.current) return;
        if (at === null) {
          // The first page is the newest one. Its lowest message, or (when the host withheld
          // all of it) the page itself, is where history continues.
          const from = p.messages[0]?.seq ?? p.next_after + 1;
          older.current = from;
          setMoreBefore(from > p.read_from);
        }
        take(p);
        cursor.current = { after: p.next_after, since: p.next_since };
        setReadError("");
        if (!p.more && !p.more_dispatches) break;
      }
    } catch (e) {
      if (!alive.current) return;
      if (ended(e)) end();
      else setReadError(message(e));
    } finally {
      polling.current = false;
    }
  }, [peerId, roomId, gone, take, end]);

  /** This operator's own bots in the room, and how many the host allows. */
  const loadBots = useCallback(async () => {
    try {
      const read = await api.remoteRoomBots(peerId, roomId);
      if (alive.current) setMyBots(read);
    } catch (e) {
      if (ended(e)) end();
      // Otherwise the next read asks again; what was shown stays.
    }
  }, [peerId, roomId, end]);

  useEffect(() => {
    if (!valid || gone) return;
    const first = window.setTimeout(() => void loadBots(), 0);
    const tick = () => {
      if (!document.hidden) void loadBots();
    };
    const timer = window.setInterval(tick, BOTS_POLL_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [valid, gone, loadBots]);

  const setAnswers = async (bot: PeerBot, answers_to: AnswersTo) => {
    setError("");
    try {
      await api.patchRemoteRoomBot(peerId, roomId, bot.id, { answers_to });
      setStatus(
        answers_to === "everyone"
          ? `@${bot.nickname} answers everyone in the room now.`
          : `@${bot.nickname} answers only you now.`,
      );
    } catch (e) {
      fail(e);
    }
    await loadBots();
  };

  const removeBot = async () => {
    if (!removing) return;
    setBusy(true);
    try {
      await api.removeRemoteRoomBot(peerId, roomId, removing.bot.id);
      if (alive.current)
        setStatus(`@${removing.bot.nickname} left the room. Its session is still here, in Sessions.`);
      setRemoving(null);
      await loadBots();
      void poll();
    } catch (e) {
      setRemoving(null);
      fail(e);
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  // The first read, then every unconfirmed message the tab kept is asked about once.
  useEffect(() => {
    if (!valid) return;
    void poll();
    for (const e of box.current) if (e.state === "unconfirmed") void check(e.key);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per room
  }, [valid]);

  useEffect(() => {
    if (!valid || gone) return;
    const tick = () => {
      if (!document.hidden) void poll();
    };
    const timer = window.setInterval(tick, POLL_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [valid, gone, poll]);

  const count = messages.length + outbox.length;
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [count]);

  const bots = useMemo(() => members.filter((m) => m.kind === "bot"), [members]);
  const pickable = useMemo(() => addressableBots(members), [members]);
  const pickableSet = useMemo(() => new Set(pickable.map((b) => b.handle)), [pickable]);
  const mine = useMemo(() => currentBots(myBots), [myBots]);
  /** My bots by their name in the room: a message they wrote links to their session here. */
  const mineByName = useMemo(() => new Map(mine.map((b) => [b.nickname, b])), [mine]);
  const workingHandles = useMemo(
    () => new Set(members.filter((m) => m.kind === "bot" && m.working).map((m) => m.handle)),
    [members],
  );
  const names = useMemo(() => new Map(members.map((m) => [m.handle, m.name ?? ""])), [members]);
  // A bot that stopped answering everyone drops out of To.
  const goesTo = useMemo(() => to.filter((h) => pickableSet.has(h)), [to, pickableSet]);
  const bySeq = useMemo(() => {
    const by = new Map<number, RemoteRoomDispatch[]>();
    for (const d of Object.values(dispatches)) by.set(d.seq, [...(by.get(d.seq) ?? []), d]);
    return by;
  }, [dispatches]);

  /** Send one entry: a new message, or (Send again) one whose earlier attempt may have
   *  arrived. Uncertainty belongs to the MESSAGE, not to the latest attempt: a refusal of a
   *  retry proves only that the retry was not stored, so the entry keeps its key until the host
   *  confirms it, Stop tracking, or access ends. Only a first attempt the host certainly did not
   *  store hands its text back as a draft. */
  const send = async (e: OutboxEntry, retry = false) => {
    putOutbox((have) => [...have.filter((x) => x.key !== e.key), { ...e, state: "sending" }]);
    const setState = (state: OutboxEntry["state"]) =>
      putOutbox((have) => have.map((x) => (x.key === e.key ? { ...x, state } : x)));
    try {
      await api.remoteRoomPost(peerId, roomId, { client_key: e.key, text: e.text, to: e.to });
      putOutbox((have) => have.filter((x) => x.key !== e.key));
      void poll();
    } catch (err) {
      if (ended(err)) return end();
      if (!certainlyNotStored(err instanceof ApiError ? err.status : null)) {
        setState("unconfirmed");
        void check(e.key);
        return;
      }
      if (retry) {
        // Not stored THIS time; the earlier attempt may still have been.
        setState("unknown");
        if (alive.current)
          setError(`Not sent again: ${message(err)} The earlier attempt may still arrive.`);
        return;
      }
      putOutbox((have) => have.filter((x) => x.key !== e.key));
      if (alive.current) {
        setDraft((d) => d || e.text);
        setError(message(err));
        if (err instanceof ApiError && errorCode(err.record) === "conflict") void poll();
      }
    }
  };

  const submit = () => {
    const text = draft.trim();
    if (!text) return;
    setDraft("");
    setError("");
    void send(
      outboxEntry(
        text,
        goesTo,
        goesTo.map((h) => names.get(h) ?? ""),
      ),
    );
  };

  const loadOlder = async () => {
    const before = older.current;
    if (before === null) return;
    try {
      const p = await api.remoteRoomHistory(peerId, roomId, before);
      if (!alive.current) return;
      setMessages((have) => mergeRemoteMessages(have, p.messages));
      if (p.withheld) setWithheld((n) => n + p.withheld);
      older.current = p.next_before;
      setMoreBefore(p.more_before);
    } catch (e) {
      fail(e);
    }
  };

  const leave = async () => {
    setBusy(true);
    try {
      await api.leaveRemoteRoom(peerId, roomId);
      putOutbox(() => []);
      if (alive.current) navigate(ROOMS_PATH);
    } catch (e) {
      setLeaving(null);
      if (ended(e)) end();
      else if (alive.current) setError(message(e));
    } finally {
      if (alive.current) setBusy(false);
    }
  };

  const title = head?.title ?? entry?.title ?? "Room";

  if (!valid || gone) {
    return (
      <div className={page.page} data-testid={gone ? "peer-room-ended" : "room-missing"}>
        <div className={page.wrap}>
          <h1 className={page.h1}>{gone ? "Access ended" : "No such room"}</h1>
          <p className={page.note}>
            {gone
              ? `Your access to “${title}” ended. The host ended it, it expired, or you left. The room's messages are no longer shown here, and your unconfirmed messages for it are forgotten.`
              : "It may have been deleted."}
          </p>
          <div className={page.btnRow}>
            <Link className={page.ghost} to={ROOMS_PATH}>
              All rooms
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const offline = entry?.connected === false;
  // This operator's own bots are `mine` too (#2597): the person is the `peer` one.
  const me = members.find((m) => m.mine && m.kind === "peer");
  const add = addMyBot(myBots, hostName);
  const menuBot = botMenu ? mine.find((b) => b.id === botMenu.id) : undefined;
  return (
    <div className={styles.roomPage} data-testid="peer-room-page">
      <header className={styles.head}>
        <div className={styles.headText}>
          <p className={page.kicker}>
            <span className="nj-notch" aria-hidden="true" />
            <Link to={ROOMS_PATH}>Rooms</Link> <span aria-hidden="true">//</span>{" "}
            <b>Hosted by {hostName}</b>
          </p>
          <h1 className={page.h1}>{title}</h1>
        </div>
      </header>
      {(error || readError) && (
        <p className={`${page.error} ${styles.banner}`} role="alert">
          {error || readError}
        </p>
      )}
      <p className={`${page.status} ${styles.banner}`} role="status">
        {status}
      </p>
      {head === null ? (
        offline || readError ? (
          <p className={`${page.note} ${styles.banner}`} data-testid="peer-room-offline">
            {offline
              ? `${hostName} is not connected. The room is read live from it and opens when it is back.`
              : "The room can't be shown right now. It is tried again every few seconds."}
          </p>
        ) : (
          <Loader kind="acquire" label="Reading the room from its host" testId="room-loading" />
        )
      ) : (
        <div className={styles.room}>
          <section className={styles.talk} aria-label="Conversation">
            <div className={styles.msgs} data-testid="room-messages">
              {moreBefore ? (
                <button type="button" className={page.ghost} onClick={() => void loadOlder()}>
                  Show earlier messages
                </button>
              ) : (
                head.read_from > 1 && (
                  <p className={styles.joined} data-testid="peer-room-joined">
                    You joined · earlier messages were not shared
                  </p>
                )
              )}
              {withheld > 0 && (
                <p className={page.note}>
                  {withheld === 1 ? "One message" : `${withheld} messages`} could not be shown by
                  the host.
                </p>
              )}
              {messages.length === 0 && outbox.length === 0 && (
                <div className={styles.empty} data-testid="room-empty">
                  <b>Nothing said yet</b>
                  <span>
                    {pickable.length
                      ? "Pick a bot above the box to address it, or just write."
                      : "Write to the people in this room."}
                  </span>
                </div>
              )}
              {messages.map((m) => {
                const byMe = m.author.mine && m.author.kind !== "bot";
                const asked = bySeq.get(m.seq) ?? [];
                const receipt = roomReceipt(asked.map((d) => d.state), true); // the host is always there
                const sentTo = m.to.map((h) => names.get(h)).filter(Boolean);
                const myBot =
                  m.author.mine && m.author.kind === "bot"
                    ? mineByName.get(m.author.name ?? "")
                    : undefined;
                const mySession = myBot?.session_key ? sessionPathFromKey(myBot.session_key) : null;
                return (
                  <article
                    key={m.seq}
                    className={`${styles.msg}${m.author.kind === "bot" ? ` ${styles.bot}` : ""}`}
                    data-seq={m.seq}
                  >
                    <p className={styles.who}>
                      <b>{remoteAuthor(m, hostName)}</b>
                      {m.author.kind === "host" && <Stamp>Host</Stamp>}
                      {m.author.kind === "bot" &&
                        (m.author.mine ? (
                          <Stamp tone="ok">Your bot</Stamp>
                        ) : (
                          <Stamp>Bot of {hostName}</Stamp>
                        ))}
                      {!byMe && (
                        <time dateTime={new Date(m.ts * 1000).toISOString()}>{clock(m.ts)}</time>
                      )}
                      {sentTo.length > 0 && (
                        <span className={styles.sentTo}>to {sentTo.map((n) => `@${n}`).join(" ")}</span>
                      )}
                    </p>
                    {m.author.mine && m.author.kind === "bot" && (
                      <p className={styles.did} data-testid="my-bot-answer">
                        Runs here
                        {mySession && (
                          <>
                            {" · "}
                            <Link to={mySession}>Open its session</Link>
                          </>
                        )}
                      </p>
                    )}
                    {m.text &&
                      (m.author.kind === "bot" ? (
                        // A bot answers in Markdown (#2527), through the same safe renderer: no
                        // raw HTML, no image loads, http(s)/mailto links only.
                        <div className={styles.txtMd} data-testid="room-bot-markdown">
                          <Markdown text={m.text} />
                        </div>
                      ) : (
                        <p className={styles.txt}>{m.text}</p>
                      ))}
                    {m.files.length > 0 && (
                      <div className={styles.msgFiles} data-testid="room-files">
                        {m.files.map((name, i) => (
                          <span key={i} className={compose.pill} title={`${name} · name only`}>
                            <Paperclip size={14} aria-hidden />
                            <span className={compose.pn}>{name} · name only</span>
                          </span>
                        ))}
                      </div>
                    )}
                    {byMe && (
                      <MessageFoot>
                        <time dateTime={new Date(m.ts * 1000).toISOString()}>{clock(m.ts)}</time>
                        <Receipt state={receipt} label={receiptWords(t, receipt)} />
                      </MessageFoot>
                    )}
                    {asked.map((d) => {
                      const line = remoteDispatchLine(d.state);
                      if (!line) return null;
                      return (
                        <div
                          key={d.bot}
                          className={underWay(d) ? styles.onIt : styles.dispatch}
                          data-dispatch={d.state}
                        >
                          {underWay(d) ? (
                            <OnIt nick={names.get(d.bot) || "a bot"} line={line} />
                          ) : (
                            <p className={styles.who}>
                              <b>{names.get(d.bot) || "a bot"}</b>
                              <Stamp tone={line.tone}>{line.label}</Stamp>
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </article>
                );
              })}
              {outbox.map((e) => {
                const line = outboxLine(e, hostName);
                return (
                  <article
                    key={e.key}
                    className={styles.msg}
                    data-outbox={e.state}
                    data-testid="peer-room-outbox"
                  >
                    <p className={styles.who}>
                      <b>You</b>
                      <time dateTime={new Date(e.ts * 1000).toISOString()}>{clock(e.ts)}</time>
                      {e.toNames.length > 0 && (
                        <span className={styles.sentTo}>
                          to {e.toNames.map((n) => `@${n}`).join(" ")}
                        </span>
                      )}
                      {e.state !== "sending" && <Stamp tone="warn">{line.stamp}</Stamp>}
                    </p>
                    <p className={styles.txt}>{e.text}</p>
                    <MessageFoot>
                      <Receipt state={e.state === "sending" ? "pending" : "unknown"} label={line.stamp} live />
                    </MessageFoot>
                    {line.text && <p className={styles.dtxt}>{line.text}</p>}
                    {e.state !== "sending" && (
                      <div className={styles.dacts}>
                        {e.state === "unconfirmed" ? (
                          <button
                            type="button"
                            className={styles.rowBtn}
                            onClick={() => void check(e.key)}
                          >
                            Check again
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              className={styles.rowBtn}
                              onClick={() => void send(e, true)}
                            >
                              Send again
                            </button>
                            <button
                              type="button"
                              className={styles.rowBtn}
                              onClick={() => {
                                putOutbox((have) => have.filter((x) => x.key !== e.key));
                                setStatus("Stopped tracking it on this tab. It may still arrive.");
                              }}
                            >
                              Stop tracking
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
              <div ref={endRef} />
            </div>
            <form
              className={styles.compose}
              onSubmit={(ev) => {
                ev.preventDefault();
                submit();
              }}
              data-testid="peer-room-composer"
            >
              {bots.length > 0 && (
                <div className={styles.toRow} role="group" aria-label="To">
                  <span className={styles.toLabel} aria-hidden="true">
                    To
                  </span>
                  {bots.map((b) =>
                    pickableSet.has(b.handle) ? (
                      <button
                        key={b.handle}
                        type="button"
                        className={styles.toChip}
                        aria-pressed={goesTo.includes(b.handle)}
                        onClick={() =>
                          setTo((have) =>
                            have.includes(b.handle)
                              ? have.filter((h) => h !== b.handle)
                              : [...have, b.handle],
                          )
                        }
                      >
                        @{b.name}
                      </button>
                    ) : (
                      <span key={b.handle} className={styles.toOff} title="answers only its owner">
                        {b.name} answers only its owner
                      </span>
                    ),
                  )}
                </div>
              )}
              <textarea
                className={`nj-field ${styles.peerInput}`}
                value={draft}
                rows={2}
                maxLength={20000}
                placeholder={offline ? `${hostName} is not connected` : "Write to the room…"}
                aria-label="Message"
                onChange={(ev) => setDraft(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
                    ev.preventDefault();
                    submit();
                  }
                }}
              />
              <div className={page.btnRow}>
                <button type="submit" className={page.primary} disabled={!draft.trim()}>
                  {goesTo.length === 1
                    ? `Send to ${names.get(goesTo[0])}`
                    : goesTo.length > 1
                      ? `Send to ${goesTo.length} bots`
                      : "Send"}
                </button>
              </div>
            </form>
          </section>
          <aside className={styles.side} aria-label="In this room">
            <h2 className={styles.peopleHead}>
              In this room <span>{members.length}</span>
            </h2>
            <ul className={styles.people} data-testid="room-people">
              {members.filter((m) => !(m.kind === "bot" && m.mine)).map((m) => (
                <li
                  key={m.handle}
                  className={styles.person}
                  data-tone={m.kind === "bot" ? (m.working ? "working" : "ready") : m.here || m.mine ? "ready" : "idle"}
                >
                  <span
                    className={styles.dot}
                    data-tone={m.kind === "bot" ? (m.working ? "working" : "ready") : m.here || m.mine ? "ready" : "idle"}
                    aria-hidden="true"
                  />
                  <span className={styles.personText}>
                    <b>
                      {m.kind === "host"
                        ? hostName
                        : m.mine && m.kind === "peer"
                          ? "You"
                          : m.kind === "bot"
                            ? `@${m.name}`
                            : m.name}
                    </b>
                    <span>
                      {remoteMemberLine(m)}
                      {m.mine && head.expires_at ? ` · until ${untilLabel(head.expires_at)}` : ""}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
            <h2 className={styles.peopleHead}>
              My bots <span>{mine.length}</span>
            </h2>
            {mine.length > 0 && (
              <ul className={styles.people} data-testid="my-bots">
                {mine.map((b) => {
                  const turn = myBotTurnLine(myBots?.turns ?? [], b);
                  const working = b.handle !== null && workingHandles.has(b.handle);
                  const tone = working ? "working" : b.handle === null ? "starting" : "ready";
                  const label = `Options for @${b.nickname}`;
                  return (
                    <li
                      key={b.id}
                      className={styles.person}
                      data-my-bot={b.nickname}
                      data-tone={tone}
                      onContextMenu={(ev) => {
                        ev.preventDefault();
                        const trigger = ev.currentTarget.querySelector("button");
                        menuOwner.current = trigger;
                        setBotMenu({
                          id: b.id,
                          anchor: { point: { x: ev.clientX, y: ev.clientY } },
                          trigger,
                        });
                      }}
                    >
                      <span className={styles.dot} data-tone={tone} aria-hidden="true" />
                      <span className={styles.personText}>
                        <b>@{b.nickname}</b>
                        <span>
                          {working ? "working · " : ""}your bot · {myBotLine(b)}
                        </span>
                        {turn && (
                          <span data-testid="my-bot-turn" data-turn={turn.label}>
                            <Stamp tone={turn.tone}>{turn.label}</Stamp> {turn.text}
                          </span>
                        )}
                      </span>
                      <button
                        type="button"
                        className={styles.more}
                        aria-label={label}
                        title={label}
                        aria-haspopup="menu"
                        aria-expanded={botMenu?.id === b.id}
                        data-testid="my-bot-menu"
                        onClick={(ev) => {
                          const trigger = ev.currentTarget;
                          menuOwner.current = trigger;
                          setBotMenu(
                            botMenu?.id === b.id
                              ? null
                              : { id: b.id, anchor: { element: trigger }, trigger },
                          );
                        }}
                      >
                        <MoreHorizontal size={16} aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            {add.note && (
              <p className={page.note} data-testid="my-bots-note">
                {add.note}
              </p>
            )}
            <div className={page.btnRow}>
                <button
                  type="button"
                  className={page.ghost}
                  onClick={(e) => setAdding({ returnTo: e.currentTarget })}
                  disabled={!add.can || !me}
                  data-testid="my-bot-add"
                >
                  Add my bot
                </button>
                {add.hint && (
                  <span className={page.note} data-testid="my-bots-allowed">
                    {add.hint}
                  </span>
                )}
            </div>
            <div className={page.btnRow}>
              <button
                type="button"
                className={page.ghost}
                onClick={(ev) => setLeaving({ returnTo: ev.currentTarget })}
                data-testid="peer-room-leave"
                disabled={!me}
              >
                Leave this room…
              </button>
            </div>
            <p className={page.note}>
              The room, its bots and their sessions stay on {hostName}. You see that a bot is
              working, queued, answered or not sent; its tools and approvals stay with its owner.
              Your own bots run here: {hostName} sees only their answers and that they work.
            </p>
          </aside>
        </div>
      )}
      {adding && (
        <AddBot
          room={null}
          returnFocusTo={adding.returnTo}
          peer={{
            hostName,
            roomTitle: title,
            nicknames: bots.map((b) => b.name ?? "").filter(Boolean),
            add: (body) => api.addRemoteRoomBot(peerId, roomId, body),
          }}
          onCancel={() => setAdding(null)}
          onAdded={(b) => {
            setAdding(null);
            setStatus(
              `@${b.nickname} joined. It runs here and asks before every tool, in its session.`,
            );
            void loadBots();
            void poll();
          }}
        />
      )}
      {guarding && (
        <GuardrailsDialog
          tag={`@${guarding.bot.nickname}`}
          value={title}
          title={`Guardrails for @${guarding.bot.nickname}`}
          initial={guarding.bot.guardrails ?? ""}
          label={`Guardrails for @${guarding.bot.nickname}`}
          hint={`${BOT_GUARDRAILS_HINT} BattleLab keeps them here and never sends them to ${hostName}.`}
          placeholder="What this bot may and may not do in the room."
          defaultText={DEFAULT_BOT_GUARDRAILS}
          note={`Only this bot is given these, after the guardrails ${hostName} set for the room (${hostName}'s words, which never widen what it may do here). ${GUARDRAILS_TAKE_EFFECT}`}
          testId="my-bot-guardrails-dialog"
          returnFocusTo={guarding.returnTo}
          onClose={() => setGuarding(null)}
          onSave={async (text) => {
            const bot = guarding.bot;
            await api.patchRemoteRoomBot(peerId, roomId, bot.id, { guardrails: text });
            setGuarding(null);
            setStatus(
              text
                ? `@${bot.nickname}'s guardrails are saved. Its turns from now on carry them.`
                : `@${bot.nickname} has no guardrails of its own now.`,
            );
            await loadBots();
          }}
        />
      )}
      {botMenu && menuBot && (
        <MyBotMenu
          bot={menuBot}
          anchor={botMenu.anchor}
          ownerRef={menuOwner}
          onOpen={(to) => navigate(to)}
          onAnswers={(answers_to) => void setAnswers(menuBot, answers_to)}
          onRemove={() => setRemoving({ bot: menuBot, returnTo: botMenu.trigger })}
          onGuardrails={() => setGuarding({ bot: menuBot, returnTo: botMenu.trigger })}
          onClose={(refocus) => {
            if (refocus) botMenu.trigger?.focus();
            setBotMenu(null);
          }}
        />
      )}
      {removing && (
        <ConfirmDialog
          tag="Remove bot"
          title={`Take @${removing.bot.nickname} out of “${title}”?`}
          confirmLabel="Take out"
          danger
          busy={busy}
          onCancel={() => setRemoving(null)}
          onConfirm={() => void removeBot()}
          returnFocusTo={removing.returnTo}
        >
          <p className={page.note}>
            It stops taking messages from the room. Its session stays here, in Sessions, with its
            history. What it already posted stays in the room.
          </p>
        </ConfirmDialog>
      )}
      {leaving && (
        <ConfirmDialog
          tag="Leave room"
          title={`Leave “${title}”?`}
          confirmLabel="Leave"
          danger
          busy={busy}
          onCancel={() => setLeaving(null)}
          onConfirm={() => void leave()}
          returnFocusTo={leaving.returnTo}
        >
          <p className={page.note}>
            You stop reading it and can't write in it. What you wrote stays in the room. To come
            back, {hostName} invites you again.
          </p>
        </ConfirmDialog>
      )}
    </div>
  );
}

/** One of my bots' ⋯ menu (#2597, mockup board 1): open its session here, who it answers, its
 *  guardrails (#2605), take it out. Mounted only while open. */
function MyBotMenu({
  bot,
  anchor,
  ownerRef,
  onOpen,
  onAnswers,
  onRemove,
  onGuardrails,
  onClose,
}: {
  bot: PeerBot;
  anchor: MenuAnchor;
  ownerRef: RefObject<HTMLElement | null>;
  onOpen: (to: string) => void;
  onAnswers: (answers_to: AnswersTo) => void;
  onRemove: () => void;
  onGuardrails: () => void;
  onClose: (refocus: boolean) => void;
}) {
  const items: RowMenuEntry[] = [];
  const session = bot.session_key ? sessionPathFromKey(bot.session_key) : null;
  if (session)
    items.push({
      key: "open",
      label: "Open its session",
      icon: <ExternalLink size={14} />,
      onSelect: () => onOpen(session),
    });
  const only = bot.answers_to === "only_me";
  items.push(
    {
      key: "answers",
      label: only ? "Answer everyone in the room" : "Answer only me",
      hint: only ? "Now: answers only you" : "Now: answers everyone in the room",
      icon: <MessageSquare size={14} />,
      data: { "data-testid": "my-bot-answers" },
      onSelect: () => onAnswers(only ? "everyone" : "only_me"),
    },
    {
      key: "guardrails",
      label: "Guardrails…",
      hint: bot.guardrails ? "Now: its own guardrails are set" : "Now: the room's only",
      icon: <ShieldCheck size={14} />,
      data: { "data-testid": "my-bot-guardrails" },
      onSelect: onGuardrails,
    },
    "separator",
    {
      key: "remove",
      label: "Take out of the room…",
      icon: <UserMinus size={14} />,
      danger: true,
      data: { "data-testid": "my-bot-remove" },
      onSelect: onRemove,
    },
  );
  return (
    <MenuPopover
      items={items}
      anchor={anchor}
      title={`@${bot.nickname}`}
      sheetTitle="Bot options"
      label={`Options for @${bot.nickname}`}
      ownerRef={ownerRef}
      onClose={onClose}
    />
  );
}
