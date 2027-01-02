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
  Bot,
  ExternalLink,
  LogOut,
  MessageSquare,
  MoreHorizontal,
  Paperclip,
  Send,
  ShieldCheck,
  UserMinus,
} from "lucide-react";

import { ApiError, api } from "../lib/api";
import { useBrand } from "../app/brand";
import { useConfig } from "../app/config";
import { useOperatorAvatarSrc } from "../lib/operatorAvatar";
import { useApiLogProps } from "../theme/apiLookStore";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { PEER_ID_RE, ROOMS_PATH, ROOM_ID_RE } from "../lib/routes";
import { sessionPathFromKey } from "../lib/format";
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
  DEFAULT_BOT_GUARDRAILS,
  botGuardrailsHint,
  guardrailsTakeEffect,
} from "../lib/roomGuardrails";
import { readerWords, receiptWords, clock, underWay } from "../components/rooms/roomModel";
import { FoldedText } from "../components/rooms/FoldedText";
import { OnIt } from "../components/rooms/OnIt";
import { MessageFoot, Receipt } from "../components/chat/Receipt";
import { ReadBy } from "../components/chat/ReadBy";
import { type Reads, readerRows, roomReceipt } from "../components/chat/receipt";
import { useSeen } from "../components/chat/useSeen";
import { AddBot } from "../components/rooms/AddBot";
import { MessageBlock } from "../components/rooms/MessageBlock";
import { RoomPane } from "../components/rooms/RoomPane";
import { operatorAvatarSpec } from "../components/chat/avatarSpec";
import type { HeadAction } from "../components/terminal/HeadActions";
import chat from "../components/chat/ChatPane.module.css";
import pane from "../components/structured/StructuredPane.module.css";
import { useAutoGrow } from "../components/rooms/useAutoGrow";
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

/** The host names at most this many members to a guest (`rooms_fed.MEMBERS_SHOWN`); a full list may
 *  not be the whole room. */
const MEMBERS_SHOWN = 200;

const POLL_MS = 3000;
/** How often My bots is read: each read also asks the host how many bots it allows. */
const BOTS_POLL_MS = 10_000;
/** Pages one poll drains before the next poll goes on. */
const DRAIN_MAX = 10;

/** A failure's words: the server's (or the browser's) as they came, else our own. */
const message = (e: unknown): Said =>
  e instanceof ApiError || e instanceof Error ? e.message : keep("peerRooms.common.requestFailed");
const ended = (e: unknown) => e instanceof ApiError && errorCode(e.record) === "no_grant";

export default function PeerRoom() {
  const { peerId = "", roomId = "" } = useParams();
  return <PeerRoomBody key={`${peerId}/${roomId}`} peerId={peerId} roomId={roomId} />;
}

function PeerRoomBody({ peerId, roomId }: { peerId: string; roomId: string }) {
  const t = useT();
  const navigate = useNavigate();
  const brand = useBrand();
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
  const [readError, setReadError] = useState<Said>("");
  const [error, setError] = useState<Said>("");
  const [status, setStatus] = useState<Said>("");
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
  const msgsRef = useRef<HTMLDivElement>(null);
  // Who has read how far (#2866), as the host says it; null while it doesn't (an older build).
  const [reads, setReads] = useState<Reads | null>(null);
  const readsTag = useRef("");
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const hostName = entry?.peer_name ?? t("peerRooms.room.hostFallback");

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
    if (p.reads) {
      readsTag.current = p.reads.tag;
      setReads(p.reads);
    }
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
        const p = await api.remoteRoomEvents(peerId, roomId, { ...at, reads: readsTag.current });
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
          ? keep("peerRooms.room.answersEveryoneNow", { name: bot.nickname })
          : keep("peerRooms.room.answersOnlyYouNow", { name: bot.nickname }),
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
        setStatus(keep("peerRooms.room.botLeft", { name: removing.bot.nickname }));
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

  const report = useCallback(
    (seq: number) => api.remoteRoomSeen(peerId, roomId, seq),
    [peerId, roomId],
  );
  useSeen(msgsRef, count, valid && !gone && head ? report : null);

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
          setError(keep("peerRooms.room.notSentAgain", { reason: message(err) }));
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

  const logLook = useApiLogProps();
  const config = useConfig();
  const avatarSrc = useOperatorAvatarSrc(config?.avatar);
  const myAvatar = operatorAvatarSpec(avatarSrc, config?.operator_name || config?.username);
  const boxRef = useRef<HTMLTextAreaElement>(null);
  useAutoGrow(boxRef, draft);
  const title = head?.title ?? entry?.title ?? t("peerRooms.room.titleFallback");

  if (!valid || gone) {
    return (
      <div className={page.page} data-testid={gone ? "peer-room-ended" : "room-missing"}>
        <div className={page.wrap}>
          <h1 className={page.h1}>
            {gone ? t("peerRooms.room.ended.title") : t("peerRooms.room.missing.title")}
          </h1>
          <p className={page.note}>
            {gone ? t("peerRooms.room.ended.body", { title }) : t("peerRooms.room.missing.body")}
          </p>
          <div className={page.btnRow}>
            <Link className={page.ghost} to={ROOMS_PATH}>
              {t("peerRooms.room.allRooms")}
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
  const actions: HeadAction[] =
    head === null
      ? []
      : [
          {
            id: "add-bot",
            label: t("peerRooms.room.addMyBot"),
            aria: t("peerRooms.room.addMyBot"),
            title: add.note || t("peerRooms.room.addMyBot"),
            hint: add.hint ?? undefined,
            icon: <Bot size={13} aria-hidden="true" />,
            disabled: !add.can || !me,
            run: (from) => setAdding({ returnTo: from ?? null }),
          },
          {
            id: "leave",
            label: t("peerRooms.room.leaveRoom"),
            aria: t("peerRooms.room.leaveRoom"),
            title: t("peerRooms.room.leaveRoom"),
            icon: <LogOut size={13} aria-hidden="true" />,
            disabled: !me,
            run: (from) => setLeaving({ returnTo: from ?? null }),
          },
        ];
  return (
    <RoomPane
      testId="peer-room-page"
      error={error || readError ? said(t, error || readError) : ""}
      status={said(t, status)}
      title={title}
      fact={t("peerRooms.room.hostedBy", { host: hostName })}
      actions={actions}
      people={
        head && {
          count: `${members.length}${members.length >= MEMBERS_SHOWN ? "+" : ""}`,
          body: (
            <>
            {members.length >= MEMBERS_SHOWN && <p className={page.note}>{t("peerRooms.room.moreMembers")}</p>}
            {reads && <p className={page.note}>{t("structured.receipt.othersSee")}</p>}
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
                          ? t("peerRooms.room.you")
                          : m.kind === "bot"
                            ? `@${m.name}`
                            : m.name}
                    </b>
                    <span>
                      {remoteMemberLine(m)}
                      {m.mine && head.expires_at ? (
                        <>
                          {" · "}
                          {t("peerRooms.room.until", { when: untilLabel(head.expires_at) })}
                        </>
                      ) : (
                        ""
                      )}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
            <h2 className={styles.peopleHead}>
              {t("peerRooms.room.myBots")} <span>{mine.length}</span>
            </h2>
            {mine.length > 0 && (
              <ul className={styles.people} data-testid="my-bots">
                {mine.map((b) => {
                  const turn = myBotTurnLine(myBots?.turns ?? [], b);
                  const working = b.handle !== null && workingHandles.has(b.handle);
                  const tone = working ? "working" : b.handle === null ? "starting" : "ready";
                  const label = t("peerRooms.room.botOptions", { name: b.nickname });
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
                          {working
                            ? t("peerRooms.room.myBotLineWorking", { line: myBotLine(b) })
                            : t("peerRooms.room.myBotLine", { line: myBotLine(b) })}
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
                  {t("peerRooms.room.addMyBot")}
                </button>
                {add.hint && (
                  <span className={page.note} data-testid="my-bots-allowed">
                    {add.hint}
                  </span>
                )}
            </div>
            <p className={page.note}>
              {t("peerRooms.room.sideNote", { host: hostName })}
            </p>
            </>
          ),
        }
      }
      dialogs={
        <>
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
            setStatus(keep("peerRooms.room.botJoined", { name: b.nickname }));
            void loadBots();
            void poll();
          }}
        />
      )}
      {guarding && (
        <GuardrailsDialog
          tag={`@${guarding.bot.nickname}`}
          value={title}
          title={t("peerRooms.room.guardrails.title", { name: guarding.bot.nickname })}
          initial={guarding.bot.guardrails ?? ""}
          label={t("peerRooms.room.guardrails.title", { name: guarding.bot.nickname })}
          hint={t("peerRooms.room.guardrails.hint", {
            hint: botGuardrailsHint(),
            product: brand.name,
            host: hostName,
          })}
          placeholder={t("peerRooms.room.guardrails.placeholder")}
          defaultText={DEFAULT_BOT_GUARDRAILS}
          note={t("peerRooms.room.guardrails.note", { host: hostName, effect: guardrailsTakeEffect() })}
          testId="my-bot-guardrails-dialog"
          returnFocusTo={guarding.returnTo}
          onClose={() => setGuarding(null)}
          onSave={async (text) => {
            const bot = guarding.bot;
            await api.patchRemoteRoomBot(peerId, roomId, bot.id, { guardrails: text });
            setGuarding(null);
            setStatus(
              text
                ? keep("peerRooms.room.guardrails.saved", { name: bot.nickname })
                : keep("peerRooms.room.guardrails.cleared", { name: bot.nickname }),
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
          tag={t("peerRooms.room.remove.tag")}
          title={t("peerRooms.room.remove.title", { name: removing.bot.nickname, title })}
          confirmLabel={t("peerRooms.room.remove.confirm")}
          danger
          busy={busy}
          onCancel={() => setRemoving(null)}
          onConfirm={() => void removeBot()}
          returnFocusTo={removing.returnTo}
        >
          <p className={page.note}>
            {t("peerRooms.room.remove.body")}
          </p>
        </ConfirmDialog>
      )}
      {leaving && (
        <ConfirmDialog
          tag={t("peerRooms.room.leave.tag")}
          title={t("peerRooms.room.leave.title", { title })}
          confirmLabel={t("peerRooms.room.leave.confirm")}
          danger
          busy={busy}
          onCancel={() => setLeaving(null)}
          onConfirm={() => void leave()}
          returnFocusTo={leaving.returnTo}
        >
          <p className={page.note}>
            {t("peerRooms.room.leave.body", { host: hostName })}
          </p>
        </ConfirmDialog>
      )}
        </>
      }
    >
      {head === null ? (
        offline || readError ? (
          <p className={styles.notice} data-testid="peer-room-offline">
            {offline
              ? t("peerRooms.room.offline", { host: hostName })
              : t("peerRooms.room.readFailed")}
          </p>
        ) : (
          <Loader kind="acquire" label={t("peerRooms.room.loading")} testId="room-loading" />
        )
      ) : (
          <section className={styles.talk} aria-label={t("peerRooms.room.conversation")}>
            <div ref={msgsRef} className={chat.log} data-testid="room-messages" {...logLook}>
              {moreBefore ? (
                <button type="button" className={page.ghost} onClick={() => void loadOlder()}>
                  {t("peerRooms.room.showEarlier")}
                </button>
              ) : (
                head.read_from > 1 && (
                  <p className={styles.joined} data-testid="peer-room-joined">
                    {t("peerRooms.room.joined")}
                  </p>
                )
              )}
              {withheld > 0 && (
                <p className={page.note}>
                  {t("peerRooms.room.withheld", { count: withheld, n: String(withheld) })}
                </p>
              )}
              {messages.length === 0 && outbox.length === 0 && (
                <div className={`${chat.center} ${styles.empty}`} data-testid="room-empty">
                  <b>{t("peerRooms.room.empty.title")}</b>
                  <span>
                    {pickable.length
                      ? t("peerRooms.room.empty.pick")
                      : t("peerRooms.room.empty.write")}
                  </span>
                </div>
              )}
              {messages.map((m) => {
                const byMe = m.author.mine && m.author.kind !== "bot";
                const asked = bySeq.get(m.seq) ?? [];
                const receipt = roomReceipt(
                  asked.map((d) => d.state),
                  true, // the host is always there
                  m.seq,
                  reads?.people,
                );
                const sentTo = m.to.map((h) => names.get(h)).filter(Boolean);
                const myBot =
                  m.author.mine && m.author.kind === "bot"
                    ? mineByName.get(m.author.name ?? "")
                    : undefined;
                const mySession = myBot?.session_key ? sessionPathFromKey(myBot.session_key) : null;
                return (
                  <MessageBlock
                    key={m.seq}
                    side={m.author.kind === "bot" ? "bot" : byMe ? "mine" : "person"}
                    avatar={
                      m.author.kind === "bot"
                        ? { kind: "agent" }
                        : byMe
                          ? myAvatar
                          : m.author.kind === "host"
                            ? { kind: "peer" }
                            : { kind: "who", name: remoteAuthor(m, hostName) }
                    }
                    name={remoteAuthor(m, hostName)}
                    facts={
                      <>
                        {m.author.kind === "host" && <Stamp>{t("peerRooms.room.stamp.host")}</Stamp>}
                        {m.author.kind === "bot" &&
                          (m.author.mine ? (
                            <Stamp tone="ok">{t("peerRooms.room.stamp.yourBot")}</Stamp>
                          ) : (
                            <Stamp>{t("peerRooms.room.stamp.botOf", { host: hostName })}</Stamp>
                          ))}
                        {!byMe && (
                          <time className={pane.messageTimestamp} dateTime={new Date(m.ts * 1000).toISOString()}>
                            {clock(m.ts)}
                          </time>
                        )}
                        {sentTo.length > 0 && (
                          <span className={styles.sentTo}>
                            {t("peerRooms.room.sentTo", { names: sentTo.map((n) => `@${n}`).join(" ") })}
                          </span>
                        )}
                      </>
                    }
                    data-seq={m.seq}
                  >
                    {m.author.mine && m.author.kind === "bot" && (
                      <p className={styles.did} data-testid="my-bot-answer">
                        {t("peerRooms.room.runsHere")}
                        {mySession && (
                          <>
                            {" · "}
                            <Link to={mySession}>{t("peerRooms.room.openSession")}</Link>
                          </>
                        )}
                      </p>
                    )}
                    {m.text && (
                      <FoldedText text={m.text} newest={m.seq === messages[messages.length - 1].seq}>
                      {m.author.kind === "bot" ? (
                        // A bot answers in Markdown (#2527), through the same safe renderer: no
                        // raw HTML, no image loads, http(s)/mailto links only.
                        <div className={styles.txtMd} data-testid="room-bot-markdown">
                          <Markdown text={m.text} />
                        </div>
                      ) : (
                        <div className={`${chat.txt} ${chat.prose}`}>{m.text}</div>
                      )}
                      </FoldedText>
                    )}
                    {m.files.length > 0 && (
                      <div className={styles.msgFiles} data-testid="room-files">
                        {m.files.map((name, i) => (
                          <span key={i} className={compose.pill} title={t("peerRooms.room.fileNameOnly", { name })}>
                            <Paperclip size={14} aria-hidden />
                            <span className={compose.pn}>{t("peerRooms.room.fileNameOnly", { name })}</span>
                          </span>
                        ))}
                      </div>
                    )}
                    {byMe && (
                      <ReadBy
                        time={<time dateTime={new Date(m.ts * 1000).toISOString()}>{clock(m.ts)}</time>}
                        state={receipt}
                        label={receiptWords(t, receipt)}
                        rows={readerRows(
                          m.seq,
                          reads?.people ?? [],
                          asked.map((d) => ({
                            key: d.bot,
                            name: names.get(d.bot) || "a bot",
                            state: d.state,
                          })),
                          (r) => r.name ?? hostName,
                        )}
                        more={reads?.more}
                        words={readerWords(t)}
                      />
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
                            <OnIt nick={names.get(d.bot) || t("peerRooms.room.aBot")} line={line} />
                          ) : (
                            <p className={styles.who}>
                              <b>{names.get(d.bot) || t("peerRooms.room.aBot")}</b>
                              <Stamp tone={line.tone}>{line.label}</Stamp>
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </MessageBlock>
                );
              })}
              {outbox.map((e) => {
                const line = outboxLine(e, hostName);
                return (
                  <MessageBlock
                    key={e.key}
                    side="mine"
                    avatar={myAvatar}
                    name={t("peerRooms.room.you")}
                    facts={
                      <>
                        <time className={pane.messageTimestamp} dateTime={new Date(e.ts * 1000).toISOString()}>
                          {clock(e.ts)}
                        </time>
                        {e.toNames.length > 0 && (
                          <span className={styles.sentTo}>
                            {t("peerRooms.room.sentTo", { names: e.toNames.map((n) => `@${n}`).join(" ") })}
                          </span>
                        )}
                        {e.state !== "sending" && <Stamp tone="warn">{line.stamp}</Stamp>}
                      </>
                    }
                    data-outbox={e.state}
                    data-testid="peer-room-outbox"
                  >
                    <div className={`${chat.txt} ${chat.prose}`}>{e.text}</div>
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
                            {t("peerRooms.room.checkAgain")}
                          </button>
                        ) : (
                          <>
                            <button
                              type="button"
                              className={styles.rowBtn}
                              onClick={() => void send(e, true)}
                            >
                              {t("peerRooms.room.sendAgain")}
                            </button>
                            <button
                              type="button"
                              className={styles.rowBtn}
                              onClick={() => {
                                putOutbox((have) => have.filter((x) => x.key !== e.key));
                                setStatus(keep("peerRooms.room.stoppedTracking"));
                              }}
                            >
                              {t("peerRooms.room.stopTracking")}
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </MessageBlock>
                );
              })}
              <div ref={endRef} />
            </div>
            <form
              className={compose.compose}
              onSubmit={(ev) => {
                ev.preventDefault();
                submit();
              }}
              data-testid="peer-room-composer"
            >
              <div className={compose.fields}>
              {bots.length > 0 && (
                <div className={styles.toRow} role="group" aria-label={t("peerRooms.room.to")}>
                  <span className={styles.toLabel} aria-hidden="true">
                    {t("peerRooms.room.to")}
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
                      <span key={b.handle} className={styles.toOff} title={t("peerRooms.room.onlyOwnerTitle")}>
                        {t("peerRooms.room.onlyOwner", { name: b.name ?? "" })}
                      </span>
                    ),
                  )}
                </div>
              )}
              <textarea
                ref={boxRef}
                className={compose.textarea}
                value={draft}
                rows={2}
                maxLength={20000}
                placeholder={
                  offline
                    ? t("peerRooms.room.hostOffline", { host: hostName })
                    : t("peerRooms.room.writePlaceholder")
                }
                aria-label={t("peerRooms.room.message")}
                onChange={(ev) => setDraft(ev.target.value)}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
                    ev.preventDefault();
                    submit();
                  }
                }}
              />
              </div>
              <div className={`${compose.row} ${pane.composeRow}`}>
                <span className={`${compose.spacer} ${pane.composeNote}`} />
                <button type="submit" className={`${compose.send} shine`} disabled={!draft.trim()}>
                  <Send size={15} aria-hidden />
                  <span className={pane.actionLabel}>
                  {goesTo.length === 1
                    ? t("peerRooms.room.sendTo", { name: String(names.get(goesTo[0])) })
                    : goesTo.length > 1
                      ? t("peerRooms.room.sendToBots", { n: String(goesTo.length) })
                      : t("peerRooms.room.send")}
                  </span>
                </button>
              </div>
            </form>
          </section>
      )}
    </RoomPane>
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
  const t = useT();
  const items: RowMenuEntry[] = [];
  const session = bot.session_key ? sessionPathFromKey(bot.session_key) : null;
  if (session)
    items.push({
      key: "open",
      label: t("peerRooms.room.openSession"),
      icon: <ExternalLink size={14} />,
      onSelect: () => onOpen(session),
    });
  const only = bot.answers_to === "only_me";
  items.push(
    {
      key: "answers",
      label: only ? t("peerRooms.menu.answerEveryone") : t("peerRooms.menu.answerOnlyMe"),
      hint: only ? t("peerRooms.menu.nowOnlyYou") : t("peerRooms.menu.nowEveryone"),
      icon: <MessageSquare size={14} />,
      data: { "data-testid": "my-bot-answers" },
      onSelect: () => onAnswers(only ? "everyone" : "only_me"),
    },
    {
      key: "guardrails",
      label: t("peerRooms.menu.guardrails"),
      hint: bot.guardrails ? t("peerRooms.menu.nowOwnGuardrails") : t("peerRooms.menu.nowRoomOnly"),
      icon: <ShieldCheck size={14} />,
      data: { "data-testid": "my-bot-guardrails" },
      onSelect: onGuardrails,
    },
    "separator",
    {
      key: "remove",
      label: t("peerRooms.menu.takeOut"),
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
      sheetTitle={t("peerRooms.menu.sheetTitle")}
      label={t("peerRooms.room.botOptions", { name: bot.nickname })}
      ownerRef={ownerRef}
      onClose={onClose}
    />
  );
}
