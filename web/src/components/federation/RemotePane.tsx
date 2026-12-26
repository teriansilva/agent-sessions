import { Copy, Ellipsis, KeyRound, StickyNote } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { refreshRemoteShares, useRemoteShares } from "../../app/remoteShares";
import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  PEER_ATTACHMENTS_MAX,
  PEER_FILE_MAX,
  forgetRemoteShare,
  offers,
  readRemoteAlwaysSendNow,
  remoteAutoSendNowTarget,
  remoteSentKey,
  uploadRemoteFile,
  writeRemoteAlwaysSendNow,
} from "../../lib/remoteTools";
import { SESSIONS_PATH } from "../../lib/routes";
import { appendSent, confirmOperation, readSent, type SentMessage } from "../../lib/sentHistory";
import {
  REMOTE_EVENTS_WAIT_S,
  REMOTE_GONE,
  REMOTE_RETRY_MS,
  abortablePause as pause,
  SUGGEST_UNCONFIRMED,
  SUGGESTION_POLL_OWN_MS,
  composerState,
  deliveryLine,
  draftKey,
  grantEnds,
  inputLevel,
  ownSuggestionLine,
  pendingOps,
  reconcilePlan,
  reloadNotices,
  remoteAccessWords,
  remoteOfflineText,
  remotePaneBadge,
  remotePaneInit,
  remotePaneReduce,
  remoteTurnView,
  remoteTurns,
  remoteViewOnlyText,
  settlesRecord,
  shareKind,
  shortTime,
  writeFailure,
  type InputLevel,
  type OutboxRow,
} from "../../lib/federation";
import {
  ACCESS_POLL_MS,
  NOTES_QUERY,
  accessFoot,
  WITHDRAW_UNCONFIRMED,
  accessFailure,
  accessStatusIsOlder,
  answerSignature,
  lockedAnswer,
  attemptKey,
  heldAttempt,
  cleanAccessStatus,
  cleanDecisions,
  cleanRequests,
  decisionAnswered,
  decisionCard,
  decisionFailed,
  mayGive,
  notesInit,
  notesReduce,
  ownerHereLine,
  remoteMenu,
  seenOf,
  settledShown,
  threadOf,
  type AccessStatus,
  type RemoteRequest,
  type SeenRequest,
} from "../../lib/federationTogether";
import { Avatar } from "../chat/Avatar";
import { MessageFoot, Receipt } from "../chat/Receipt";
import { type Reads, remoteReceipt } from "../chat/receipt";
import { SESSION_ROWS, useSeen } from "../chat/useSeen";
import { readerWords } from "../rooms/roomModel";
import { ShareTurn } from "../../share/Turns";
import viewer from "../../share/ShareViewer.module.css";
import { Led } from "../hud/Meters";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import btn from "../ui/actionButton.module.css";
import menu from "../ui/menu.module.css";
import { AskAccessDialog } from "./AskAccessDialog";
import { ContinueHereDialog } from "./ContinueHereDialog";
import { NotesDrawer } from "./NotesDrawer";
import { PeerDecisionCard, SettledDecisionCard, type AnswerState } from "./PeerDecisions";
import { RemoteFrame } from "./RemoteFrame";
import { RemoteTools, type RemoteFile } from "./RemoteTools";
import { LeaveButton } from "./LeaveButton";
import { useLeaveShare } from "./useLeaveShare";
import styles from "./Remote.module.css";
import together from "./Together.module.css";

const statusOf = (e: unknown) => (e instanceof ApiError ? e.status : 0);
const codeOf = (e: unknown) =>
  e instanceof ApiError ? (e.record as { code?: unknown } | null | undefined)?.code : undefined;
const uuid = () => crypto.randomUUID();
/** What one retry key stands for: the words AND the files. Other files are another message. */
const sendIdentity = (text: string, handles: readonly string[]) =>
  handles.length ? `${text}\u0000${handles.join(",")}` : text;

/** How a message this instance sent fared: a word with its LED, and what it means. */
function Delivery({
  row,
  onResend,
  busy,
}: {
  row: OutboxRow;
  onResend?: () => void;
  busy: boolean;
}) {
  const t = useT();
  const line = deliveryLine(row.delivery);
  const state = remoteReceipt(row.delivery);
  // On its way, or in the session: the symbol says it (#2866). Words are for a message that did
  // not arrive, or may not have.
  if (state !== "failed" && state !== "unknown")
    return (
      <div data-testid="remote-delivery" data-delivery={row.delivery}>
        <MessageFoot>
          <Receipt state={state} label={line.word} live />
        </MessageFoot>
      </div>
    );
  return (
    <p className={styles.delivery} data-testid="remote-delivery" data-delivery={row.delivery}>
      <Receipt state={state} />
      <span>{line.word}</span>
      {line.detail && <span className={styles.deliveryDetail}>{line.detail}</span>}
      {/* ONLY a message the owner says did not reach the agent, and only as the SAME message
          under the SAME key. "Not confirmed" never gets this control. */}
      {line.resend && row.text !== null && onResend && (
        <button
          type="button"
          className={`${btn.ghost} ${btn.compact} ${styles.resend}`}
          disabled={busy}
          data-testid="remote-resend"
          onClick={onResend}
        >
          {t("peers.pane.sendAgain")}
        </button>
      )}
    </p>
  );
}

/** The pane of an API session another instance shares. A terminal share is never drawn here:
 *  `RemoteSessionView` gives it `RemoteScreenPane`, which has no composer (#2060).
 *
 *  **Every answer is fenced.** Snapshot, events, history, the suggestion list, the status read
 *  and the answers to Suggest, Send and Withdraw all carry the generation they started under.
 *  The reducer (`remotePaneReduce`) bumps the generation whenever the pane clears (404, 503, a
 *  new peer or grant) and drops an answer from any other generation, and the handlers below
 *  check the same generation before they touch the composer. So a slow success can never refill
 *  a pane that was cleared or now shows another session, never re-enables its composer, and
 *  never clears or overwrites what is being typed now.
 *
 *  **Nothing stale, little kept.** Turns, typed text and suggestions live in this component's
 *  state and nowhere else. Two things are in storage. `pendingOps`: while a Suggest or Send is
 *  in flight, `{peer_id, grant_id, client_key, kind, started_at}` in `sessionStorage`, so a
 *  reload can ASK the owner what became of it; it holds no text and is never used to resubmit.
 *  And, since #2518, the messages SENT to this share from this device (Sent messages → Restore:
 *  the last 10, 256 KiB, the words, the files' handles and names) and the Always send now
 *  choice, in `localStorage` under a digest of `peer_id/grant_id` (`remoteTools.ts`). Restore
 *  puts words back in the box; it never sends. Both are cleared on Leave, when this pane sees
 *  the share ended, and at sign-out. Never a secret, never a suggestion's text, never a draft.
 *
 *  **The owner decides.** The mirrored level only chooses which composer to offer. Whether a
 *  message is accepted, and what became of it, is what the owner answered, shown as answered:
 *  "delivery not confirmed" is its own state with no resend control. */
export function RemotePane({ peerId, grantId }: { peerId: string; grantId: string }) {
  const t = useT();
  const target = `${peerId}/${grantId}`;
  const [state, dispatch] = useReducer(remotePaneReduce, target, (tgt) =>
    remotePaneInit(tgt, pendingOps.of(peerId, grantId)),
  );
  // A new peer or grant on the SAME mounted route: clear before anything of the old one is
  // painted (a render-phase update; React re-renders at once, before the commit).
  if (state.target !== target)
    dispatch({ type: "open", target, leftovers: pendingOps.of(peerId, grantId) });

  const shared = useRemoteShares();
  const listed = shared.find((r) => r.peer_id === peerId && r.grant_id === grantId) ?? null;
  // What the list said of this share when it was last listed: the title and the peer's name
  // outlive the row (it leaves the list when the share ends), the content does not.
  const [known, setKnown] = useState<{ target: string; title: string; peer: string } | null>(null);
  if (listed && (known?.target !== target || known.title !== listed.title || known.peer !== listed.peer_name))
    setKnown({ target, title: listed.title, peer: listed.peer_name });
  const facts = known?.target === target ? known : null;
  const peer = facts?.peer || t("peers.common.otherInstance");
  const title = facts?.title || t("peers.common.sharedSession");
  // Leave (#2201): the same action the screen pane and Settings → Peers use. After a proven
  // leave this view has nothing to show: the app goes to the session list.
  const navigate = useNavigate();
  const leaving = useLeaveShare(useCallback(() => navigate(SESSIONS_PATH), [navigate]));
  const leaveView = (
    <>
      {listed && <LeaveButton share={listed} onLeave={leaving.open} />}
      {leaving.dialog}
    </>
  );

  const { generation, startAfterMs } = state;
  const [historyBusy, setHistoryBusy] = useState(false);
  const signalRef = useRef<AbortSignal | null>(null);
  // What the handlers of this pane's own requests check before they touch anything: the
  // generation and target of the LATEST render.
  const now_ = useRef({ generation, target });
  now_.current = { generation, target };
  const current = (g: number, tgt: string) => now_.current.generation === g && now_.current.target === tgt;
  // The journal cursor of the snapshot on screen: what a snapshot read OUTSIDE the loop below
  // is compared with, so an older answer never replaces a newer one.
  /** How far the owner has read (#2866); null while its build can't say. */
  const [reads, setReads] = useState<Reads | null>(null);
  const heldCursor = useRef(0);
  heldCursor.current = state.snapshot?.event_cursor ?? 0;

  useEffect(() => {
    if (startAfterMs === null) return; // gone: nothing is asked again
    const ctl = new AbortController();
    const { signal } = ctl;
    signalRef.current = signal;
    const fail = (e: unknown) => {
      if (!signal.aborted) dispatch({ type: "failed", generation, status: statusOf(e) });
    };
    const run = async () => {
      await pause(startAfterMs, signal);
      while (!signal.aborted) {
        let snapshot;
        try {
          snapshot = await api.federationRemoteSnapshot(peerId, grantId, signal);
        } catch (e) {
          fail(e);
          await pause(REMOTE_RETRY_MS, signal);
          continue; // a clearing failure bumped the generation: this loop is aborted by then
        }
        if (signal.aborted) return;
        dispatch({ type: "snapshot", generation, snapshot });
        let tag = snapshot.reads?.tag;
        setReads(snapshot.reads ?? null);
        let cursor = Math.max(0, snapshot.event_cursor ?? 0);
        // Follow the journal: an events read is held by the owner until something moves. It
        // carries cursors and kinds only, so any movement is answered by reading the snapshot.
        for (;;) {
          const asked = Date.now();
          let page;
          try {
            page = await api.federationRemoteEvents(
              peerId,
              grantId,
              cursor,
              REMOTE_EVENTS_WAIT_S,
              signal,
              tag,
            );
          } catch (e) {
            if (signal.aborted) return;
            // 409: the cursor ran ahead of the journal (the session restarted): read it whole.
            if (statusOf(e) !== 409) fail(e);
            await pause(statusOf(e) === 409 ? 0 : REMOTE_RETRY_MS, signal);
            break;
          }
          if (signal.aborted) return;
          if (page.reads) {
            tag = page.reads.tag;
            setReads(page.reads);
          }
          const moved =
            (Array.isArray(page.events) && page.events.length > 0) ||
            (page.revision ?? null) !== (snapshot.revision ?? null);
          if (moved) break;
          if (typeof page.next_cursor === "number") cursor = Math.max(cursor, page.next_cursor);
          // An owner that answers at once (nothing held) must not be asked in a tight loop.
          await pause(1_000 - (Date.now() - asked), signal);
        }
      }
    };
    void run();
    return () => ctl.abort();
  }, [peerId, grantId, generation, startAfterMs]);

  // The share ended: the mirror was refreshed by the read that said so, so the list read that
  // follows no longer has the row.
  const gone = state.status === "gone";
  useEffect(() => {
    if (gone) {
      void refreshRemoteShares();
      // What this device kept for the share goes with it (#2518).
      forgetRemoteShare(peerId, grantId);
    }
  }, [gone, peerId, grantId]);

  const turns = remoteTurns(state);
  const oldest = turns[0]?.turn_id;
  const loadOlder = useCallback(async () => {
    const signal = signalRef.current;
    if (!oldest || !signal || signal.aborted) return;
    setHistoryBusy(true);
    try {
      const page = await api.federationRemoteHistory(peerId, grantId, oldest, signal);
      if (!signal.aborted) dispatch({ type: "history", generation, page });
    } catch (e) {
      if (!signal.aborted) dispatch({ type: "failed", generation, status: statusOf(e) });
    } finally {
      setHistoryBusy(false);
    }
  }, [peerId, grantId, generation, oldest]);

  // Follow the conversation while the reader is at the bottom; leave them where they scrolled.
  const scroller = useRef<HTMLDivElement | null>(null);
  const stick = useRef(true);
  const report = useCallback(
    (seq: number) => api.federationRemoteSeen(peerId, grantId, seq),
    [peerId, grantId],
  );
  useSeen(scroller, turns.length, state.status === "live" && reads ? report : null, "", SESSION_ROWS);
  const newest = turns[turns.length - 1]?.turn_id;
  const revision = state.snapshot?.revision;
  const outboxSize = state.outbox.length;
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [newest, revision, outboxSize]);

  // ---- suggesting and sending (#2061) -------------------------------------------------------
  // The clock the countdown and the local expiry are read from. The owner decides; this only
  // stops offering a composer the owner would refuse.
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 15_000);
    return () => clearInterval(timer);
  }, []);
  const expired = !!listed && listed.expires_at <= now;
  // A terminal is never written to (#2060): this pane is not drawn for one, and if a row ever
  // said so here, it would still offer no composer.
  const screenOnly = !!listed && shareKind(listed) === "terminal";
  const liveLevel = expired || screenOnly ? null : inputLevel(listed?.level);
  // The input level this pane last offered for THIS share: text typed under it is kept when the
  // level then ends.
  const [offer, setOffer] = useState<{ target: string; level: InputLevel | null }>({ target, level: null });
  if (offer.target !== target) setOffer({ target, level: liveLevel });
  else if (liveLevel && offer.level !== liveLevel) setOffer({ target, level: liveLevel });
  const offered = offer.target === target ? offer.level : null;

  // What is being typed: this component's state, keyed by the share it is typed for. Never
  // written to local or session storage.
  const [draft, setDraft] = useState({ target, text: "" });
  const text = draft.target === target ? draft.text : "";
  // The retry key of the message in the composer: one UUID per composed message (`draftKey`).
  const composing = useRef<{ target: string; text: string; key: string } | null>(null);
  // The words of this pane's own suggestions, by retry key: memory only, for "Your suggestions"
  // (the owner lists ids and states, never text).
  const words = useRef<{ target: string; byKey: Map<string, string> }>({ target, byKey: new Map() });
  if (words.current.target !== target) words.current = { target, byKey: new Map() };
  const [inFlight, setInFlight] = useState<{ target: string; generation: number } | null>(null);
  const sending = inFlight?.target === target && inFlight.generation === generation;
  const [flash, setFlash] = useState<{ target: string; generation: number; text: Said } | null>(null);
  const notice = flash?.target === target && flash.generation === generation ? flash.text : null;

  const composer = composerState({
    status: state.status,
    peer,
    kind: listed?.kind ?? null,
    level: listed?.level ?? null,
    offered,
    expired,
    refused: state.refusedRevision !== null && state.refusedRevision === (listed?.revision ?? null),
    held: state.held,
    hasText: text.length > 0,
  });
  const canWrite = state.status === "live" && liveLevel !== null;

  // ---- files, Restore and Always send now (#2518) --------------------------------------------
  // A tool is drawn only when the owner lists it; Restore needs no verb. All of it is for THIS
  // share: another share on the same mounted route starts with none of it.
  const snapNow = state.snapshot;
  const sendsHere = composer.kind === "send";
  const takesFiles = !!snapNow?.files;
  const canUpload = sendsHere && offers(snapNow, "upload") && (takesFiles || !!snapNow?.images);
  const canSendNow = sendsHere && offers(snapNow, "send_now");
  // Call (#2518 P4): a call from THIS instance, on its own speech endpoints, to the share as its
  // party. Offered only by an owner that takes a call's sends (`call` in its tools).
  const callParty =
    sendsHere && offers(snapNow, "call") && listed ? { key: listed.key, title: listed.title || peer } : null;
  const historyKey = remoteSentKey(peerId, grantId);
  const [attached, setAttached] = useState<{ target: string; files: RemoteFile[] }>({ target, files: [] });
  const files = attached.target === target ? attached.files : [];
  // The share on screen NOW (#2518 review 9562). A callback started for share A (an upload's
  // progress, completion or failure; the held-file recheck) can land after the pane moved to B:
  // it is checked against this, never against the target its own render closed over.
  const liveTarget = useRef(target);
  liveTarget.current = target;
  const attachedNow = useRef(attached);
  attachedNow.current = attached;
  /** Change share `tgt`'s files, only while `tgt` is the share on screen: a late answer for another
   *  share changes nothing. */
  const editFiles = (tgt: string, fn: (files: RemoteFile[]) => RemoteFile[]) => {
    if (tgt !== liveTarget.current) return;
    setAttached((a) => (a.target === tgt ? { target: tgt, files: fn(a.files) } : { target: tgt, files: fn([]) }));
  };
  // Leaving a share (another share, or the pane closed) retires its transfers: their bytes would
  // only land on the owner as files nothing can send (dropped there, unsent, after a day).
  useEffect(
    () => () => {
      const a = attachedNow.current;
      if (a.target === target) a.files.forEach((f) => f.ctl?.abort());
    },
    [target],
  );
  const [history, setHistory] = useState<{ target: string; entries: SentMessage[] } | null>(null);
  const shownHistory = history?.target === target ? history.entries : null;
  const [always, setAlways] = useState(() => ({ target, on: readRemoteAlwaysSendNow(peerId, grantId) }));
  if (always.target !== target) setAlways({ target, on: readRemoteAlwaysSendNow(peerId, grantId) });
  const alwaysOn = always.target === target && always.on;

  /** Which of `handles` the owner still holds unsent, asked now (the snapshot on screen may be a
   *  poll old): the rest are marked expired, never dropped silently. */
  const recheckHeld = async (tgt: string, handles: Set<string>) => {
    let held: Set<string>;
    try {
      const fresh = await api.federationRemoteSnapshot(peerId, grantId);
      held = new Set(fresh.held_uploads ?? []);
    } catch {
      return; // the pane's own reads say what happened to the share
    }
    editFiles(tgt, (fs) =>
      fs.map((f) => (f.handle && handles.has(f.handle) && !held.has(f.handle) ? { ...f, status: "expired" } : f)),
    );
  };

  const pick = (list: FileList | null, replace: string | null) => {
    if (!list || !canUpload) return;
    const tgt = target;
    const room = PEER_ATTACHMENTS_MAX - files.length + (replace ? 1 : 0);
    for (const file of Array.from(list).slice(0, replace ? 1 : room)) {
      const id = uuid();
      const ctl = new AbortController();
      const item: RemoteFile =
        file.size > PEER_FILE_MAX
          ? { id, name: file.name, status: "failed", progress: 0, handle: null, error: keep("peers.pane.fileTooBig") }
          : file.size === 0
            ? { id, name: file.name, status: "failed", progress: 0, handle: null, error: keep("peers.pane.fileEmpty") }
            : { id, name: file.name, status: "uploading", progress: 0, handle: null, ctl };
      const target_ = replace;
      editFiles(tgt, (fs) => (target_ && fs.some((f) => f.id === target_) ? fs.map((f) => (f.id === target_ ? item : f)) : [...fs, item]));
      if (item.status !== "uploading") continue;
      const update = (patch: Partial<RemoteFile>) => editFiles(tgt, (fs) => fs.map((f) => (f.id === id ? { ...f, ...patch } : f)));
      void uploadRemoteFile(peerId, grantId, file, (progress) => update({ progress }), ctl.signal).then(
        ({ handle }) => update({ status: "ready", handle, progress: 1, ctl: undefined }),
        (e: unknown) => {
          if (e instanceof DOMException && e.name === "AbortError") return; // taken back
          update({
            status: "failed",
            ctl: undefined,
            error: (e instanceof ApiError && e.message) || keep("peers.pane.uploadFailed"),
          });
        },
      );
    }
  };

  const removeFile = (f: RemoteFile) => {
    f.ctl?.abort();
    // A held file is taken back from the owner too (best effort: unsent files go there anyway).
    if (f.status === "ready" && f.handle)
      void api.federationRemoteUploadCancel(peerId, grantId, f.handle).catch(() => undefined);
    editFiles(target, (fs) => fs.filter((x) => x.id !== f.id));
  };

  /** Sent messages → Restore: the words and the files back in the composer as a draft. A file the
   *  owner no longer holds unsent comes back EXPIRED (struck, re-attach), never dropped. */
  const restore = (entry: SentMessage) => {
    if (sending) return;
    const tgt = target;
    files.forEach((f) => f.ctl?.abort());
    const held = new Set(snapNow?.held_uploads ?? []);
    const restored = entry.attachments.slice(0, PEER_ATTACHMENTS_MAX).map<RemoteFile>((handle, i) => ({
      id: uuid(),
      name: entry.labels?.[i] || t("peers.pane.fileFallback"),
      status: held.has(handle) ? "ready" : "expired",
      progress: 1,
      handle,
    }));
    setAttached({ target: tgt, files: restored });
    setDraft({ target: tgt, text: entry.text });
    // An unconfirmed send keeps its retry key: sent unchanged, the owner answers the recorded turn.
    composing.current =
      !entry.confirmed && entry.operation
        ? { target: tgt, text: sendIdentity(entry.text, entry.attachments), key: entry.operation }
        : null;
    setHistory(null);
    setFlash(null);
    if (entry.attachments.length > 0) void recheckHeld(tgt, new Set(entry.attachments));
  };

  // Always send now: the share's own first queued message, pressed once per queued turn. A press
  // that fails is not repeated: the next snapshot says what happened, and a click decides.
  const autoTarget = alwaysOn && canSendNow && state.status === "live" ? remoteAutoSendNowTarget(snapNow) : null;
  const pressed = useRef<string | null>(null);
  useEffect(() => {
    if (!autoTarget || pressed.current === autoTarget) return;
    pressed.current = autoTarget;
    void api.federationRemoteSendNow(peerId, grantId, autoTarget).catch(() => undefined);
  }, [autoTarget, peerId, grantId]);

  const loadSuggestions = useCallback(async () => {
    const signal = signalRef.current;
    if (!signal || signal.aborted) return;
    try {
      const answer = await api.federationRemoteSuggestions(peerId, grantId, signal);
      if (!signal.aborted) dispatch({ type: "suggestions", generation, rows: answer?.suggestions });
    } catch {
      /* the pane's own reads say when the share is gone or the peer offline */
    }
  }, [peerId, grantId, generation]);

  // The list is read when the pane is live and can write, and again when the conversation moves.
  useEffect(() => {
    if (canWrite) void loadSuggestions();
  }, [canWrite, revision, loadSuggestions]);
  const anyOpen = (state.suggestions ?? []).some((s) => s.state === "pending" || s.state === "approving");
  useEffect(() => {
    if (!canWrite || !anyOpen) return;
    const timer = setInterval(() => void loadSuggestions(), SUGGESTION_POLL_OWN_MS);
    return () => clearInterval(timer);
  }, [canWrite, anyOpen, loadSuggestions]);

  // `held` is what the owner answered to ONE call. It is asked again (by the operator pressing
  // the button) once the conversation moved or a minute passed; nothing is resubmitted here.
  const held = state.held;
  const heldAt = useRef<number | null | undefined>(undefined);
  useEffect(() => {
    if (!held) {
      heldAt.current = undefined;
      return;
    }
    if (heldAt.current === undefined) heldAt.current = revision ?? null;
    else if (heldAt.current !== (revision ?? null)) {
      dispatch({ type: "held", generation, held: false });
      return;
    }
    const timer = setTimeout(() => dispatch({ type: "held", generation, held: false }), 60_000);
    return () => clearTimeout(timer);
  }, [held, revision, generation]);

  /** ONE message, ONE request. Nothing here retries: a retry is the operator pressing a button,
   *  and it carries the same key only when it is the same message. */
  const submit = async (again?: OutboxRow) => {
    const kind = again ? "send" : composer.kind;
    const message = again ? again.text : text;
    if (!kind || message === null || !message.trim() || sending) return;
    if (!again && !composer.enabled) return;
    const g = generation;
    const tgt = target;
    // The files go with a fresh message only, once every one of them is held by the owner.
    const withFiles = kind === "send" && !again ? files : [];
    if (withFiles.some((f) => f.status === "uploading")) {
      setFlash({ target: tgt, generation: g, text: keep("peers.pane.waitUploads") });
      return;
    }
    if (withFiles.some((f) => f.status !== "ready")) {
      setFlash({ target: tgt, generation: g, text: keep("peers.tools.expiredHint") });
      return;
    }
    const handles = withFiles.map((f) => f.handle as string);
    let key: string;
    if (again) key = again.client_key;
    else {
      const held_ = composing.current?.target === tgt ? composing.current : null;
      const next = draftKey(held_, kind === "send" ? sendIdentity(message, handles) : message, uuid);
      composing.current = { target: tgt, ...next };
      key = next.key;
    }
    // Recorded before it goes, once per retry key, so Restore has it even if the page goes too.
    if (kind === "send" && !again && !readSent(historyKey).some((e) => e.operation === key))
      appendSent(
        { text: message, attachments: handles, labels: withFiles.map((f) => f.name), session: null, operation: key },
        historyKey,
      );
    setInFlight({ target: tgt, generation: g });
    setFlash(null);
    // The content-free record: which request is in flight, so a reload can ask about it.
    pendingOps.add({ peer_id: peerId, grant_id: grantId, client_key: key, kind, started_at: Date.now() });
    if (kind === "send") dispatch({ type: "sending", generation: g, client_key: key, text: message });
    /** The message was accepted: it is no longer the composer's. Only under the generation it
     *  was sent in, and only if the box still holds exactly that text. */
    const accepted = () => {
      if (composing.current?.key === key) composing.current = null;
      setDraft((d) => (d.target === tgt && d.text === message ? { target: tgt, text: "" } : d));
    };
    try {
      if (kind === "send") {
        const answer = await api.federationRemoteSend(peerId, grantId, {
          client_key: key,
          text: message,
          ...(handles.length > 0 ? { attachments: handles } : {}),
        });
        pendingOps.remove(key);
        confirmOperation(key, historyKey);
        if (!current(g, tgt)) return; // a late success: the pane it was for is gone
        dispatch({ type: "sent", generation: g, client_key: key, handoff: answer?.handoff });
        accepted();
        if (handles.length > 0) editFiles(tgt, (fs) => fs.filter((f) => !f.handle || !handles.includes(f.handle)));
      } else {
        const answer = await api.federationRemoteSuggest(peerId, grantId, { client_key: key, text: message });
        pendingOps.remove(key);
        if (!current(g, tgt)) return;
        words.current.byKey.set(key, message);
        dispatch({ type: "suggested", generation: g, client_key: key, suggestion: answer, now: Date.now() });
        accepted();
      }
    } catch (e) {
      const failure = writeFailure(statusOf(e), codeOf(e));
      if (settlesRecord(failure)) pendingOps.remove(key);
      if (!current(g, tgt)) return;
      const say = (line: Said) => setFlash({ target: tgt, generation: g, text: line });
      if (failure === "unconfirmed") {
        if (kind === "send") {
          // No usable answer: it may have arrived. The row says so, and offers no resend.
          dispatch({ type: "unconfirmed", generation: g, client_key: key });
          accepted();
        } else {
          say(SUGGEST_UNCONFIRMED);
          void loadSuggestions();
        }
        return;
      }
      // A definite refusal: nothing was accepted, and the text stays in the box.
      if (kind === "send" && !again) dispatch({ type: "unsent", generation: g, client_key: key });
      // A file the owner no longer holds: the pills say which one, and the box keeps the words.
      if (codeOf(e) === "expired" && handles.length > 0) void recheckHeld(tgt, new Set(handles));
      if (again) dispatch({ type: "sent", generation: g, client_key: key, handoff: "not_sent" });
      if (failure === "refused") {
        dispatch({ type: "refused", generation: g, revision: listed?.revision ?? null });
        void refreshRemoteShares();
      } else if (failure === "held") dispatch({ type: "held", generation: g, held: true });
      else if (failure === "offline") dispatch({ type: "failed", generation: g, status: 503 });
      else
        say(
          (e instanceof ApiError && e.message) ||
            (kind === "send" ? keep("peers.pane.sendFailed") : keep("peers.pane.suggestFailed")),
        );
    } finally {
      setInFlight((f) => (f?.target === tgt && f.generation === g ? null : f));
    }
  };

  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const withdraw = async (suggestionId: string) => {
    if (withdrawing) return;
    const g = generation;
    const tgt = target;
    setWithdrawing(suggestionId);
    try {
      const answer = await api.federationRemoteWithdraw(peerId, grantId, suggestionId);
      if (current(g, tgt)) dispatch({ type: "withdrawn", generation: g, suggestion: answer, now: Date.now() });
    } catch {
      // Decided first, or no longer ours to withdraw: the list says what it is now.
      if (current(g, tgt)) void loadSuggestions();
    } finally {
      setWithdrawing((w) => (w === suggestionId ? null : w));
    }
  };

  // ---- a reload in the middle of a request: find out, never resubmit -------------------------
  const [wake, setWake] = useState(0);
  const leftovers = state.leftovers;
  const live = state.status === "live";
  const check = useCallback(
    (clientKey: string, kind: "send" | "suggest") => {
      const signal = signalRef.current;
      if (!signal || signal.aborted) return;
      const g = generation;
      const tgt = target;
      dispatch({ type: "checking", generation: g, client_key: clientKey });
      api.federationRemoteOperation(peerId, grantId, clientKey, signal).then(
        (result) => {
          if (signal.aborted || !current(g, tgt)) return;
          if (result?.known === true) {
            pendingOps.remove(clientKey); // accounted for
            if (kind === "suggest") void loadSuggestions();
          }
          dispatch({ type: "status", generation: g, client_key: clientKey, result, now: Date.now() });
        },
        () => {
          // Offline, refused, an error: not "it did not arrive". The record stays.
          if (signal.aborted || !current(g, tgt)) return;
          dispatch({ type: "status", generation: g, client_key: clientKey, result: "failed", now: Date.now() });
        },
      );
    },
    [peerId, grantId, generation, target, loadSuggestions],
  );
  useEffect(() => {
    if (!live || leftovers.length === 0) return; // not reachable: asked again when it is
    const plan = reconcilePlan(leftovers, Date.now());
    for (const key of plan.giveUp) {
      // Two minutes of unknown: the notice stays as written, the record goes.
      pendingOps.remove(key);
      dispatch({ type: "giveup", generation, client_key: key });
    }
    for (const key of plan.check) {
      const l = leftovers.find((x) => x.client_key === key);
      if (l) check(key, l.kind);
    }
    if (plan.wakeIn === null) return;
    const timer = setTimeout(() => setWake((n) => n + 1), plan.wakeIn + 25);
    return () => clearTimeout(timer);
  }, [live, leftovers, generation, check, wake]);
  // The conversation changed: an unknown key may have been admitted meanwhile. Ask again.
  const seenRevision = useRef<{ target: string; revision: number | null | undefined }>({ target, revision });
  useEffect(() => {
    const seen = seenRevision.current;
    seenRevision.current = { target, revision };
    if (seen.target !== target || seen.revision === undefined || seen.revision === revision) return;
    if (revision === undefined) return;
    for (const l of leftovers) if (l.phase === "unknown") check(l.client_key, l.kind);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only a moved conversation asks
  }, [revision, target]);
  const notices = reloadNotices(leftovers, state.status);

  // ---- working together (#2062) ---------------------------------------------------------------
  // Everything below is fenced as the rest of the pane is: an answer is used only under the
  // generation and target it started in, and nothing of it is written to storage.
  const paneEl = useRef<HTMLElement | null>(null);
  const [paneNode, setPaneNode] = useState<HTMLElement | null>(null);
  const bindPane = useCallback((el: HTMLElement | null) => {
    paneEl.current = el;
    setPaneNode(el);
  }, []);
  // **A terminal share has none of this** (#2060, #2062): no ⋯ menu, no presence line, no
  // access request, no decision card, no notes and no Continue here. `RemoteSessionView` never
  // draws this pane for one; if a row ever said so here, everything below stays off, and no
  // working-together read or write is made for it.
  const withPeer = !screenOnly;
  const mirrored = expired || screenOnly ? null : (listed?.level ?? null);

  // Asking for access: this instance's newest request, as the owner reports it.
  const [asked, setAccess] = useState<{ target: string; generation: number; status: AccessStatus | null }>({
    target,
    generation,
    status: null,
  });
  const accessNow = asked.target === target && asked.generation === generation ? asked.status : null;
  // The access status has several readers (the poll, the read after an ask or a withdrawal) and
  // one writer's answer (Withdraw). Each takes a number when it STARTS; an answer is applied
  // only if nothing that started later was applied before it: an older answer never replaces a
  // newer one.
  const accessOrder = useRef({ started: 0, applied: 0 });
  // The requests this pane was told are over. Start numbers order reads against reads; they
  // cannot order a read against a WRITE (a read started after Withdraw may have been cut before
  // it). The state can: `pending` never follows a final state of the same request.
  const overAsks = useRef<{ target: string; ids: Set<string> }>({ target, ids: new Set() });
  if (overAsks.current.target !== target) overAsks.current = { target, ids: new Set() };
  const newerAccess = (n: number, status: AccessStatus | null) => {
    if (n < accessOrder.current.applied) return false;
    if (accessStatusIsOlder(overAsks.current.ids, status)) return false;
    accessOrder.current.applied = n;
    const r = status?.request;
    if (r && r.state !== "pending") {
      const ids = overAsks.current.ids;
      ids.add(r.request_id);
      if (ids.size > 32) ids.delete(ids.values().next().value as string);
    }
    return true;
  };
  /** One read of what the owner holds. `null`: no answer (or the pane moved on); otherwise the
   *  status read and whether it was APPLIED (an answer older than one already applied is not). */
  const readAccess = useCallback(async (): Promise<{ status: AccessStatus | null; applied: boolean } | null> => {
    const signal = signalRef.current;
    if (!signal || signal.aborted) return null;
    const g = generation;
    const tgt = target;
    const n = ++accessOrder.current.started;
    try {
      const answer = await api.federationRemoteAccess(peerId, grantId, signal);
      const status = cleanAccessStatus(answer);
      if (signal.aborted || !current(g, tgt)) return null;
      if (!newerAccess(n, status)) return { status, applied: false };
      setAccess({ target: tgt, generation: g, status });
      return { status, applied: true };
    } catch {
      /* the pane's own reads say when the share is gone or the peer offline */
      return null;
    }
  }, [peerId, grantId, generation, target]);
  const canAsk = live && mirrored !== null && mirrored !== "send";
  useEffect(() => {
    if (canAsk) void readAccess();
  }, [canAsk, mirrored, readAccess]);
  const asking = accessNow?.request?.state === "pending";
  useEffect(() => {
    if (!canAsk || !asking) return;
    // While a request waits, the owner is asked what became of it. A granted one also shows in
    // the list read, which is what raises the banner's level and brings the composer.
    const timer = setInterval(() => {
      void readAccess();
      void refreshRemoteShares();
    }, ACCESS_POLL_MS);
    return () => clearInterval(timer);
  }, [canAsk, asking, readAccess]);
  const foot = accessFoot(accessNow, mirrored, peer);
  const [askOpen, setAskOpen] = useState<{ target: string; trigger: HTMLElement | null } | null>(null);
  // Which opening of the ask dialog is current: a check started under one ends with it.
  const askOpening = useRef(askOpen);
  askOpening.current = askOpen;
  /** After a request whose answer proved nothing: read what the owner holds until a read
   *  ANSWERS (#2062), never the write again. `waiting`: the request arrived (the pane's line
   *  says so). `absent`: no request of this pane is waiting, so none arrived or it is already
   *  over, and the dialog may offer Send again. `null`: the dialog closed or the pane moved on.
   *  A read that fails is asked again every `ACCESS_POLL_MS`, so a failed re-read can no longer
   *  leave the dialog open on a guess. */
  const checkAsk = async (): Promise<"waiting" | "absent" | null> => {
    const g = generation;
    const tgt = target;
    const opening = askOpening.current;
    const signal = signalRef.current;
    const still = () => current(g, tgt) && askOpening.current === opening && !!signal && !signal.aborted;
    while (still()) {
      const read = await readAccess();
      if (!still()) return null;
      if (read?.applied) return read.status?.request?.state === "pending" ? "waiting" : "absent";
      await new Promise((resolve) => setTimeout(resolve, ACCESS_POLL_MS));
    }
    return null;
  };
  const [withdrawingAsk, setWithdrawingAsk] = useState(false);
  // What the last Withdraw was answered, when it was not taken: the server's real outcome, shown
  // once. A write is never sent again by this pane; pressing Withdraw again is the operator's.
  const [withdrawFailed, setWithdrawFailed] = useState<{ target: string; generation: number; text: Said } | null>(
    null,
  );
  const withdrawError =
    withdrawFailed && withdrawFailed.target === target && withdrawFailed.generation === generation
      ? withdrawFailed.text
      : null;
  const withdrawAsk = async () => {
    if (withdrawingAsk || !withPeer) return;
    const g = generation;
    const tgt = target;
    setWithdrawingAsk(true);
    setWithdrawFailed(null);
    const n = ++accessOrder.current.started;
    try {
      const answer = await api.withdrawFederationRemoteAccess(peerId, grantId);
      const status = cleanAccessStatus(answer);
      if (current(g, tgt) && newerAccess(n, status)) setAccess({ target: tgt, generation: g, status });
    } catch (e) {
      if (!current(g, tgt)) return;
      const failure = accessFailure(statusOf(e), codeOf(e));
      if (failure === "ended") {
        // The owner refused it: the share ended or changed. Said here, and the list is read
        // again (the pane follows it); the write itself is not sent again.
        setWithdrawFailed({ target: tgt, generation: g, text: keep("peers.pane.withdrawEnded", { peer }) });
        dispatch({ type: "refused", generation: g, revision: listed?.revision ?? null });
        void refreshRemoteShares();
      } else if (failure === "offline") dispatch({ type: "failed", generation: g, status: 503 });
      else {
        // Proven (`rejected`): not withdrawn, in the server's words. Anything else (`504
        // peer_lost`, a timeout, `429 busy`, no answer): neither "withdrawn" nor "not withdrawn".
        setWithdrawFailed({
          target: tgt,
          generation: g,
          text:
            failure === "rejected"
              ? keep("peers.pane.withdrawRejected", {
                  message: (e instanceof ApiError && e.message) || keep("peers.pane.notTakenBack"),
                })
              : WITHDRAW_UNCONFIRMED,
        });
        // A READ of what the owner holds now: never the write again.
        void readAccess();
      }
    } finally {
      setWithdrawingAsk(false);
    }
  };

  // Notes: one thread (this grant's), read through the channel while the drawer is open.
  const [notes, notesDispatch] = useReducer(notesReduce, notesInit);
  const [notesOpen, setNotesOpen] = useState<{ target: string; trigger: HTMLElement | null } | null>(null);
  const [continueOpen, setContinueOpen] = useState<{ target: string; trigger: HTMLElement | null } | null>(null);
  // Another share on the same mounted route: no note, draft or dialog of the old one stays.
  const [togetherFor, setTogetherFor] = useState(target);
  if (togetherFor !== target) {
    setTogetherFor(target);
    notesDispatch({ type: "reset" });
    setNotesOpen(null);
    setAskOpen(null);
    setContinueOpen(null);
  }
  // The pane cleared (the share ended, the peer went offline): the thread shows no note.
  useEffect(() => {
    if (state.status === "gone") notesDispatch({ type: "failed", grantId, status: 404 });
    else if (state.status === "offline") notesDispatch({ type: "failed", grantId, status: 503 });
  }, [state.status, grantId, generation]);
  // A bell entry for a note opens the thread (`?notes=1`), once the pane is live.
  const [params, setParams] = useSearchParams();
  const wantsNotes = params.has(NOTES_QUERY);
  const [notesAsked, setNotesAsked] = useState<string | null>(null);
  if (wantsNotes && live && withPeer && notesAsked !== target) {
    setNotesAsked(target);
    setNotesOpen({ target, trigger: null });
  } else if (!wantsNotes && notesAsked) setNotesAsked(null);
  useEffect(() => {
    if (notesAsked !== target || !params.has(NOTES_QUERY)) return;
    const next = new URLSearchParams(params);
    next.delete(NOTES_QUERY);
    setParams(next, { replace: true });
  }, [notesAsked, target, params, setParams]);

  // Decisions: what this instance may answer of each pending request, and who answered.
  const requests = cleanRequests(state.snapshot?.pending_requests);
  const decided = cleanDecisions(state.snapshot?.decisions);
  // What this pane saw pending, so a settled card can still say what was asked. Memory only.
  const seen = useRef<{ target: string; generation: number; map: Map<string, SeenRequest> }>({
    target,
    generation,
    map: new Map(),
  });
  if (seen.current.target !== target || seen.current.generation !== generation)
    seen.current = { target, generation, map: new Map() };
  for (const r of requests) seen.current.map.set(r.key, seenOf(r));
  const [answers, setAnswers] = useState<{ target: string; generation: number; byKey: Record<string, AnswerState> }>({
    target,
    generation,
    byKey: {},
  });
  const answered = answers.target === target && answers.generation === generation ? answers.byKey : {};
  /** What this pane did about THIS request: an attempt made under another offer was about
   *  another request of the same id (the owner replaced it), and says nothing about this one. */
  const stateOf = (r: RemoteRequest): AnswerState | null => {
    const held = answered[r.key];
    return held && held.attempt.offer === r.offer ? held : null;
  };
  /** ONE answer, ONE request. Nothing here retries: a retry is the operator pressing the same
   *  button again, and it carries the same key only for the same answer. */
  const answer = async (request: RemoteRequest, choice: string, options: number[][] | null) => {
    // The same gate the card drew its buttons from: a widening option never gets here.
    if (!mayGive(decisionCard(request, mirrored, peer), choice)) return;
    const before = stateOf(request);
    if (before?.phase === "sending") return;
    if (before?.outcome?.kind === "lost" || before?.outcome?.kind === "accepted") return;
    // Not confirmed: the owner may have taken that answer. Only the SAME answer goes out again
    // (its key and offer, replayed by the owner without a second effect); another one would be
    // a second answer under a new key. The card disables it; this is the gate behind that.
    const locked = lockedAnswer(before);
    if (locked && answerSignature(locked.choice, locked.options) !== answerSignature(choice, options)) return;
    const g = generation;
    const tgt = target;
    // The offer the snapshot shows for THIS request, as it came. None: nothing is sent (the card
    // drew no control for it either).
    const offer = request.offer;
    if (offer === null) return;
    const attempt = attemptKey(heldAttempt(before), request.key, answerSignature(choice, options), offer, uuid);
    const put = (next: AnswerState) =>
      setAnswers((all) => ({
        target: tgt,
        generation: g,
        byKey: { ...(all.target === tgt && all.generation === g ? all.byKey : {}), [request.key]: next },
      }));
    put({ attempt, phase: "sending", outcome: null });
    let outcome;
    try {
      const body = {
        request_id: request.request_id,
        // The attempt's own: a retry carries the offer and the key of its first delivery.
        offer: attempt.offer,
        choice,
        client_key: attempt.client_key,
        ...(options ? { options } : {}),
      };
      outcome = decisionAnswered(await api.federationRemoteDecide(peerId, grantId, body), peer);
    } catch (e) {
      outcome = decisionFailed(statusOf(e), codeOf(e), peer);
    }
    if (!current(g, tgt)) return; // a late answer: the pane it was for is gone
    // Only over its own row: an answer to a request that has since been replaced (another offer,
    // another attempt) must not take that newer attempt's state away.
    setAnswers((all) => {
      const mine = all.target === tgt && all.generation === g ? all.byKey : null;
      const held = mine?.[request.key];
      if (!mine || (held && held.attempt.client_key !== attempt.client_key)) return all;
      return { target: tgt, generation: g, byKey: { ...mine, [request.key]: { attempt, phase: "done", outcome } } };
    });
    if (outcome.kind === "no_grant") {
      dispatch({ type: "refused", generation: g, revision: listed?.revision ?? null });
      void refreshRemoteShares();
    } else if (outcome.kind === "offline") dispatch({ type: "failed", generation: g, status: 503 });
    else if ((outcome.kind === "refused" && outcome.code === "not_pending") || outcome.kind === "unconfirmed") {
      // A second reader beside the pane's own loop: its answer is applied only if it is not
      // older than the snapshot the pane holds by then (the journal cursor only moves forward).
      // The request this offer named is no longer waiting: read the session again, so the card
      // shows what is pending NOW with its own offer. One read; nothing is answered by it.
      // After an answer that was NOT CONFIRMED the same read is what settles it: a request the
      // owner took leaves `pending_requests` and `decisions` names who answered.
      try {
        const snapshot = await api.federationRemoteSnapshot(peerId, grantId, signalRef.current ?? undefined);
        if (current(g, tgt) && (snapshot.event_cursor ?? 0) >= heldCursor.current)
          dispatch({ type: "snapshot", generation: g, snapshot });
      } catch {
        // The pane's own loop reads it at the next movement, and reports what fails.
      }
    }
  };
  const pendingKeys = new Set(requests.map((r) => r.key));
  const settled = settledShown(decided, pendingKeys, seen.current.map, turns[turns.length - 1]?.turn_id);
  const decisionZone = withPeer && (requests.length > 0 || settled.length > 0) && (
    <section className={together.zone} aria-label={t("peers.pane.decisions")} data-testid="remote-decisions">
      {settled.map((d) => (
        <SettledDecisionCard
          key={`done:${d.key}`}
          decision={d}
          seen={seen.current.map.get(d.key)}
          side="peer"
          owner={peer}
          lost={answered[d.key]?.outcome?.kind === "lost"}
        />
      ))}
      {requests.map((r) => (
        <PeerDecisionCard
          // By the OFFER too: a request replaced under the same ids is another card, so nothing
          // picked for the old question is selected for the new one.
          key={`${r.key}\u0000${r.offer ?? ""}`}
          request={r}
          level={mirrored}
          owner={peer}
          state={stateOf(r)}
          onAnswer={(choice, options) => void answer(r, choice, options)}
        />
      ))}
    </section>
  );

  const items = remoteMenu({ live, level: mirrored, pendingAsk: asking });
  const menuView = items.length > 0 && (
    <AnchoredMenu
      label={t("peers.common.sharedSession")}
      trigger={<Ellipsis size={18} aria-hidden="true" />}
      triggerClassName={`${btn.ghost} ${btn.icon} ${btn.compact}`}
      triggerTestId="remote-menu"
      menuTestId="remote-menu-items"
      focus="first-item"
      portal
      classes={{ wrap: together.menuWrap, panel: together.menuPanel, items: together.menuItems }}
    >
      {(close, trigger) => {
        const act = (open: (at: { target: string; trigger: HTMLElement | null }) => void) => () => {
          close();
          open({ target, trigger: trigger() });
        };
        return (
          <>
            {items.includes("continue") && (
              <button type="button" role="menuitem" className={menu.item} onClick={act(setContinueOpen)}>
                <Copy size={13} aria-hidden="true" className={menu.itemIcon} />
                {t("peers.pane.menuContinue")}
              </button>
            )}
            {items.includes("notes") && (
              <button type="button" role="menuitem" className={menu.item} onClick={act(setNotesOpen)}>
                <StickyNote size={13} aria-hidden="true" className={menu.itemIcon} />
                {t("peers.common.notes")}
              </button>
            )}
            {items.includes("ask") && (
              <button type="button" role="menuitem" className={menu.item} onClick={act(setAskOpen)}>
                <KeyRound size={13} aria-hidden="true" className={menu.itemIcon} />
                {t("peers.common.askForAccess")}
              </button>
            )}
          </>
        );
      }}
    </AnchoredMenu>
  );
  const overlays = (
    <>
      {askOpen?.target === target && mirrored && (
        <AskAccessDialog
          peerId={peerId}
          grantId={grantId}
          owner={peer}
          title={title}
          level={mirrored}
          onClose={() => setAskOpen(null)}
          onAnswer={(result) => {
            const g = generation;
            const tgt = target;
            if (!current(g, tgt)) return;
            if (result.ok) void readAccess();
            else if (result.failure === "ended") {
              dispatch({ type: "refused", generation: g, revision: listed?.revision ?? null });
              void refreshRemoteShares();
            } else if (result.failure === "offline") dispatch({ type: "failed", generation: g, status: 503 });
            else if (result.failure === "rejected") void readAccess();
            else
              // Not confirmed: neither "sent" nor "not sent". What the owner holds is read until
              // a read answers; when it shows the request waiting, it arrived, and the dialog
              // closes on the pane's own line. When it shows none, the dialog offers Send again.
              return checkAsk().then((found) => {
                if (found === "waiting" && current(g, tgt)) setAskOpen(null);
                return found;
              });
          }}
          returnFocusTo={askOpen.trigger}
        />
      )}
      {notesOpen?.target === target && withPeer && (
        <NotesDrawer
          key={target}
          side="peer"
          peerId={peerId}
          grantId={grantId}
          other={peer}
          thread={threadOf(notes, grantId)}
          dispatch={notesDispatch}
          epoch={generation}
          stillCurrent={(g) => current(g, target)}
          anchor={paneNode}
          onClose={() => setNotesOpen(null)}
          returnFocusTo={notesOpen.trigger}
        />
      )}
      {continueOpen?.target === target && withPeer && (
        <ContinueHereDialog
          peerId={peerId}
          grantId={grantId}
          owner={peer}
          title={title}
          onClose={() => setContinueOpen(null)}
          returnFocusTo={continueOpen.trigger}
        />
      )}
    </>
  );
  const presence = live && withPeer && state.snapshot?.owner_present === true ? ownerHereLine(peer) : null;

  const badge = remotePaneBadge(state.status, state.stalls > 0);
  const until = listed && state.status !== "gone" ? grantEnds(listed.expires_at, now) : null;
  const access = listed && state.status !== "gone" ? remoteAccessWords(expired ? "view" : listed.level) : null;

  const composerView = composer.kind && (
    <>
      {composer.note && (
        <p className={styles.paneNote} role="status" data-testid="remote-composer-note">
          {composer.note}
        </p>
      )}
      {notice && (
        <p className={styles.paneNote} role="alert" data-testid="remote-composer-error">
          {said(t, notice)}
        </p>
      )}
      {sendsHere && composer.enabled && (
        <RemoteTools
          files={files}
          canUpload={canUpload}
          takesFiles={takesFiles}
          room={PEER_ATTACHMENTS_MAX - files.length}
          disabled={sending}
          history={shownHistory}
          onPick={pick}
          onRemove={removeFile}
          onToggleHistory={() => setHistory(shownHistory ? null : { target, entries: readSent(historyKey) })}
          onRestore={restore}
          always={canSendNow ? alwaysOn : null}
          onAlways={(on) => {
            writeRemoteAlwaysSendNow(peerId, grantId, on);
            setAlways({ target, on });
          }}
          call={callParty}
        />
      )}
      <form
        className={`${styles.composer} ${composer.enabled ? "" : styles.composerOff}`}
        aria-label={
          composer.kind === "send"
            ? t("peers.pane.composerSend", { peer })
            : t("peers.pane.composerSuggest", { peer })
        }
        data-testid="remote-composer"
        data-kind={composer.kind}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <textarea
          className={styles.composerText}
          rows={1}
          value={text}
          placeholder={composer.placeholder}
          aria-label={composer.placeholder}
          // Disabled, never emptied: what was typed stays in the box.
          disabled={!composer.enabled}
          autoComplete="off"
          data-testid="remote-composer-text"
          onChange={(e) => {
            setDraft({ target, text: e.target.value });
            if (flash) setFlash(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void submit();
            }
          }}
        />
        <button
          type="submit"
          className={`${btn.primary} ${styles.composerGo}`}
          disabled={!composer.enabled || sending || !text.trim()}
          data-testid="remote-composer-go"
        >
          {sending
            ? composer.kind === "send"
              ? t("peers.common.sending")
              : t("peers.pane.suggesting")
            : composer.button}
        </button>
      </form>
    </>
  );

  if (state.status === "gone")
    return (
      <RemoteFrame
        title={title}
        peer={facts?.peer ?? null}
        word={badge.word}
        empty={REMOTE_GONE}
        notices={notices}
        leave={leaveView}
        foot={
          <>
            {composerView}
            {overlays}
          </>
        }
        paneRef={bindPane}
      />
    );
  if (state.status === "offline")
    return (
      <RemoteFrame
        title={title}
        peer={facts?.peer ?? null}
        access={access ?? undefined}
        until={until}
        word={badge.word}
        empty={remoteOfflineText(peer)}
        notices={notices}
        leave={leaveView}
        foot={
          <>
            {composerView}
            {overlays}
          </>
        }
        paneRef={bindPane}
      />
    );

  const snap = state.snapshot;
  const byTurn = new Map(state.outbox.filter((r) => r.turn).map((r) => [r.turn!, r]));
  const loose = state.outbox.filter((r) => !r.turn);
  const mine = state.suggestions ?? [];
  return (
    <RemoteFrame
      title={title}
      peer={facts?.peer ?? null}
      access={access ?? undefined}
      until={until}
      led={badge.led}
      word={badge.word}
      notices={notices}
      leave={leaveView}
      menu={menuView}
      presence={presence}
      paneRef={bindPane}
      foot={
        <>
          {/* A pending decision, and who answered the last ones: above the composer, never in
              the conversation. */}
          {decisionZone}
          {mine.length > 0 && (
            <section className={styles.mine} aria-labelledby="remote-mine" data-testid="remote-suggestions">
              <h2 id="remote-mine" className={styles.mineHead}>
                {t("peers.pane.mine")}
              </h2>
              <ul>
                {mine.map((s) => {
                  const line = ownSuggestionLine(s.state, peer);
                  const own = words.current.byKey.get(s.client_key);
                  return (
                    <li key={s.suggestion_id} data-testid="remote-suggestion" data-state={s.state}>
                      <span className={styles.mineMain}>
                        <span className={styles.mineText}>
                          {own ?? t("peers.pane.suggestedAt", { time: shortTime(s.created_at) })}
                        </span>
                        <span className={styles.mineState}>
                          <Led tone={line.tone === "ok" ? "up" : "idle"} />
                          <span className={line.tone === "ok" ? styles.wordOk : undefined}>{line.word}</span>
                        </span>
                      </span>
                      {line.withdraw && (
                        <button
                          type="button"
                          className={`${btn.ghost} ${btn.compact} ${styles.withdraw}`}
                          disabled={withdrawing !== null}
                          aria-label={t("peers.pane.withdrawAria", { text: own ?? t("peers.pane.thisSuggestion") })}
                          onClick={() => void withdraw(s.suggestion_id)}
                        >
                          {withdrawing === s.suggestion_id ? t("peers.common.withdrawing") : t("peers.common.withdraw")}
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}
          {/* Asking for more access: its state in the foot, for a view or suggest grant. */}
          {foot.kind !== "none" && (
            <p className={together.foot} data-testid="remote-access" data-state={foot.kind}>
              <span className={together.footState}>
                <Led tone="idle" />
                <span data-testid="remote-access-text">{foot.text}</span>
              </span>
              {withdrawError && (
                <span className={together.footError} role="alert" data-testid="remote-access-error">
                  {said(t, withdrawError)}
                </span>
              )}
              {foot.kind === "waiting" ? (
                <button
                  type="button"
                  className={`${btn.ghost} ${btn.compact}`}
                  disabled={withdrawingAsk}
                  data-testid="remote-access-withdraw"
                  onClick={() => void withdrawAsk()}
                >
                  {withdrawingAsk ? t("peers.common.withdrawing") : t("peers.common.withdraw")}
                </button>
              ) : (
                <button
                  type="button"
                  className={`${btn.ghost} ${btn.compact}`}
                  data-testid="remote-access-ask"
                  onClick={(e) => setAskOpen({ target, trigger: e.currentTarget })}
                >
                  {t("peers.common.askForAccess")}
                </button>
              )}
            </p>
          )}
          {composerView ||
            (foot.kind === "none" && (
              <p className={together.foot}>
                <span className={together.footText} data-testid="remote-view-only">
                  {rich(t("peers.pane.viewOnly", protect({ detail: remoteViewOnlyText(peer) })), [
                    (s) => <b>{s}</b>,
                  ])}
                </span>
                {canAsk && (
                  <button
                    type="button"
                    className={`${btn.ghost} ${btn.compact}`}
                    data-testid="remote-access-ask"
                    onClick={(e) => setAskOpen({ target, trigger: e.currentTarget })}
                  >
                    {t("peers.common.askForAccess")}
                  </button>
                )}
              </p>
            ))}
          {overlays}
        </>
      }
    >
      <div
        ref={scroller}
        className={styles.transcript}
        data-testid="remote-transcript"
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}
      >
        {!snap && (
          <p className={styles.note} role="status">
            {t("peers.pane.loadingConversation")}
          </p>
        )}
        {snap && state.hasMore && (
          <div className={styles.older}>
            <button
              type="button"
              className={`${btn.ghost} ${btn.compact}`}
              disabled={historyBusy}
              data-testid="remote-older"
              onClick={() => void loadOlder()}
            >
              {historyBusy ? t("peers.common.loading") : t("peers.pane.showEarlier")}
            </button>
          </div>
        )}
        {snap && reads && <p className={styles.note}>{t("structured.receipt.othersSee")}</p>}
        {snap && turns.length === 0 && loose.length === 0 && (
          <p className={viewer.muted + " " + styles.note}>{t("peers.pane.noMessages")}</p>
        )}
        {turns.map((turn) => {
          const row = byTurn.get(turn.turn_id);
          return (
            // The viewer's own turn component, fed the checked projection. `images={false}`: an
            // attachment from a peer is never loaded, whatever it carries; it shows as its name.
            <ShareTurn
              key={turn.turn_id}
              turn={remoteTurnView(turn)}
              images={false}
              people={reads?.people}
              operatorName={peer}
              readerWords={readerWords(t)}
              // The same guarded resend as a loose row: `Delivery` draws it for `not_sent`
              // only, and it is the same message under the same key (#2061).
              // The turn itself proves the message arrived, and carries its symbol.
              foot={row?.delivery === "not_sent" ? <Delivery row={row} busy={sending} onResend={() => void submit(row)} /> : undefined}
            />
          );
        })}
        {loose.map((row) => (
          // A message sent from here that the conversation does not show (yet): this pane's own
          // words from memory, or none at all for one found again after a reload.
          <section key={row.client_key} className={viewer.turn} data-testid="remote-own-message">
            <div className={viewer.block} data-author="peer">
              <Avatar spec={{ kind: "peer" }} className={viewer.avatar} />
              <p className={viewer.who}>{t("peers.pane.youPeer")}</p>
              <p className={row.text === null ? `${viewer.text} ${viewer.muted}` : viewer.text}>
                {row.text ?? t("peers.pane.beforeReload")}
              </p>
              <Delivery row={row} busy={sending} onResend={() => void submit(row)} />
            </div>
          </section>
        ))}
      </div>
    </RemoteFrame>
  );
}
