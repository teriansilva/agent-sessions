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
import {
  Archive,
  ArchiveRestore,
  Bot,
  Globe,
  List,
  Paperclip,
  Pencil,
  Share2,
  Trash2,
} from "lucide-react";

import { useBrand } from "../app/brand";
import { useConfig } from "../app/config";
import { useOperatorAvatarSrc } from "../lib/operatorAvatar";
import { useApiLogProps } from "../theme/apiLookStore";
import { showRoomSessions } from "../lib/showRoomSessions";
import { ApiError, api } from "../lib/api";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { NEW_SESSION_PATH, ROOMS_PATH, ROOM_ID_RE } from "../lib/routes";
import { sessionPathFromKey } from "../lib/format";
import { useEngineRoster } from "../app/engineRoster";
import type { AnswersTo, Room, RoomDispatch, RoomMember, RoomMessage } from "../types/rooms";
import { Loader } from "../components/hud/Loader";
import { Stamp } from "../components/hud/Meters";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { AddBot } from "../components/rooms/AddBot";
import { InvitePeerDialog } from "../components/rooms/InvitePeer";
import { RoomLinkDialog } from "../components/rooms/RoomLinkDialog";
import { BotBackground } from "../components/rooms/BotBackground";
import { FoldedText } from "../components/rooms/FoldedText";
import { OnIt } from "../components/rooms/OnIt";
import { ReadBy } from "../components/chat/ReadBy";
import { type Reads, readerRows, roomReceipt } from "../components/chat/receipt";
import { useSeen } from "../components/chat/useSeen";
import { BotTurn } from "../components/rooms/BotTurn";
import { PeopleList } from "../components/rooms/PeopleList";
import { RoomComposer } from "../components/rooms/RoomComposer";
import { MessageBlock } from "../components/rooms/MessageBlock";
import { RoomPane } from "../components/rooms/RoomPane";
import { operatorAvatarSpec } from "../components/chat/avatarSpec";
import type { HeadAction } from "../components/terminal/HeadActions";
import chat from "../components/chat/ChatPane.module.css";
import paneCss from "../components/structured/StructuredPane.module.css";
import { PeerGlyph } from "../components/federation/PeerBadge";
import { QuestionDock } from "../components/structured/QuestionDock";
import { DecisionDock, QuestionDockTarget } from "../components/structured/questionDockContext";
import { useDecisionDock } from "../components/structured/useDecisionDock";
import { UploadImage } from "../components/templates/UploadImage";
import compose from "../components/terminal/Compose.module.css";
import { Markdown } from "../components/structured/Markdown";
import { GuardrailsDialog, RoomTitleDialog } from "../components/rooms/RoomDialogs";
import {
  DEFAULT_BOT_GUARDRAILS,
  DEFAULT_ROOM_GUARDRAILS,
  botGuardrailsHint,
  guardrailsGist,
  guardrailsTakeEffect,
  roomGuardrailsHint,
} from "../lib/roomGuardrails";
import {
  addressable,
  addressedLine,
  bots,
  clock,
  dispatchLine,
  readerWords,
  receiptWords,
  underWay,
  visitors,
  instanceOf,
  isOpen,
  leftLine,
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

const message = (e: unknown): Said =>
  e instanceof ApiError || e instanceof Error ? e.message : keep("rooms.common.requestFailed");

const POLL_MS = 3000;
/** Pages one poll drains before it lets the next poll go on (50 messages each). */
const DRAIN_MAX = 20;

type Translate = (id: string, values?: Record<string, unknown>) => string;

/** The confirm dialog's words for each kind: `nick` is the member's nickname ("" for the room). */
function confirmText(
  t: Translate,
  kind: Confirm["kind"],
  nick: string,
  product: string,
): { tag: string; title: string; label: string; note: string } {
  switch (kind) {
    case "remove":
      return {
        tag: t("rooms.confirm.removeTag"),
        title: t("rooms.confirm.removeTitle", { nick }),
        label: t("rooms.confirm.removeLabel"),
        note: t("rooms.confirm.removeNote"),
      };
    case "removePeerBot":
      return {
        tag: t("rooms.confirm.removeTag"),
        title: t("rooms.confirm.removeTitle", { nick }),
        label: t("rooms.confirm.removeLabel"),
        note: t("rooms.confirm.removePeerBotNote", { product }),
      };
    case "skip":
      return {
        tag: t("rooms.confirm.skipTag"),
        title: t("rooms.confirm.skipTitle", { nick }),
        label: t("rooms.confirm.skipTag"),
        note: t("rooms.confirm.skipNote"),
      };
    case "archive":
      return {
        tag: t("rooms.confirm.archiveTag"),
        title: t("rooms.confirm.archiveTitle"),
        label: t("rooms.confirm.archiveLabel"),
        note: t("rooms.confirm.archiveNote"),
      };
    case "end":
      return {
        tag: t("rooms.confirm.endTag"),
        title: t("rooms.confirm.endTitle", { nick }),
        label: t("rooms.confirm.endTag"),
        note: t("rooms.confirm.endNote"),
      };
    case "delete":
      return {
        tag: t("rooms.confirm.deleteTag"),
        title: t("rooms.confirm.deleteTitle"),
        label: t("rooms.confirm.deleteLabel"),
        note: t("rooms.confirm.deleteNote"),
      };
  }
}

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
  const brand = useBrand();
  const navigate = useNavigate();
  const valid = ROOM_ID_RE.test(roomId);
  useEngineRoster(); // re-render when the roster loads: it says which agents can skip approvals

  const [room, setRoom] = useState<Room | null>(null);
  const [missing, setMissing] = useState(false);
  const [messages, setMessages] = useState<RoomMessage[]>([]);
  const [dispatches, setDispatches] = useState<Record<string, RoomDispatch>>({});
  const [moreBefore, setMoreBefore] = useState(false);
  const [error, setError] = useState<Said>("");
  const [status, setStatus] = useState<Said>("");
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
  const msgsRef = useRef<HTMLDivElement>(null);
  // Who has read how far (#2866): a poll names the block this page holds and gets a changed one.
  const [reads, setReads] = useState<Reads | null>(null);
  const readsTag = useRef("");
  /** Who is in the room, as the last room read showed it: a bot or a person can join, leave or
   *  come online without a message, so the poll asks whether this moved. */
  const rosterTag = useRef("");
  const putReads = useCallback((next: Reads | undefined) => {
    if (!next) return;
    readsTag.current = next.tag;
    setReads(next);
  }, []);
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
        // The tag of THIS answer: if the read fails, the next poll still finds a change.
        if (next.roster !== undefined) rosterTag.current = next.roster;
        setRoom(next);
        putDispatches((have) => mergeDispatches(have, next.dispatches ?? []));
      }, fail),
    [roomId, fail, putDispatches],
  );

  /** The newest page. The first read also sets the poll's cursor to the page's last message. */
  const loadNewest = useCallback(
    () =>
      api.roomMessages(roomId, { reads: readsTag.current }).then((p) => {
        if (!alive.current) return;
        putReads(p.reads);
        putMessages(p.messages);
        putDispatches((have) => mergeDispatches(have, [...p.dispatches, ...p.open]));
        setMoreBefore(p.more_before);
        if (!loaded.current) {
          loaded.current = true;
          cursor.current = p.messages[p.messages.length - 1]?.seq ?? 0;
        }
        setError("");
      }, fail),
    [roomId, fail, putMessages, putDispatches, putReads],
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
          const p = await api.roomMessages(roomId, {
            after: cursor.current,
            reads: readsTag.current,
            roster: rosterTag.current,
          });
          if (!alive.current) return;
          if (n === 0 && p.roster !== undefined) void loadRoom();
          putReads(p.reads);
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
  }, [valid, missing, roomId, loadNewest, loadRoom, putMessages, putDispatches, putReads, settle]);

  // Follow the conversation: a new message scrolls into view.
  const count = messages.length;
  useEffect(() => {
    endRef.current?.scrollIntoView?.({ block: "end" });
  }, [count]);

  // How far this operator has read (#2866); an archived room moves no position.
  const report = useCallback((seq: number) => api.roomSeen(roomId, seq), [roomId]);
  useSeen(msgsRef, count, valid && room && !room.archived ? report : null);

  // Until the readers are known, other people in the room rule out "everyone".
  const others = peers(room).length + visitors(room).length > 0;
  const names = useMemo(() => {
    const by = new Map<string, RoomMember>();
    for (const m of room?.members ?? []) by.set(m.id, m);
    return by;
  }, [room]);
  // Someone reads along whom the people list doesn't have yet (a visitor who just gave a name):
  // read the list again, once per newcomer.
  const newcomer = reads?.people.find((p) => !p.left && !names.has(p.id))?.id;
  const roomRead = room !== null;
  useEffect(() => {
    if (roomRead && newcomer) void loadRoom();
  }, [roomRead, newcomer, loadRoom]);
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
  const logLook = useApiLogProps();
  const config = useConfig();
  const avatarSrc = useOperatorAvatarSrc(config?.avatar);
  const myAvatar = operatorAvatarSpec(avatarSrc, config?.operator_name || config?.username);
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

  const setSendNow = async (on: boolean) => {
    setError("");
    try {
      const next = await api.patchRoom(roomId, { send_now: on });
      if (!alive.current) return;
      setRoom((have) => (have ? { ...have, send_now: next.send_now } : have));
      const left = on ? 0 : (next.on_the_way ?? 0);
      if (left) setStatus(keep("rooms.room.sendNowOffLeft", { count: left, n: String(left) }));
      else setStatus(keep(on ? "rooms.room.sendNowOn" : "rooms.room.sendNowOff"));
    } catch (e) {
      fail(e);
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
        setStatus(keep("rooms.room.stillUnknown"));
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
      const name = member.nickname;
      setStatus(
        n === 0
          ? here
            ? keep("rooms.room.peerBotsNoneStay", { name })
            : keep("rooms.room.peerBotsNone", { name })
          : here > n
            ? keep("rooms.room.peerBotsUpToStay", { name, count: n, n: String(n) })
            : keep("rooms.room.peerBotsUpTo", { name, count: n, n: String(n) }),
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
        setStatus(keep("rooms.room.peerBotLeft", { nick: confirm.member.nickname }));
        await loadRoom();
        await loadNewest();
      } else if (confirm.kind === "remove") {
        await api.removeRoomBot(roomId, confirm.member.id);
        setStatus(keep("rooms.room.botLeft", { nick: confirm.member.nickname }));
        await loadRoom();
        await loadNewest();
      } else if (confirm.kind === "skip") {
        await api.patchRoomBot(roomId, confirm.member.id, { skip_approvals: true });
        setStatus(keep("rooms.room.skipsNow", { nick: confirm.member.nickname }));
        await loadRoom();
      } else if (confirm.kind === "end") {
        await api.endRoomPeer(roomId, confirm.member.grant_id ?? "");
        setStatus(keep("rooms.room.accessEnded", { name: confirm.member.nickname }));
        await loadRoom();
      } else if (confirm.kind === "archive") {
        setRoom(await api.patchRoom(roomId, { archived: true }));
        setStatus(keep("rooms.room.archivedNow"));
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
          <h1 className={page.h1}>{t("rooms.room.missingTitle")}</h1>
          <p className={page.note}>{t("rooms.room.missingNote")}</p>
          <div className={page.btnRow}>
            <Link className={page.ghost} to={ROOMS_PATH}>
              {t("rooms.room.allRooms")}
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const confirmWords = confirm
    ? confirmText(t, confirm.kind, "member" in confirm ? confirm.member.nickname : "", brand.name)
    : null;

  // The list offers a room as a filter while the room is open and has a session of this instance.
  const hasSessions = !!room && !archived && bots(room).some((b) => b.session_key);
  const actions: HeadAction[] = !room
    ? []
    : archived
      ? [
          {
            id: "restore",
            label: t("rooms.room.restore"),
            aria: t("rooms.room.restore"),
            title: t("rooms.room.archivedNote"),
            icon: <ArchiveRestore size={13} aria-hidden="true" />,
            run: () =>
              void api.patchRoom(roomId, { archived: false }).then((r) => {
                setRoom(r);
                setStatus(keep("rooms.room.restored"));
                void loadRoom();
              }, fail),
          },
          {
            id: "delete",
            label: t("rooms.room.delete"),
            aria: t("rooms.room.delete"),
            title: t("rooms.confirm.deleteNote"),
            icon: <Trash2 size={13} aria-hidden="true" />,
            run: (from) => setConfirm({ kind: "delete", returnTo: from ?? null }),
          },
        ]
      : [
          {
            id: "add-bot",
            label: t("rooms.room.addBot"),
            aria: t("rooms.room.addBot"),
            title: t("rooms.room.addBot"),
            icon: <Bot size={13} aria-hidden="true" />,
            run: (from) => setAdding({ returnTo: from ?? null }),
          },
          {
            id: "share",
            label: t("sessions.share.label"),
            aria: t("rooms.pane.share"),
            title: t("rooms.pane.share"),
            icon: <Share2 size={13} aria-hidden="true" />,
            // Never runs: an action with `menu` opens its menu, or is drawn as a group once folded.
            run: () => {},
            menu: [
              {
                id: "public-link",
                label: t("rooms.room.publicLink"),
                aria: t("rooms.room.publicLink"),
                title: t("rooms.room.publicLink"),
                icon: <Globe size={13} aria-hidden="true" />,
                run: (from) => setLinking({ returnTo: from ?? null }),
              },
              {
                id: "invite",
                label: t("rooms.room.invitePeer"),
                aria: t("rooms.room.invitePeer"),
                title: t("rooms.room.invitePeer"),
                icon: <PeerGlyph size={13} />,
                run: (from) => setInviting({ returnTo: from ?? null }),
              },
            ],
          },
          ...(hasSessions
            ? [
                {
                  id: "sessions",
                  label: t("rooms.pane.sessions"),
                  aria: t("rooms.pane.sessions"),
                  title: t("rooms.pane.sessionsTitle"),
                  icon: <List size={13} aria-hidden="true" />,
                  run: () => {
                    showRoomSessions(roomId);
                    navigate(NEW_SESSION_PATH);
                  },
                },
              ]
            : []),
          {
            id: "rename",
            label: t("rooms.common.rename"),
            aria: t("rooms.common.rename"),
            title: t("rooms.common.rename"),
            icon: <Pencil size={13} aria-hidden="true" />,
            run: (from) => setRenaming({ returnTo: from ?? null }),
          },
          {
            id: "archive",
            label: t("rooms.room.archive"),
            aria: t("rooms.room.archive"),
            title: t("rooms.confirm.archiveNote"),
            icon: <Archive size={13} aria-hidden="true" />,
            run: (from) => setConfirm({ kind: "archive", returnTo: from ?? null }),
          },
        ];

  return (
    <RoomPane
      testId="room-page"
      error={error ? said(t, error) : ""}
      status={said(t, status)}
      title={room?.title ?? t("rooms.room.titleFallback")}
      fact={
        archived
          ? t("rooms.common.archived")
          : room && peers(room).length > 0
            ? t("rooms.room.hostedShared", {
                count: peers(room).length,
                n: String(peers(room).length),
              })
            : t("rooms.room.hostedHere")
      }
      actions={actions}
      people={
        room && {
          count: String(room.members.filter((m) => m.left === null).length),
          body: (
            <>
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
                  {t("rooms.room.addBot")}
                </button>
              </div>
            )}
            <section
              className={styles.guard}
              aria-label={t("rooms.room.guardrails")}
              data-testid="room-guardrails"
            >
              <h2 className={styles.peopleHead}>{t("rooms.room.guardrails")}</h2>
              <p className={styles.guardText} data-testid="room-guardrails-gist">
                {room.guardrails
                  ? guardrailsGist(room.guardrails)
                  : t("rooms.room.guardrailsNone")}
              </p>
              {!archived && (
                <button
                  type="button"
                  className={page.ghost}
                  onClick={(e) => setGuarding({ member: null, returnTo: e.currentTarget })}
                  data-testid="room-guardrails-edit"
                >
                  {room.guardrails ? t("rooms.room.guardrailsEdit") : t("rooms.room.guardrailsSet")}
                </button>
              )}
            </section>
            </>
          ),
        }
      }
      dialogs={
        <>
      {adding && room && (
        <AddBot
          room={room}
          returnFocusTo={adding.returnTo}
          onCancel={() => setAdding(null)}
          onAdded={(member) => {
            setAdding(null);
            setStatus(keep("rooms.room.botJoined", { nick: member.nickname }));
            void loadRoom();
          }}
        />
      )}
      {guarding && room && (
        <GuardrailsDialog
          tag={guarding.member ? `@${guarding.member.nickname}` : t("rooms.room.guardrails")}
          value={room.title}
          title={
            guarding.member
              ? t("rooms.room.guardrailsFor", { nick: guarding.member.nickname })
              : t("rooms.room.guardrailsDialogTitle")
          }
          initial={(guarding.member ? guarding.member.guardrails : room.guardrails) ?? ""}
          label={
            guarding.member
              ? t("rooms.room.guardrailsFor", { nick: guarding.member.nickname })
              : t("rooms.room.guardrails")
          }
          hint={guarding.member ? botGuardrailsHint() : roomGuardrailsHint()}
          placeholder={
            guarding.member ? t("rooms.room.botGuardrailsPlaceholder") : t("rooms.room.guardrailsPlaceholder")
          }
          defaultText={guarding.member ? DEFAULT_BOT_GUARDRAILS : DEFAULT_ROOM_GUARDRAILS}
          note={
            guarding.member
              ? t("rooms.room.botGuardrailsNote", { effect: guardrailsTakeEffect() })
              : t("rooms.room.guardrailsNote", { effect: guardrailsTakeEffect() })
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
                  ? keep("rooms.room.botGuardrailsSaved", { nick: who.nickname })
                  : keep("rooms.room.botGuardrailsRemoved", { nick: who.nickname })
                : text
                  ? keep("rooms.room.guardrailsSaved")
                  : keep("rooms.room.guardrailsRemoved"),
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
              member.read_from && member.read_from > 1
                ? keep("rooms.room.peerJoinedFromHere", { name: member.nickname })
                : keep("rooms.room.peerJoinedFromStart", { name: member.nickname }),
            );
            void loadRoom();
          }}
        />
      )}
      {confirm && confirmWords && (
        <ConfirmDialog
          tag={confirmWords.tag}
          title={confirmWords.title}
          confirmLabel={confirmWords.label}
          danger={confirm.kind !== "archive"}
          busy={busy}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void confirmed()}
          returnFocusTo={confirm.returnTo}
        >
          <p className={page.note}>{confirmWords.note}</p>
        </ConfirmDialog>
      )}
        </>
      }
    >
      {room === null ? (
        <Loader kind="acquire" label={t("rooms.room.loading")} testId="room-loading" />
      ) : (
          <section className={styles.talk} aria-label={t("rooms.room.conversation")}>
            {/* ONE decision dock for the room (#2668 P2): every bot turn's request lands in it,
                above the composer, so a request never scrolls away with the conversation. */}
            <DecisionDock.Provider value={roomDock}>
            <QuestionDockTarget.Provider value={roomDockEl}>
            <div ref={msgsRef} className={chat.log} data-testid="room-messages" {...logLook}>
              {moreBefore && (
                <button type="button" className={page.ghost} onClick={() => void loadOlder()}>
                  {t("rooms.room.showEarlier")}
                </button>
              )}
              {messages.length === 0 && (
                <div className={`${chat.center} ${styles.empty}`} data-testid="room-empty">
                  <b>{bots(room).length === 0 ? t("rooms.room.emptyAlone") : t("rooms.room.emptyQuiet")}</b>
                  <span>
                    {bots(room).length === 0
                      ? t("rooms.room.emptyAloneNote")
                      : t("rooms.room.emptyQuietNote")}
                  </span>
                  {bots(room).length === 0 && !archived && (
                    <button
                      type="button"
                      className={page.ghost}
                      onClick={(e) => setAdding({ returnTo: e.currentTarget })}
                      data-testid="room-empty-add"
                    >
                      {t("rooms.room.addBot")}
                    </button>
                  )}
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
                const receipt = roomReceipt(asked.map((d) => d.state), others, m.seq, reads?.people);
                const sentTo = addressedLine(m, names);
                const ran = toolsLine(m);
                // A paired instance's bot answered on its owner's instance (#2597).
                const did = isVisitor
                  ? ran
                    ? t("rooms.room.answeredOnRan", { instance: instanceOf(author, room), ran })
                    : t("rooms.room.answeredOn", { instance: instanceOf(author, room) })
                  : ran;
                const session = author?.session_key ? sessionPathFromKey(author.session_key) : null;
                return (
                  <MessageBlock
                    key={m.seq}
                    side={isBot ? "bot" : mine ? "mine" : "person"}
                    avatar={
                      isBot
                        ? { kind: "agent" }
                        : mine
                          ? myAvatar
                          : isPeer
                            ? { kind: "peer" }
                            : author
                              ? { kind: "who", name: author.nickname }
                              : { kind: "unknown" }
                    }
                    // The operator is always "You" (the server stores that word, #2614 L2): said in
                    // the active language, like the people list.
                    name={mine ? t("rooms.people.you") : (author?.nickname ?? t("rooms.room.someone"))}
                    facts={
                      <>
                        {isVisitor ? (
                          <Stamp>{author?.left ? t("rooms.room.botLeftStamp") : instanceOf(author, room)}</Stamp>
                        ) : (
                          isBot && (
                            <Stamp>{author?.left ? t("rooms.room.botLeftStamp") : t("rooms.room.botYours")}</Stamp>
                          )
                        )}
                        {isPeer && <Stamp>{author?.left ? t("rooms.room.peerLeftStamp") : t("rooms.room.peer")}</Stamp>}
                        {isGuest && <Stamp>{t("rooms.room.visitorStamp")}</Stamp>}
                        {!mine && (
                          <time className={paneCss.messageTimestamp} dateTime={new Date(m.ts * 1000).toISOString()}>
                            {clock(m.ts)}
                          </time>
                        )}
                        {sentTo && <span className={styles.sentTo}>{sentTo}</span>}
                      </>
                    }
                    data-seq={m.seq}
                  >
                    {did && (
                      // What the bot ran for this answer: the count stays with the answer; the
                      // list itself is the session's history.
                      <p className={styles.did} data-testid="room-tools">
                        {did}
                        {session && (
                          <>
                            {" · "}
                            <Link to={session}>{t("rooms.common.openSession")}</Link>
                          </>
                        )}
                      </p>
                    )}
                    {m.text && (
                      <FoldedText text={m.text} newest={m.seq === messages[messages.length - 1].seq}>
                      {isBot ? (
                        // A bot answers in Markdown (#2527): the structured pane's safe renderer.
                        <div className={styles.txtMd} data-testid="room-bot-markdown">
                          <Markdown text={m.text} />
                        </div>
                      ) : (
                        <div className={`${chat.txt} ${chat.prose}`}>{m.text}</div>
                      )}
                      </FoldedText>
                    )}
                    {background.watched.has(m.seq) && (
                      <BotBackground
                        sessionKey={background.watched.get(m.seq)!}
                        onNone={() => release(m.seq)}
                      />
                    )}
                    {background.waiting.has(m.seq) && (
                      <p className={styles.did} data-testid="room-background-waiting">
                        {t("rooms.room.backgroundWaiting")}
                        {session && (
                          <>
                            {" · "}
                            <Link to={session}>{t("rooms.common.openSession")}</Link>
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
                      <ReadBy
                        time={<time dateTime={new Date(m.ts * 1000).toISOString()}>{clock(m.ts)}</time>}
                        state={receipt}
                        label={receiptWords(t, receipt)}
                        rows={readerRows(
                          m.seq,
                          reads?.people ?? [],
                          asked.map((d) => ({
                            key: d.id,
                            name: names.get(d.target)?.nickname ?? "the bot",
                            state: d.state,
                          })),
                          (r) => r.name ?? "",
                        )}
                        more={reads?.more}
                        words={readerWords(t)}
                      />
                    )}
                    {asked.map((d) => {
                      const target = names.get(d.target);
                      const nick = target?.nickname ?? t("rooms.room.theBot");
                      const gone = target?.left ? leftLine(d, nick) : null;
                      if (gone)
                        return (
                          <p key={d.id} className={styles.gone} data-dispatch={d.state}>
                            {gone}
                          </p>
                        );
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
                          className={
                            live.has(d.id)
                              ? styles.dispatch
                              : underWay(d)
                                ? styles.onIt
                                : `${styles.dispatch} ${styles.missed}`
                          }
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
                                {t("rooms.room.sendAgain")}
                              </button>
                            )}
                            {line.action === "check" && (
                              <button
                                type="button"
                                className={styles.rowBtn}
                                disabled={acting === d.id}
                                onClick={() => void act(d, "check")}
                              >
                                {t("rooms.room.checkAgain")}
                              </button>
                            )}
                            {to && (
                              <Link className={styles.rowBtn} to={to}>
                                {t("rooms.common.openSession")}
                              </Link>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </MessageBlock>
                );
              })}
              <div ref={endRef} />
            </div>
            </QuestionDockTarget.Provider>
            </DecisionDock.Provider>
            <QuestionDock dock={roomDock} dockRef={setRoomDockEl} />
            {archived ? (
              <p className={`${page.note} ${styles.readOnly}`}>{t("rooms.room.archivedNote")}</p>
            ) : (
              <RoomComposer
                roomId={roomId}
                canAddress={canAddress}
                onPosted={posted}
                onFail={fail}
                onRefused={() => void loadRoom()}
                sendNow={!!room.send_now}
                onSendNow={(on) => void setSendNow(on)}
              />
            )}
          </section>
      )}
    </RoomPane>
  );
}
