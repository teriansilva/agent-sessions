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
import { engineInfo, engineLabel, useEngineRoster } from "../app/engineRoster";
import type { AnswersTo, Room, RoomDispatch, RoomMember, RoomMessage } from "../types/rooms";
import { Loader } from "../components/hud/Loader";
import { Stamp } from "../components/hud/Meters";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { AddBot } from "../components/rooms/AddBot";
import { RoomTitleDialog } from "../components/rooms/RoomDialogs";
import {
  addressable,
  approvalsLine,
  botStatus,
  bots,
  clock,
  dispatchLine,
  insertMention,
  isOpen,
  mentionAt,
  mergeDispatches,
  mergeMessages,
  replaceAt,
  settled,
  suggest,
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
  delete: {
    tag: "Delete room",
    title: () => "Delete this room and its messages?",
    label: "Delete",
    note: "The messages are gone for good. The bots' sessions are not touched.",
  },
};

type Confirm =
  | { kind: "remove"; member: RoomMember; returnTo: HTMLElement | null }
  | { kind: "skip"; member: RoomMember; returnTo: HTMLElement | null }
  | { kind: "archive"; returnTo: HTMLElement | null }
  | { kind: "delete"; returnTo: HTMLElement | null };

export default function RoomView() {
  const { roomId = "" } = useParams();
  // Keyed by the room: its transcript, cursor, draft and errors never carry into another room.
  return <RoomBody key={roomId} roomId={roomId} />;
}

function RoomBody({ roomId }: { roomId: string }) {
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
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [sending, setSending] = useState(false);
  const [adding, setAdding] = useState(false);
  const [renaming, setRenaming] = useState<{ returnTo: HTMLElement | null } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [busy, setBusy] = useState(false);
  const [acting, setActing] = useState<string | null>(null);

  const boxRef = useRef<HTMLTextAreaElement>(null);
  /** The draft as it is NOW, for a send that finishes after more was typed. */
  const draft = useRef("");
  useEffect(() => {
    draft.current = text;
  }, [text]);
  const endRef = useRef<HTMLDivElement>(null);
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

  const archived = !!room?.archived;
  const canAddress = addressable(room);
  const at = mentionAt(text, caret);
  const offered = suggest(canAddress, at ? at.query : null);

  const send = async () => {
    const submitted = text;
    const body = submitted.trim();
    if (!body || sending || archived) return;
    setSending(true);
    setError("");
    try {
      const out = await api.postRoomMessage(roomId, body);
      if (!alive.current) return;
      // Shown at once; the poll's cursor stays where it is, so what others wrote meanwhile is
      // still read (and this message arrives again, merged by its number).
      putMessages([out.message]);
      putDispatches((have) => mergeDispatches(have, out.dispatches));
      // Clear only what was sent: text typed while it was on its way stays.
      const now = draft.current;
      if (now === submitted) {
        setText("");
        setCaret(0);
      } else if (now.startsWith(submitted)) {
        setText(now.slice(submitted.length).trimStart());
      }
    } catch (e) {
      fail(e);
    } finally {
      if (alive.current) {
        setSending(false);
        boxRef.current?.focus();
      }
    }
  };

  const pick = (nick: string) => {
    const next = insertMention(text, caret, nick);
    setText(next.text);
    setCaret(next.caret);
    const box = boxRef.current;
    if (box) {
      box.focus();
      requestAnimationFrame(() => box.setSelectionRange(next.caret, next.caret));
    }
  };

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

  const confirmed = async () => {
    if (!confirm) return;
    setBusy(true);
    try {
      if (confirm.kind === "remove") {
        await api.removeRoomBot(roomId, confirm.member.id);
        setStatus(`@${confirm.member.nickname} left the room. Its session is still in Sessions.`);
        await loadRoom();
        await loadNewest();
      } else if (confirm.kind === "skip") {
        await api.patchRoomBot(roomId, confirm.member.id, { skip_approvals: true });
        setStatus(`@${confirm.member.nickname} skips approvals now.`);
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
            <b>{archived ? "Archived" : "Hosted here"}</b>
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
                      : "Address a bot with @ and its nickname."}
                  </span>
                </div>
              )}
              {messages.map((m) => {
                const author = names.get(m.author);
                const isBot = author?.kind === "bot";
                return (
                  <article
                    key={m.seq}
                    className={`${styles.msg}${isBot ? ` ${styles.bot}` : ""}`}
                    data-seq={m.seq}
                  >
                    <p className={styles.who}>
                      <b>{author?.nickname ?? "Someone"}</b>
                      {isBot && <Stamp>{author?.left ? "Bot · left" : "Bot · yours"}</Stamp>}
                      <time dateTime={new Date(m.ts * 1000).toISOString()}>{clock(m.ts)}</time>
                    </p>
                    <p className={styles.txt}>{m.text}</p>
                    {(bySeq.get(m.seq) ?? []).map((d) => {
                      const target = names.get(d.target);
                      const nick = target?.nickname ?? "the bot";
                      const line = dispatchLine(d, nick);
                      if (!line) return null;
                      const to = target?.session_key
                        ? sessionPathFromKey(target.session_key)
                        : null;
                      return (
                        <div key={d.id} className={styles.dispatch} data-dispatch={d.state}>
                          <p className={styles.who}>
                            <b>{nick}</b>
                            <Stamp tone={line.tone}>{line.label}</Stamp>
                          </p>
                          <p className={styles.dtxt}>{line.text}</p>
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
            {archived ? (
              <p className={`${page.note} ${styles.readOnly}`}>
                This room is archived. Restore it to write here again.
              </p>
            ) : (
              <form
                className={styles.compose}
                onSubmit={(e) => {
                  e.preventDefault();
                  void send();
                }}
              >
                {canAddress.length > 0 && (
                  <div className={styles.mentions} role="group" aria-label="Address a bot">
                    {offered.length === 0 ? (
                      <span className={page.note}>No bot starts with “@{at?.query}”.</span>
                    ) : (
                      offered.map((m) => (
                        <button
                          key={m.id}
                          type="button"
                          className={styles.mention}
                          onClick={() => pick(m.nickname)}
                        >
                          @{m.nickname}
                        </button>
                      ))
                    )}
                  </div>
                )}
                <div className={styles.composeRow}>
                  <label className={styles.box}>
                    <span className={styles.srOnly}>Message</span>
                    <textarea
                      ref={boxRef}
                      className={page.optInput}
                      rows={2}
                      value={text}
                      placeholder={
                        canAddress.length ? "Write a message… @ to address a bot" : "Write a message…"
                      }
                      onChange={(e) => {
                        setText(e.target.value);
                        setCaret(e.target.selectionStart ?? e.target.value.length);
                      }}
                      onSelect={(e) => setCaret(e.currentTarget.selectionStart ?? 0)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                          e.preventDefault();
                          void send();
                        }
                      }}
                      data-testid="room-box"
                    />
                  </label>
                  <button
                    type="submit"
                    className={page.primary}
                    disabled={sending || !text.trim()}
                    data-testid="room-send"
                  >
                    {sending ? "Sending…" : "Send"}
                  </button>
                </div>
              </form>
            )}
          </section>
          <aside className={styles.side} aria-label="In this room">
            <h2 className={page.sh2}>People</h2>
            <div className={styles.mem}>
              <span className={styles.memName}>You</span>
              <Stamp>Host</Stamp>
              <span className={styles.memFacts}>Operator of this BattleLab</span>
            </div>
            <h2 className={page.sh2}>Bots</h2>
            {bots(room).length === 0 && <p className={page.note}>No bots yet.</p>}
            {bots(room).map((m) => {
              const to = m.session_key ? sessionPathFromKey(m.session_key) : null;
              return (
                <div key={m.id} className={styles.mem} data-bot={m.nickname}>
                  <span className={styles.memName}>@{m.nickname}</span>
                  <Stamp tone={m.session_key ? undefined : "warn"}>{botStatus(m, open)}</Stamp>
                  <span className={styles.memFacts}>
                    {m.specialist ? `${m.specialist.title} · ` : ""}
                    {engineLabel(m.engine ?? "")} · {approvalsLine(m)}
                  </span>
                  <div className={styles.memActs}>
                    {to && (
                      <Link className={styles.rowBtn} to={to}>
                        Open its session
                      </Link>
                    )}
                    {!archived && (
                      <>
                        <label className={styles.answers}>
                          <span className={styles.srOnly}>@{m.nickname} answers to</span>
                          <select
                            className={page.optInput}
                            value={m.answers_to ?? "everyone"}
                            onChange={(e) => void setAnswers(m, e.target.value as AnswersTo)}
                          >
                            <option value="everyone">Answers everyone in the room</option>
                            <option value="only_me">Answers only me</option>
                          </select>
                        </label>
                        {m.session_key &&
                          m.skip_approvals === false &&
                          engineInfo(m.engine ?? "")?.api?.can_bypass === true && (
                            <button
                              type="button"
                              className={styles.rowBtn}
                              data-testid="bot-skip"
                              onClick={(e) =>
                                setConfirm({ kind: "skip", member: m, returnTo: e.currentTarget })
                              }
                            >
                              Skip approvals…
                            </button>
                          )}
                        <button
                          type="button"
                          className={styles.rowDanger}
                          onClick={(e) =>
                            setConfirm({ kind: "remove", member: m, returnTo: e.currentTarget })
                          }
                        >
                          Remove from room
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
            {!archived &&
              (adding ? (
                <AddBot
                  room={room}
                  onCancel={() => setAdding(false)}
                  onAdded={(member) => {
                    setAdding(false);
                    setStatus(`@${member.nickname} joined. Address it with @${member.nickname}.`);
                    void loadRoom();
                  }}
                />
              ) : (
                <div className={page.btnRow}>
                  <button
                    type="button"
                    className={page.ghost}
                    onClick={() => setAdding(true)}
                    data-testid="room-add"
                  >
                    Add a bot
                  </button>
                </div>
              ))}
          </aside>
        </div>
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
