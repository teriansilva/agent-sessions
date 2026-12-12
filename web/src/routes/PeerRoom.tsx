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
 *  board and forgets the outbox. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { Paperclip } from "lucide-react";

import { ApiError, api } from "../lib/api";
import { ROOMS_PATH, ROOM_ID_RE } from "../lib/routes";
import type {
  RemoteRoomDispatch,
  RemoteRoomEvents,
  RemoteRoomMember,
  RemoteRoomMessage,
  RemoteRoomRow,
} from "../types/rooms";
import { Loader } from "../components/hud/Loader";
import { Stamp } from "../components/hud/Meters";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { clock } from "../components/rooms/roomModel";
import {
  type OutboxEntry,
  addressableBots,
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
import page from "../components/artifacts/artifacts.module.css";
import styles from "../components/rooms/rooms.module.css";

const POLL_MS = 3000;
/** Pages one poll drains before the next poll goes on. */
const DRAIN_MAX = 10;
const PEER_ID_RE = /^[0-9a-f]{32}$/;

const message = (e: unknown) =>
  e instanceof ApiError || e instanceof Error ? e.message : "The request failed. Try again.";
const ended = (e: unknown) => e instanceof ApiError && errorCode(e.record) === "no_grant";

export default function PeerRoom() {
  const { peerId = "", roomId = "" } = useParams();
  return <PeerRoomBody key={`${peerId}/${roomId}`} peerId={peerId} roomId={roomId} />;
}

function PeerRoomBody({ peerId, roomId }: { peerId: string; roomId: string }) {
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
  const names = useMemo(() => new Map(members.map((m) => [m.handle, m.name ?? ""])), [members]);
  // A bot that stopped answering everyone drops out of To.
  const goesTo = useMemo(() => {
    const ok = new Set(pickable.map((b) => b.handle));
    return to.filter((h) => ok.has(h));
  }, [to, pickable]);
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
  const me = members.find((m) => m.mine);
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
                const sentTo = m.to.map((h) => names.get(h)).filter(Boolean);
                return (
                  <article
                    key={m.seq}
                    className={`${styles.msg}${m.author.kind === "bot" ? ` ${styles.bot}` : ""}`}
                    data-seq={m.seq}
                  >
                    <p className={styles.who}>
                      <b>{remoteAuthor(m, hostName)}</b>
                      {m.author.kind === "host" && <Stamp>Host</Stamp>}
                      {m.author.kind === "bot" && <Stamp>Bot of {hostName}</Stamp>}
                      <time dateTime={new Date(m.ts * 1000).toISOString()}>{clock(m.ts)}</time>
                      {sentTo.length > 0 && (
                        <span className={styles.sentTo}>to {sentTo.map((n) => `@${n}`).join(" ")}</span>
                      )}
                    </p>
                    {m.text && <p className={styles.txt}>{m.text}</p>}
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
                    {(bySeq.get(m.seq) ?? []).map((d) => {
                      const line = remoteDispatchLine(d.state);
                      if (!line) return null;
                      return (
                        <div key={d.bot} className={styles.dispatch} data-dispatch={d.state}>
                          <p className={styles.who}>
                            <b>{names.get(d.bot) || "a bot"}</b>
                            <Stamp tone={line.tone}>{line.label}</Stamp>
                          </p>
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
                      <Stamp tone={e.state === "sending" ? "hud" : "warn"}>{line.stamp}</Stamp>
                    </p>
                    <p className={styles.txt}>{e.text}</p>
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
                    b.answers_everyone ? (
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
              {members.map((m) => (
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
                        : m.mine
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
            </p>
          </aside>
        </div>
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
