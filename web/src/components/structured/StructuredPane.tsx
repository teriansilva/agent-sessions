import { useApiLogProps } from "../../theme/apiLookStore";
import { useBrand } from "../../app/brand";
import { t as tr } from "../../lib/i18n/runtime";
import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { isSessionLimit, openSessionLimit } from "../../lib/sessionLimit";
import {
  ArrowDown,
  ArrowLeftRight,
  BookMarked,
  Crosshair,
  Link2,
  History,
  Info,
  Mic,
  PanelRight,
  Paperclip,
  Send,
  ShieldOff,
  Square,
  SquareDashedBottom,
  Users,
  X,
  Zap,
} from "lucide-react";
import {
  createContext,
  Fragment,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ClipboardEvent as ReactClipboardEvent, KeyboardEvent, ReactNode } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router-dom";
import { memorySentence, oomKillSentence, ownLimitHelps } from "../../lib/memoryPressure";
import { settingsPath } from "../../routes/settingsTabs";
import { engineInfo, engineLabel, isAgent, useEngineRoster } from "../../app/engineRoster";
import { isNewSessionPlaceholder, useSessionsStore } from "../../app/sessionsStore";
import { useSessionLookup } from "../../app/useSessionRow";
import { isArchivedRefusal } from "../../lib/archived";
import { CLOSE_ARCHIVED } from "../../lib/termCloseCodes";
import { ArchivedStrip } from "../session/ArchivedStrip";
import { useArchivedSession } from "../session/useArchivedSession";
import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import {
  filesFromData,
  imageFilesFromAsyncClipboard,
  imageFilesFromData,
} from "../../lib/clipboardImages";
import {
  appendSent,
  confirmOperation,
  confirmSent,
  readSent,
  rebindSent,
  SENT_HISTORY_EVENT,
  SENT_HISTORY_KEY,
  type SentMessage,
} from "../../lib/sentHistory";
import { substituteFields, uploadStoredName } from "../../lib/templateMessage";
import type { TermStatus } from "../../lib/termSocket";
import { humanDuration } from "../../lib/format";
import { useCompactHead, useIsMobile } from "../../lib/useIsMobile";
import { SESSIONS_PATH } from "../../lib/routes";
import { reloadRoster } from "../../app/reloadRoster";
import { HandoffModal } from "../terminal/HandoffModal";
import { HeadActions, type HeadAction } from "../terminal/HeadActions";
import { PaneHeadActions } from "../sessions/PaneHeadActions";
import { HeadFacts } from "../terminal/HeadFacts";
import { KeyBar, type KeyAction } from "../terminal/KeyBar";
import type { PaneHost } from "../terminal/paneHost";
import { OpeningPanel } from "../terminal/SessionOpening";
import { resolveApiModel } from "../../lib/apiModel";
import { shareHeadAction } from "../sessions/shareAction";
import { AdoptToMissionModal } from "../sessions/AdoptToMissionModal";
import { missionLink } from "../../lib/missionLink";
import { SharePeerModal, SharePubliclyModal } from "../federation/lazyFederation";
import { PeerSuggestions } from "../federation/PeerSuggestions";
import { ShareStrip } from "../federation/ShareStrip";
import { SettledDecisionCard } from "../federation/PeerDecisions";
import together from "../federation/Together.module.css";
import type { FederationGrant } from "../../lib/federation";
import {
  cleanDecisions,
  decisionKeyOf,
  ownerRaceLine,
  recordLabel,
  seedParts,
  sendPeers,
  settledShown,
  startedFrom,
  type SeenRequest,
} from "../../lib/federationTogether";
import { PeerAttribution } from "../../share/Turns";
import { ReplyShareModal } from "../shares/ReplyShareModal";
import { SentMessagesModal } from "../terminal/SentMessagesModal";
import { TemplatePickerModal } from "../templates/TemplatePickerModal";
import { UploadImage } from "../templates/UploadImage";
import { useDictation } from "../terminal/useDictation";
import { SessionCallButton } from "../call/SessionCallButton";
import { CallbackBanner } from "../call/CallbackBanner";
import compose from "../terminal/Compose.module.css";
import term from "../terminal/Terminal.module.css";
import type {
  Containment,
  Template,
  StructuredBackgroundTask,
  StructuredRequest,
  StructuredAgentTurn,
  StructuredRisk,
  StructuredSnapshot,
  StructuredStopInventory,
  StructuredTool,
  StructuredTurn,
} from "../../types/api";
import chat from "../chat/ChatPane.module.css";
import { Avatar, type AvatarSpec } from "../chat/Avatar";
import { operatorAvatarSpec } from "../chat/avatarSpec";
import { useOperatorAvatarSrc } from "../../lib/operatorAvatar";
import { useConfig } from "../../app/config";
import { presenceTitle, presentLabel } from "../../lib/shareFormat";
import { Markdown } from "./Markdown";
import { LiveReply } from "./LiveReply";
import { applyTextDeltas, streaming } from "./streamDeltas";
import { useFollow } from "./useFollow";
import { ArrivalContext, useArrivals, useArriveClass, usePrimed } from "./arrivals";
import { BackgroundStrip } from "./BackgroundStrip";
import { ApiRail, type RailTab } from "./ApiRail";
import { DEFAULT_W as RAIL_DEFAULT_W, clampW, panelMode } from "../files/filePanelLayout";
import { StopConfirmDialog } from "./StopConfirmDialog";
import { WorkerEnds } from "./WorkerEnds";
import { fold, interleave, type ReplyPart } from "./activityOrder";
import { autoSendNowHead, useAlwaysSendNow } from "./alwaysSendNow";
import { conversationGroups, type ConversationGroup } from "./conversationOrder";
import { PermissionsDialog } from "./PermissionsDialog";
import { consumeStart, peekStart, type StartOutcome } from "./startHandoff";
import { HistoryTop } from "./HistoryTop";
import { useApiHistory } from "./useApiHistory";
import styles from "./StructuredPane.module.css";
import { DriverBar } from "./DriverBanner";
import { PropertiesSession } from "./PropertiesSession";
import {
  answerText,
  answerWire,
  backgroundWorking,
  choiceLabel,
  cutBySendNow,
  grantChoiceLabel,
  inlineGrants,
  ordinal,
  queuePositions,
  interruptTarget,
  isActive,
  isAgentTurn,
  operatorTurns,
  ownTurnInterruptible,
  operationFor,
  requestIds,
  questionAnswerIds,
  questionAnswerMessage,
  questionAnswerMode,
  questionPreview,
  requestQuestions,
  sendIdentity,
  requestRows,
  requestTitle,
  requestSummary,
  reviewOnly,
  messageTimestamp,
  openQuestionTurn,
  sendNowTarget,
  turnStateLabel,
  waitingBehindOwnTurn,
  hasBackgroundWork,
  hasBackgroundJobs,
  remedyWarning,
} from "./structuredView";
import { ChoiceQuestions } from "./Questions";
import { DockedQuestion, QuestionDock } from "./QuestionDock";
import { useDecisionDock } from "./useDecisionDock";
import { DecisionDock, QuestionDockTarget } from "./questionDockContext";
import {
  nextToPost,
  conversationReading,
  leftForRetry,
  mayResend,
  outboxEntry,
  recovered,
  recoveredOver,
  resendStands,
  stopCapture,
  type StopCapture,
  stopStands,
  reconcile,
  renewed,
  retried,
  revisionFor,
  unrecorded,
  updateEntry,
  withoutEntry,
  type OutboxEntry,
  type Remedy,
} from "./outbox";
import { ReadBy } from "../chat/ReadBy";
import { Receipt } from "../chat/Receipt";
import { otherReaders, type Reader, readerRows, turnReceipt } from "../chat/receipt";
import { SESSION_ROWS, useSeen } from "../chat/useSeen";
import { readerWords } from "../rooms/roomModel";
import { OutboxBlock } from "./Outbox";
import { NotSentRow } from "./NotSent";
import { SigninLink } from "./SigninLink";
import {
  type Attachment as NotSentAttachment,
  discardNotSent,
  notSentDiscarded,
  notSentState,
} from "./notSent";
import { useAlive, useLeaveGuard, useOutbox } from "./useOutbox";
import { TermUplinkVeil } from "../terminal/TermUplinkVeil";
import { useUplinkVeil } from "../terminal/useUplinkVeil";

/** While a turn runs, the event cursor is read this often; a change re-reads the snapshot. */
export const STRUCTURED_ACTIVE_POLL_MS = 1_000;
/** While a turn runs the events read also WAITS (#1727): the server holds it, at most 3 s, until
 *  the journal moves, so a streaming reply's text arrives at the worker's 200 ms flush cadence. A
 *  read that comes back sooner with nothing new was not held (the server's waiter cap, or an
 *  older server): the plain poll above takes over. */
export const STRUCTURED_EVENTS_WAIT_S = 3;
/** A held read that returned empty after at least this long really waited: read again at once. */
const HELD_MS = 2_000;
/** While a turn runs and text arrives as events, the whole snapshot is still re-read this often:
 *  lifecycle facts that write no journal record (an idle exit, read only) show within it. */
const FULL_READ_MS = 5_000;
/** Idle: background activity (or another tab) can still change the conversation. */
export const STRUCTURED_IDLE_POLL_MS = 10_000;
/** Always send now (#1447): automatic Send now attempts per queued message before it waits for
 *  a click (a refusal while the agent's turn is not acknowledged yet clears up on its own). */
const AUTO_SEND_TRIES = 5;
/** An acknowledged Interrupt whose turn has not ended may be pressed again after this. */
const STOPPING_RETRY_MS = 10_000;
/** Reconnect back-off ceiling after failed reads. */
const MAX_BACKOFF_MS = 15_000;
/** How long a read gap during a start is held from the uplink veil (#1647); the veil then adds its
 *  own LOST_GRACE_MS, so the gap shows after 15 s in all. */
export const START_VEIL_HOLD_MS = 10_000;
/** Files/pictures per message — the server checks the same shared four-attachment cap. */
const MAX_ATTACHMENTS = 4;

/** Match the server's safe display name. Keep collision/leading numeric prefixes intact. */
const attachmentName = (path: string) => uploadStoredName(path).replace(/^\d{8}-\d{6}-/, "");

const uuid = () => crypto.randomUUID();

/** The pane's load error for a session the server does not know: one value, so a poll that
 *  finds it gone again changes nothing. */
const NOT_FOUND = keep("structured.load.notFound");

function detail(e: unknown, fallback: Said): Said {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

/** How long a queued message has waited (#1644), from the time it was queued as the server keeps
 *  it (its header shows that time): a refresh or a reconnect shows the same wait, never a timer
 *  that restarts with the page. */
function QueuedReceipt({ ts, label }: { ts: number; label: string }) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now() / 1000);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 30_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <Receipt state="sent" label={label} live
      detail={t("structured.queuedFor", { duration: humanDuration(Math.max(0, now - ts)) })} />
  );
}

/** The closed reason a Send now refusal carries (#1644), or null for any other refusal. */
function refusalReason(e: unknown): "would_stop_background" | "inventory_changed" | null {
  const reason = e instanceof ApiError ? (e.record as { reason?: unknown } | undefined)?.reason : null;
  return reason === "would_stop_background" || reason === "inventory_changed" ? reason : null;
}

/** A task as the Stop all and send choice names it: its own description, else its id. */
function taskLabel(task: StructuredBackgroundTask): string {
  return task.description || task.summary || task.task_type || task.task_id;
}

/** The action a refused send names (#1725), from the server's closed set; anything else is none. */
function remedyOf(e: unknown): Remedy | undefined {
  const remedy = e instanceof ApiError ? (e.record as { remedy?: unknown } | undefined)?.remedy : null;
  return remedy === "retry" || remedy === "stop_resume" || remedy === "resume_with_attachments"
    ? remedy
    : undefined;
}

/** The server refused a send because its revision moved (#1420): its closed reason, never the words.
 *  Whether that was a real change is for the fresh read to say. */
function revisionMoved(e: unknown): boolean {
  return (
    e instanceof ApiError &&
    e.status === 409 &&
    (e.record as { reason?: unknown } | undefined)?.reason === "revision_changed"
  );
}

/** A server answer (4xx) means the request was NOT taken; anything else may have been. */
function definite(e: unknown): boolean {
  return e instanceof ApiError && e.status < 500;
}

/** The server refused a send because BattleLab could not write the session's record (#1733):
 *  409 with the closed reason `journal_unwritable`. Nothing was claimed. */
/** The error class of a `journal_unwritable` refusal (#2942), or `undefined` (an older server). */
function journalCause(e: unknown): string | undefined {
  const cause = e instanceof ApiError ? (e.record as { cause?: unknown } | undefined)?.cause : undefined;
  return typeof cause === "string" ? cause : undefined;
}

function journalUnwritable(e: unknown): boolean {
  return (
    e instanceof ApiError &&
    e.status === 409 &&
    (e.record as { reason?: unknown } | undefined)?.reason === "journal_unwritable"
  );
}

interface Deciding {
  /** The exact request: native request ids repeat across turns and worker generations, so the
   *  turn and the presented payload's digest are part of its identity. */
  key: string;
  request_id: string;
  decision: string;
  /** With `decision: "always"` (#1339): the one offered grant it sends. */
  grant?: string;
  /** With `decision: "answer"` (#1463): the exact answers it sends, frozen with its id, so a retry
   *  can only resend them. */
  answers?: Answers;
  decision_id: string;
  /** `sending` — awaiting the server; `sent` — accepted, awaiting the agent (the next snapshot
   *  settles it); `unknown` — no answer came back, so it may or may not have landed. */
  phase: "sending" | "sent" | "unknown";
}

type Answers = ({ selected: string[] } | { other: string })[];
type OnDecide = (req: StructuredRequest, choice: string, grant?: string, answers?: Answers) => void;
/** A question answered as the operator's next message (#1463 `message` mode), while it is on its
 *  way: its own operation id, so a retry resends the identical message and never duplicates it. */
type MessageAnswer = { id: string; text: string; phase: "sending" | "unknown" | "refused"; message?: Said };
type OnAnswerAsMessage = (req: StructuredRequest, text: string, retry?: MessageAnswer) => void;

function requestKey(req: StructuredRequest): string {
  return `${req.turn_id}\u0000${req.request_id}\u0000${req.payload_digest ?? ""}`;
}

/** An async question's answer (#1463) while its outcome is open. Bound to the question it
 *  answers, so a Retry resends the identical operation and the server can refuse it once that
 *  question has closed. */
type HeldAnswer = {
  session: string;
  question: string;
  id: string;
  text: string;
  phase: "sending" | "unknown" | "refused";
  message?: Said;
  /** The action its refusal names (#1725). */
  remedy?: Remedy;
};

function Patch({ files }: { files: { path: string; diff: string }[] }) {
  return (
    <div className={styles.patch} data-testid="structured-patch">
      {files.map((f) => (
        <div key={f.path}>
          <div className={styles.patchFile}>{f.path}</div>
          {f.diff.split("\n").map((line, i) => (
            <div
              key={i}
              className={
                line.startsWith("+") && !line.startsWith("+++")
                  ? styles.add
                  : line.startsWith("-") && !line.startsWith("---")
                    ? styles.del
                    : undefined
              }
            >
              {line || " "}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

/** The advisory risk of one command (#1339), on a card or a tool row. `RISKY` + reasons in the
 *  warning status colour; "not classified" stays quiet. Nothing is ever labelled safe. */
export function RiskMark({ risk }: { risk?: StructuredRisk | null }) {
  const t = useT();
  if (!risk || risk.level === "none") return null;
  if (risk.level === "risky") {
    return (
      <span className={styles.risky} data-testid="structured-risk" data-level="risky">
        <b>{t("structured.risk.risky")}</b>
        {risk.reasons.length > 0 && <span> — {risk.reasons.join("; ")}</span>}
      </span>
    );
  }
  return (
    <span className={styles.unclassified} data-testid="structured-risk" data-level={risk.level}>
      {t("structured.risk.unclassified")}
    </span>
  );
}

/** Claude's `AskUserQuestion` (#1463): the agent's question with its options, answered, skipped
 *  or stopped — never approved. A decision in flight freezes the choices with its exact answers. */
function QuestionRequest({
  req,
  questions,
  agent,
  deciding,
  readOnly,
  interrupting,
  onDecide,
  sent,
  answered,
  onAnswerAsMessage,
}: {
  req: StructuredRequest;
  questions: NonNullable<ReturnType<typeof requestQuestions>>;
  agent: string;
  deciding: Deciding | null;
  readOnly: boolean;
  interrupting: boolean;
  onDecide: OnDecide;
  /** This question's answer on its way as a message (`message` mode). */
  sent: MessageAnswer | null;
  /** The answer already in the conversation (survives a reload; may come from another tab):
   *  its text, so the card says WHAT was sent. Only the stop is left. */
  answered: string | null;
  onAnswerAsMessage: OnAnswerAsMessage;
}) {
  const t = useT();
  const brand = useBrand();
  const mine = deciding?.key === requestKey(req) ? deciding : null;
  const asMessage = questionAnswerMode(req) === "message";
  const sending = sent?.phase === "sending" || sent?.phase === "unknown" || answered !== null;
  const answerLabel = (a: Answers | undefined) =>
    (a ?? []).map((x) => ("other" in x ? x.other : x.selected.join(", "))).join(" · ");
  const mineText = t("structured.quoted", {
    text: mine?.decision === "answer" ? answerLabel(mine.answers) : choiceLabel(mine?.decision ?? "", req),
  });
  return (
    <div data-testid="structured-request" data-kind={req.kind}>
      {/* Pinned in the pane's dock above the composer (#2234); its marker stays here. */}
      <DockedQuestion key={requestKey(req)} label={requestTitle(req, agent, brand.name)}>
      <ChoiceQuestions
        key={requestKey(req)}
        testId="structured-ask"
        heading={requestTitle(req, agent, brand.name)}
        questions={questions}
        allowOther
        disabled={readOnly || !!mine || sending || (asMessage && interrupting)}
        submitLabel={questions.length > 1 ? t("structured.question.sendAnswers") : t("structured.question.sendAnswer")}
        onSubmit={(answers) =>
          asMessage
            ? onAnswerAsMessage(req, questionAnswerMessage(questions, answers))
            : onDecide(req, "answer", undefined, answers.map(answerWire))
        }
        status={
          answered !== null && !mine ? (
            <p className={styles.pendingDecision} role="status" data-testid="structured-ask-message-status">
              {sent?.text && sent.text !== answered
                ? t("structured.question.otherAnswerSent", { answered, agent })
                : t("structured.question.answersSent", { agent })}
            </p>
          ) : sent && !mine ? (
            <p className={styles.pendingDecision} role="status" data-testid="structured-ask-message-status">
              {sent.phase === "sending"
                ? t("structured.question.sendingAnswers")
                : sent.phase === "unknown"
                  ? t("structured.question.answersMayNotHaveReached", { product: brand.name })
                  : t("structured.notSentReason", { reason: said(t, sent.message) })}
            </p>
          ) : mine && (
            <p className={styles.pendingDecision} role="status" data-testid="structured-deciding">
              {mine.phase === "sending"
                ? t("structured.deciding.sending", { choice: mineText })
                : mine.phase === "sent"
                  ? t("structured.deciding.sent", { choice: mineText, agent })
                  : mine.decision === "answer"
                    ? t("structured.deciding.answerMayNotHaveReached", { choice: mineText, product: brand.name })
                    : t("structured.deciding.decisionMayNotHaveReached", { choice: mineText, product: brand.name })}
            </p>
          )
        }
        actions={
          answered !== null && (!mine || mine.phase === "unknown") ? (
            <button
              type="button"
              className={chat.send}
              disabled={readOnly || interrupting || mine?.phase === "sending"}
              data-testid="structured-ask-stop"
              onClick={() => onDecide(req, "cancel")}
            >
              {t("structured.question.stop")}
            </button>
          ) : sent?.phase === "unknown" && !mine ? (
            <button
              type="button"
              className={chat.send}
              disabled={readOnly}
              data-testid="structured-ask-retry"
              onClick={() => onAnswerAsMessage(req, sent.text, sent)}
            >
              {t("structured.question.retryAnswers")}
            </button>
          ) : mine?.phase === "unknown" ? (
            <button
              type="button"
              className={chat.send}
              disabled={readOnly}
              data-testid="structured-ask-retry"
              onClick={() => onDecide(req, mine.decision, undefined, mine.answers)}
            >
              {t("structured.deciding.retry", { choice: mineText })}
            </button>
          ) : (
            req.choices
              .filter((c) => c === "reject" || c === "cancel")
              .map((c) => (
                <button
                  key={c}
                  type="button"
                  className={chat.ghost}
                  disabled={readOnly || !!mine || sending || (c === "cancel" && interrupting)}
                  onClick={() => onDecide(req, c)}
                >
                  {choiceLabel(c, req)}
                </button>
              ))
          )
        }
        hint={() =>
          asMessage
            ? t("structured.question.hintAsMessage", { agent })
            : req.choices.includes("reject")
              ? t("structured.question.hintSkip", { agent })
              : null
        }
      />
      </DockedQuestion>
      {/* The complete request the answer goes back with (Hermes #6477): an answer returns the
          original input, so nothing in it may be hidden behind the picker. */}
      <details className={styles.requestDetails} data-testid="structured-ask-details">
        <summary>{t("structured.request.details")}</summary>
        <div className={styles.detailsScroll}>
          <pre className={styles.json}>{JSON.stringify(req.payload ?? null, null, 2)}</pre>
        </div>
      </details>
    </div>
  );
}

/** The owner's extra line on a pending request while a peer could also answer it (#2062):
 *  "<peer> can send, so it may also approve this once or reject it. The first answer counts."
 *  `null` when no live `send` grant exists. */
const PeerRaceLine = createContext<string | null>(null);

function RequestCard({
  req,
  agent,
  deciding,
  readOnly,
  onDecide,
  folder,
  onInterrupt,
  interrupting,
  note,
}: {
  req: StructuredRequest;
  folder?: string;
  onInterrupt: () => void;
  interrupting: boolean;
  agent: string;
  deciding: Deciding | null;
  readOnly: boolean;
  onDecide: OnDecide;
  /** A line above the decision: who is asking, when it isn't the operator's turn (#1725). */
  note?: string;
}) {
  const t = useT();
  const brand = useBrand();
  const mine = deciding?.key === requestKey(req) ? deciding : null;
  // Never on a background task's request: a peer is never offered one.
  const raceLine = useContext(PeerRaceLine);
  const peerLine = !readOnly && !req.background_task && !mine ? raceLine : null;
  const always = req.choices.includes("approve") ? (req.always ?? []) : [];
  const inline = inlineGrants(always);
  const [alwaysOpen, setAlwaysOpen] = useState(false);
  // Focus moves INTO the grants when they open and back to the toggle on Escape (#1339).
  const alwaysToggle = useRef<HTMLButtonElement>(null);
  const alwaysList = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!alwaysOpen) return;
    const list = alwaysList.current;
    list?.scrollIntoView?.({ block: "nearest" });
    list?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
  }, [alwaysOpen]);
  const decidedGrant = mine?.grant ? always.find((g) => g.id === mine.grant) : undefined;
  const mineLabel = mine
    ? mine.decision === "always" && decidedGrant
      ? t("structured.request.grantChoice", {
        choice: inline ? grantChoiceLabel(decidedGrant, req) : choiceLabel("always", req),
        grant: decidedGrant.label,
      })
      : choiceLabel(mine.decision, req)
    : "";
  const summary = requestSummary(req, folder);
  // A question BattleLab can't offer as choices still reads as a question, not as JSON (#1463).
  const preview = questionPreview(req);
  const rows = requestRows(req);
  const ids = requestIds(req);
  const declineOnly = reviewOnly(req);
  return (
    <section
      className={styles.card}
      aria-label={requestTitle(req, agent, brand.name)}
      data-testid="structured-request"
      data-kind={req.kind}
    >
      <div className={styles.cardHead}>
        <span className={styles.ledAsk} aria-hidden="true" />
        {requestTitle(req, agent, brand.name)}
      </div>
      {req.risk && req.risk.level !== "none" && (
        <p className={styles.riskLine}>
          <RiskMark risk={req.risk} />
        </p>
      )}
      {preview ? (
        <div className={styles.actionSummary} data-testid="structured-question-preview">
          <p className={styles.why}>
            {req.background_task
              ? t("structured.request.previewBackground")
              : t("structured.request.previewNoChoices", { agent, product: brand.name })}
          </p>
          {preview.map((q, i) => (
            <div key={i} className={styles.previewQuestion}>
              <p>
                {q.header && <span className={styles.previewTag}>{q.header}</span>}
                <b>{q.title}</b>
              </p>
              <ul>
                {q.options.map((o, j) => (
                  <li key={j}>
                    {o.label}
                    {o.description && <small> — {o.description}</small>}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
      <div className={styles.actionSummary}>
        <code className={styles.actionText}>{summary.action}</code>
        {summary.folder && <p className={styles.requestFolder}>{summary.folder}</p>}
        {summary.reason && <p className={styles.requestReason}>{summary.reason}</p>}
      </div>
      )}
      {rows.filter((row) => row.kind === "patch" && row.files).map((row) => (
        <div className={styles.actionSummary} key={row.key}><Patch files={row.files!} /></div>
      ))}
      {declineOnly && req.kind === "file_change" && (
        <p className={styles.why} data-testid="structured-review-only">
          {rich(t("structured.request.reviewOnly", protect({ agent, product: brand.name })), [(s) => <b>{s}</b>])}
        </p>
      )}
      {note && <p className={styles.originNote}>{note}</p>}
      {mine && (
        <p className={styles.pendingDecision} role="status" data-testid="structured-deciding">
          {mine.phase === "sending"
            ? t("structured.deciding.sending", { choice: t("structured.quoted", { text: mineLabel }) })
            : mine.phase === "sent"
              ? t("structured.deciding.sent", { choice: t("structured.quoted", { text: mineLabel }), agent })
              : t("structured.deciding.decisionMayNotHaveReached", {
                choice: t("structured.quoted", { text: mineLabel }),
                product: brand.name,
              })}
        </p>
      )}
      <div className={styles.actions}>
        {mine?.phase === "unknown" ? (
          <button
            type="button"
            className={chat.ghost}
            disabled={readOnly}
            onClick={() => onDecide(req, mine.decision, mine.grant)}
          >
            {t("structured.deciding.retry", { choice: t("structured.quoted", { text: mineLabel }) })}
          </button>
        ) : (
          req.choices.flatMap((choice) => {
            const button = (
              <button
                key={choice}
                type="button"
                className={choice === "approve" ? chat.send : chat.ghost}
                disabled={readOnly || !!mine}
                onClick={() => onDecide(req, choice)}
              >
                {choiceLabel(choice, req)}
              </button>
            );
            if (choice !== "approve" || always.length === 0) return [button];
            // Each inline grant is one click; its full label rides on hover and in Details.
            if (inline) {
              return [
                button,
                ...inline.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    className={chat.send}
                    title={g.label}
                    data-testid="structured-always"
                    data-scope={g.scope}
                    disabled={readOnly || !!mine}
                    onClick={() => onDecide(req, "always", g.id)}
                  >
                    {grantChoiceLabel(g, req)}
                  </button>
                )),
              ];
            }
            return [
              button,
              <button
                key="always"
                ref={alwaysToggle}
                type="button"
                className={chat.send}
                aria-expanded={alwaysOpen}
                aria-controls={`always-${req.request_id}`}
                data-testid="structured-always"
                disabled={readOnly || !!mine}
                onClick={() => setAlwaysOpen((v) => !v)}
              >
                {choiceLabel("always", req)} {alwaysOpen ? "▴" : "▾"}
              </button>,
            ];
          })
        )}
        {/* A background task's request has no turn to stop (#1725): approve once or decline. */}
        {!req.choices.includes("cancel") && !req.background_task && (
          <button type="button" className={chat.ghost} disabled={readOnly || interrupting}
            onClick={onInterrupt}>{t("structured.choice.rejectAndStop")}</button>
        )}
      </div>
      {peerLine && (
        <p className={styles.originNote} data-testid="structured-peer-race">
          {peerLine}
        </p>
      )}
      <details className={styles.requestDetails}>
        <summary>{t("structured.request.details")}</summary>
        <div className={styles.detailsScroll}>
          <dl className={styles.kv}>
            {rows.map((row) => (
              <div className={styles.kvRow} key={row.key} data-testid="structured-field" data-field={row.key}>
                <dt>{row.label}</dt>
                <dd>
                  {row.kind === "patch" && row.files ? (
                    <pre className={styles.json}>{JSON.stringify(row.files, null, 2)}</pre>
                  ) : row.kind === "code" ? (
                    <code className={styles.cmd}>{row.text}</code>
                  ) : row.kind === "json" ? (
                    <pre className={styles.json}>{row.text}</pre>
                  ) : row.kind === "suggestions" ? (
                    <>
                      <pre className={styles.json}>{row.text}</pre>
                      <span className={styles.aside}>
                        {always.length > 0
                          ? t("structured.request.suggestionsOffered")
                          : t("structured.request.suggestionsNone", { product: brand.name })}
                      </span>
                    </>
                  ) : (
                    row.text
                  )}
                </dd>
              </div>
            ))}
            {inline && (
              <div className={styles.kvRow} data-testid="structured-field" data-field="grants">
                <dt>{t("structured.request.standingGrants")}</dt>
                <dd>
                  {inline.map((g) => (
                    <p key={g.id}>
                      <b>{grantChoiceLabel(g, req)}:</b> {g.label}
                    </p>
                  ))}
                </dd>
              </div>
            )}
          </dl>
          <p className={styles.ids}>
            {[
              t("structured.request.idRequest", { id: req.request_id }),
              ...ids,
              req.payload_digest ? t("structured.request.idDigest", { digest: req.payload_digest.slice(0, 8) }) : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>
      </details>
      {alwaysOpen && !mine && !inline && always.length > 0 && (
        <ul
          ref={alwaysList}
          className={styles.alwaysList}
          id={`always-${req.request_id}`}
          aria-label={t("structured.request.standingGrantsAria")}
          onKeyDown={(e) => {
            if (e.key !== "Escape") return;
            e.preventDefault();
            setAlwaysOpen(false);
            alwaysToggle.current?.focus();
          }}
        >
          {always.map((g) => (
            <li key={g.id}>
              <button
                type="button"
                className={styles.alwaysOption}
                data-testid="structured-always-option"
                data-scope={g.scope}
                disabled={readOnly}
                onClick={() => {
                  setAlwaysOpen(false);
                  onDecide(req, "always", g.id);
                }}
              >
                {g.label}
              </button>
            </li>
          ))}
          <li className={styles.aside}>
            {t("structured.request.onlyProposed", { agent, product: brand.name })}
          </li>
        </ul>
      )}
    </section>
  );
}

/** A background task's permission request (#1725): the usual request card under its origin, shown
 *  on its own, whether or not a turn of the operator's runs. Attributed to the task, never to a
 *  turn; approved once or declined, and it stays decidable after the operator's turn ends. */
function BackgroundRequest({ req, folder, agent, deciding, readOnly, onDecide }: {
  req: StructuredRequest;
  folder?: string;
  agent: string;
  deciding: Deciding | null;
  readOnly: boolean;
  onDecide: OnDecide;
}) {
  const t = useT();
  const origin = req.background_task!;
  return (
    <div className={styles.backgroundRequest} data-testid="structured-background-request">
      <p className={styles.originHead} data-testid="structured-request-origin">
        <span className={styles.ledAsk} aria-hidden="true" />
        {t("structured.background.origin")} · <span className={styles.originName}>{origin.description || origin.task_id}</span>
      </p>
      <RequestCard req={req} folder={folder} agent={agent} deciding={deciding} readOnly={readOnly}
        onDecide={onDecide} onInterrupt={() => {}} interrupting={false}
        note={t("structured.background.note")} />
    </div>
  );
}

/** While the pointer is in the queue, preserve space before a pending sibling so answering
 * cannot move another action underneath it. The queue retires unneeded slots separately. */
function RequestSlot({ children, active }: { children: React.ReactNode; active: boolean }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    if (!active || !box.current || typeof ResizeObserver === "undefined") return;
    const el = box.current;
    const resize = new ResizeObserver(() => setHeight(el.getBoundingClientRect().height));
    resize.observe(el);
    return () => resize.disconnect();
  }, [active]);
  return <div ref={box} style={active ? undefined : { minHeight: height }}>
    {active ? children : <p className={styles.closedRequest}>{t("structured.request.closed")}</p>}
  </div>;
}

function RequestQueue({ requests, render, label, dockKey }: {
  requests: StructuredRequest[];
  render: (req: StructuredRequest) => React.ReactNode;
  /** Pins the whole queue in the pane's decision dock (#2668) under this marker label; without
   *  one it renders in place. The queue keeps its own behaviour there (#1725's stable slots,
   *  focus hand-off), so the dock only moves where it is drawn. */
  label?: string;
  dockKey?: string;
}) {
  const t = useT();
  const queue = useRef<HTMLDivElement>(null);
  const focused = useRef<string | null>(null);
  const arrive = useArriveClass();
  const [retaining, setRetaining] = useState(false);
  const [order, setOrder] = useState<string[]>(requests.map(requestKey));
  const pending = requests.map(requestKey);
  const keys = retaining ? [...order] : order.filter((key) => pending.includes(key));
  // A closed suffix protects no sibling. Retire it BEFORE appending new requests, including
  // snapshots which both settle one request and introduce its successor in the same turn.
  while (keys.length && !pending.includes(keys[keys.length - 1])) keys.pop();
  keys.push(...pending.filter((key) => !keys.includes(key)));
  // Adjust derived order before committing children, without an extra effect/render pass.
  if (keys.length !== order.length || keys.some((key, i) => key !== order[i])) setOrder(keys);
  useEffect(() => {
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !queue.current?.contains(event.target)) {
        focused.current = null;
        setRetaining(false);
      }
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, []);
  useLayoutEffect(() => {
    if (!focused.current || pending.includes(focused.current)) return;
    focused.current = null;
    const root = queue.current;
    // An acknowledgement removes the focused button. Hand off only its focus, never focus
    // belonging to the composer or another pane, and never scroll buttons under the pointer.
    if (document.activeElement !== document.body && !root?.contains(document.activeElement)) return;
    (root?.querySelector<HTMLElement>("button:not(:disabled)")
      ?? root?.querySelector<HTMLElement>("[data-testid=structured-queue]"))?.focus({ preventScroll: true });
  });
  if (!requests.length) return null;
  const body = <div ref={queue} className={styles.queue}
    onPointerEnter={() => setRetaining(true)}
    onPointerLeave={(event) => { if (event.pointerType === "mouse") setRetaining(false); }}
    onBlurCapture={(event) => {
      if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) focused.current = null;
    }}>
    <p className={styles.queueHead} data-testid="structured-queue" tabIndex={-1}>
      {t("structured.queue.waiting", { count: requests.length, n: String(requests.length) })}
    </p>
    {keys.map((key) => {
      const req = requests.find((r) => requestKey(r) === key);
      return <div key={key} className={arrive(`req:${key}`).trim() || undefined}
        onFocusCapture={() => { focused.current = key; }}>
        <RequestSlot active={!!req}>{req && render(req)}</RequestSlot>
      </div>;
    })}
  </div>;
  if (!label) return body;
  return (
    <DockedQuestion
      dockKey={dockKey ?? `queue:${requestKey(requests[0])}`}
      label={label}
      count={requests.length}
      hint={t("structured.queue.decideBelow")}
      markerTestId="structured-decision-marker"
    >
      {body}
    </DockedQuestion>
  );
}

/** The marker's words for a docked queue: the one request's title, or how many wait. */
function queueLabel(requests: StructuredRequest[], agent: string, product: string, background = false): string {
  if (requests.length === 1) return requestTitle(requests[0], agent, product);
  const values = { count: requests.length, n: String(requests.length) };
  return background ? tr("structured.queue.backgroundWaiting", values) : tr("structured.queue.waiting", values);
}

/** The `Esc` beside an Interrupt button; shown only with a fine pointer (CSS). */
function EscHint() {
  const t = useT();
  return (
    <kbd className={styles.kbd} aria-hidden="true">
      {t("structured.escKey")}
    </kbd>
  );
}

function toolCount(tools: StructuredTool[], truncated: boolean): string {
  return truncated
    ? tr("structured.tools.countLatest", { n: String(tools.length) })
    : tr("structured.tools.count", { n: String(tools.length) });
}

function ToolList({ tools, label, turnId }: { tools: StructuredTool[]; label: string; turnId: string }) {
  const arrive = useArriveClass();
  return (
    <ul className={chat.tools} aria-label={label}>
      {tools.map((t) => (
        <li key={t.id} className={`${chat.tool}${arrive(`tool:${turnId}:${t.id}`)}`} data-testid="structured-tool">
          <span className={chat.toolVerb}>{t.name}</span>
          {t.summary && <code className={chat.toolPath}>{t.summary}</code>}
          {t.outcome && <span className={chat.toolDetail}>{t.outcome}</span>}
          <RiskMark risk={t.risk} />
        </li>
      ))}
    </ul>
  );
}

/** The tool rows grouped in the order they ran: one block before any text, or none. */
function activityGroups(reply: string | null, tools: StructuredTool[], breaks?: number[]) {
  const order = interleave(reply, tools, breaks);
  const groups = order
    ? [order.lead, ...order.parts.map((p) => p.tools)].filter((g) => g.length)
    : tools.length ? [tools] : [];
  return { order, first: groups[0], last: groups[groups.length - 1] };
}

/** What this view did not load before a long turn's reply (#1643): a truthful count, never shown
 *  as folded — the fold only ever holds loaded messages. */
function hasOmission(omitted?: { messages: number; chars: number } | null): boolean {
  return !!omitted && (omitted.messages > 0 || omitted.chars > 0);
}

function NotLoaded({ omitted }: { omitted?: { messages: number; chars: number } | null }) {
  const t = useT();
  if (!omitted || !hasOmission(omitted)) return null;
  return (
    <p className={styles.notLoaded} data-testid="structured-not-loaded">
      {omitted.messages
        ? t("structured.notLoaded.updates", { count: omitted.messages, n: omitted.messages.toLocaleString() })
        : t("structured.notLoaded.text")}
    </p>
  );
}

/** A long turn's reply (#1643): above eight loaded messages, the older ones behind one disclosure,
 *  the newest three (a finished turn's final reply among them) always out. A first message whose
 *  start was not loaded says so before its text. */
function FoldedReply({
  parts,
  partialStart,
  renderPart,
  signals,
}: {
  parts: ReplyPart[];
  partialStart: boolean;
  renderPart: (part: ReplyPart, end: boolean) => ReactNode;
  /** What the folded activity says that must never be hidden by the fold (Hermes on #1651): the
   *  live "Working" of the newest calls, failed and risky activity. Shown on its summary. */
  signals: (folded: StructuredTool[][]) => ReactNode;
}) {
  const t = useT();
  const folded = fold(parts);
  const lead = partialStart && (
    <p className={styles.notLoaded} data-testid="structured-partial-start">
      {t("structured.notLoaded.partialStart")}
    </p>
  );
  const run = (list: ReplyPart[], last: boolean) =>
    list.map((part, i) => (
      <Fragment key={i}>
        {i === 0 && part.message === 0 && lead}
        {renderPart(part, last && i === list.length - 1)}
      </Fragment>
    ));
  if (!folded) return <>{run(parts, true)}</>;
  return (
    <>
      <details className={styles.fold} data-testid="structured-fold">
        <summary>
          {t("structured.fold.earlierUpdates", { count: folded.count, n: folded.count.toLocaleString() })}
          {signals(folded.folded.map((p) => p.tools))}
        </summary>
        {run(folded.folded, false)}
      </details>
      {run(folded.shown, true)}
    </>
  );
}

/** A turn the agent ran for itself (#1438): a scheduled wake-up, a task notification. Its activity
 *  is collapsed with the latest call live in the summary; Interrupt (and Esc) stop it — the turn,
 *  never the worker. */
function AgentTurnView({
  turn,
  beforeReply,
  agent,
  interruptible,
  ahead,
  readOnly,
  live,
  stopping,
  onInterrupt,
  question,
}: {
  turn: StructuredAgentTurn;
  beforeReply?: ReactNode;
  agent: string;
  interruptible: boolean;
  /** The operator's message waits behind this turn in the agent's own queue (#1475). */
  ahead: boolean;
  readOnly: boolean;
  live: boolean;
  stopping: boolean;
  onInterrupt: (turnId: string) => void;
  /** The question block when this turn's question is still open (#1463). */
  question?: ReactNode;
}) {
  const t = useT();
  const running = turn.state === "running";
  const latest = turn.tools[turn.tools.length - 1];
  const arrive = useArriveClass();
  const primed = usePrimed();
  const ended =
    turn.state === "interrupted"
      ? t("structured.turn.interrupted")
      : turn.state === "failed"
        ? t("structured.turn.failed")
        : null;
  const bars = (
    <span className={chat.bars} aria-hidden="true">
      <span />
      <span />
      <span />
    </span>
  );
  const { order, first, last } = activityGroups(turn.reply, turn.tools, turn.reply_breaks);
  // The turn's state rides on its newest block; only the oldest can be missing earlier calls.
  const activity = (tools: StructuredTool[]) => (
    <details className={styles.activity} data-testid="structured-agent-activity">
      <summary>
        {running && tools === last && bars}
        {running && tools === last && `${t("structured.agentTurn.working")} · `}
        {toolCount(tools, turn.tools_truncated && tools === first)}
        {ended && tools === last && <span className={styles.activityFailed}> · {ended}</span>}
        {tools.some((tool) => tool.risk?.level === "risky") && (
          <span className={styles.activityRisk}> · {t("structured.activity.risky")}</span>
        )}
        {running && tools === last && latest && (
          <span className={styles.latest} data-testid="structured-agent-latest">
            <b>{latest.name}</b> {latest.summary}
          </span>
        )}
      </summary>
      <ToolList tools={tools} label={t("structured.agentTurn.toolsLabel")} turnId={turn.turn_id} />
    </details>
  );
  const reply = (text: string, end: boolean) => (
    <div className={`${chat.txt} ${styles.ownReply}`} data-testid="structured-agent-reply">
      {/* Its own turns show settled messages only, so no caret: each new one fades in (#1727). */}
      {running ? (
        <LiveReply text={end && turn.reply_truncated ? `${text}…` : text} caret={false} appear={primed} />
      ) : (
        <Markdown text={end && turn.reply_truncated ? `${text}…` : text} />
      )}
    </div>
  );
  return (
    <section
      className={`${styles.ownTurn}${arrive(`turn:${turn.turn_id}`)}`}
      data-testid="structured-agent-turn"
      data-state={turn.state}
      aria-label={t("structured.agentTurn.aria", { agent })}
    >
      <MessageHeader
        speaker={t("structured.agentTurn.speaker", { agent })}
        kind="assistant"
        ts={turn.ts}
        shareTurn={turn.state === "completed" && turn.reply ? turn.turn_id : undefined}
      />
      {turn.tools.length > 0 ? (
        (order ? order.lead.length > 0 : true) && activity(order ? order.lead : turn.tools)
      ) : running ? (
        <div className={chat.wait}>
          {bars}
          {t("structured.agentTurn.working")}
        </div>
      ) : (
        ended && <p className={`${styles.ownNote} ${styles.activityFailed}`}>{ended}</p>
      )}
      {beforeReply}
      {/* Also with no reply text at all: a turn the shared budget left nothing for (#1643). */}
      <NotLoaded omitted={turn.reply_omitted} />
      {order ? (
        <FoldedReply
          parts={order.parts}
          partialStart={!!turn.first_message_partial}
          renderPart={(part, end) => (
            <>
              {reply(part.text, end)}
              {part.tools.length > 0 && activity(part.tools)}
            </>
          )}
          signals={(groups) => (
            <>
              {running && groups.includes(last) && <span> · {t("structured.agentTurn.working")}</span>}
              {ended && groups.includes(last) && (
                <span className={styles.activityFailed}> · {ended}</span>
              )}
              {groups.flat().some((tool) => tool.risk?.level === "risky") && (
                <span className={styles.activityRisk}> · {t("structured.activity.risky")}</span>
              )}
            </>
          )}
        />
      ) : (
        turn.reply && reply(turn.reply, true)
      )}
      {question}
      {!!turn.oom_kills && <OomNotice count={turn.oom_kills} />}
      {turn.state === "failed" && turn.reason && (
        <p className={`${styles.ownNote} ${styles.activityFailed}`} role="alert">{turn.reason}</p>
      )}
      {running && live && !readOnly && (
        interruptible ? (
          <div className={styles.ownControls}>
            <button
              type="button"
              className={`${chat.ghost} ${styles.interrupt}`}
              disabled={stopping}
              onClick={() => onInterrupt(turn.turn_id)}
              data-testid="structured-agent-interrupt"
            >
              {stopping ? t("structured.interrupting") : t("structured.interrupt")}
              {!stopping && <EscHint />}
            </button>
          </div>
        ) : ahead ? (
          <p className={styles.ownNote} data-testid="structured-agent-ahead">
            {t("structured.agentTurn.ahead")}
          </p>
        ) : (
          <p className={styles.ownNote} data-testid="structured-agent-no-interrupt">
            {t("structured.agentTurn.noInterrupt")}
          </p>
        )
      )}
    </section>
  );
}

/** The operator's own disc (#1931): their uploaded image, else their initial on the accent. */
const OperatorAvatar = createContext<AvatarSpec>({ kind: "accent", initial: "Y" });

/** Who sent a user turn, as a disc: a visitor by name, unknown as `?`, else the operator. */
function turnAvatar(author: StructuredTurn["author"], operator: AvatarSpec): AvatarSpec {
  if (author?.via === "public_link") return { kind: "who", name: author.name };
  if (author?.via === "peer") return { kind: "peer" };
  if (author?.via === "unknown") return { kind: "unknown" };
  return operator;
}

/** Opens **Share this reply** (#1956) for a finished reply; null where sharing isn't offered. */
/** The instance a session's seed record came from, when this tab started it with Continue here
 *  (#2062); `null` otherwise. Only the label of the record's frame reads it. */
const RecordFrom = createContext<string | null>(null);

/** An operator turn's text: characters, always. A turn that carries a record from another
 *  instance (Continue here's seed, `handoff.REMOTE_OPEN` / `REMOTE_CLOSE`) shows that record as
 *  a delimited, labelled block, so it never reads as the operator's own words. The text itself
 *  is unchanged and is never markup. */
function OperatorText({ text, truncated }: { text: string; truncated: boolean }) {
  const t = useT();
  const from = useContext(RecordFrom);
  const parts = seedParts(text);
  if (parts.record === text)
    return (
      <div className={chat.txt}>
        {text}
        {truncated && "…"}
      </div>
    );
  return (
    <div className={chat.txt} data-testid="turn-record">
      {parts.before && <p className={together.seedLine}>{parts.before}</p>}
      <figure className={together.seedRecord}>
        <figcaption>{recordLabel(from ?? t("structured.record.anotherInstance"))}</figcaption>
        <pre>{parts.record}</pre>
      </figure>
      {parts.after && <p className={together.seedLine}>{parts.after}</p>}
      {truncated && "…"}
    </div>
  );
}

const ReplyShareCtx = createContext<((turnId: string, trigger: HTMLElement) => void) | null>(null);

/** When a message was sent, or a reply began. */
function MessageTime({ ts, kind }: { ts?: number | null; kind: "user" | "assistant" }) {
  const timestamp = messageTimestamp(ts, kind);
  return timestamp && (
    <time className={styles.messageTimestamp} dateTime={timestamp.iso}
      title={timestamp.label} aria-label={timestamp.label}>
      {timestamp.compact}
    </time>
  );
}

function MessageHeader({ speaker, title, kind, ts, author, shareTurn }: {
  speaker: React.ReactNode;
  title?: string;
  kind: "user" | "assistant";
  ts?: number | null;
  /** A user turn's author, for its disc (#1931); assistant headers always show the agent's. */
  author?: StructuredTurn["author"];
  /** A FINISHED reply's turn id: its header carries the share icon (#1956). */
  shareTurn?: string;
}) {
  const t = useT();
  const operator = useContext(OperatorAvatar);
  const openReplyShare = useContext(ReplyShareCtx);
  return (
    <div className={`${chat.who} ${styles.messageHeader}`}>
      <Avatar
        spec={kind === "assistant" ? { kind: "agent" } : turnAvatar(author, operator)}
        className={styles.messageAvatar}
      />
      <span title={title}>{speaker}</span>
      <MessageTime ts={ts} kind={kind} />
      {shareTurn && openReplyShare && (
        <button
          type="button"
          className={styles.replyShare}
          aria-label={t("structured.replyShare.aria")}
          title={t("structured.replyShare.title")}
          data-testid="reply-share-button"
          onClick={(e) => openReplyShare(shareTurn, e.currentTarget)}
        >
          <Link2 size={13} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

function TurnView({
  folder,
  turn,
  beforeReply,
  agent,
  requests,
  deciding,
  readOnly,
  approvalsDisabled,
  onDecide,
  answerMessages,
  answeredQuestions,
  onAnswerAsMessage,
  onInterrupt,
  interrupting,
  onSendNow,
  sendNowMode,
  sendingNow,
  sendNowDisabled,
  alwaysSendNow,
  onAlwaysSendNow,
  onRemove,
  removing,
  canRemove,
  queuePosition,
  cutOff,
  waiting,
  question,
  notSent,
  signinAgent,
  signinKey,
  hideOperator = false,
  readers,
  moreReaders = 0,
}: {
  /** Who else reads this session and how far (#2866), and how many more than are named. */
  readers?: readonly Reader[];
  moreReaders?: number;
  /** Leave out the operator's own message (the embedded one-turn view, `focusTurn`): its host
   *  shows that message itself. Everything the agent did for it stays. */
  hideOperator?: boolean;
  folder?: string;
  turn: StructuredTurn;
  /** Acknowledged additions to this turn, after its activity/approvals and before its reply. */
  beforeReply?: ReactNode;
  agent: string;
  requests: StructuredRequest[];
  deciding: Record<string, Deciding>;
  readOnly: boolean;
  approvalsDisabled: boolean;
  onDecide: OnDecide;
  answerMessages: Record<string, MessageAnswer>;
  /** Operator turns in the conversation by operation id (their text), to recognise a sent answer. */
  answeredQuestions: ReadonlyMap<string, string>;
  onAnswerAsMessage: OnAnswerAsMessage;
  onInterrupt: (turnId: string) => void;
  interrupting: boolean;
  onSendNow: (turnId: string) => void;
  sendNowMode?: "steer" | "interrupt";
  sendingNow: boolean;
  sendNowDisabled: boolean;
  alwaysSendNow: boolean;
  onAlwaysSendNow: (turnId: string) => void;
  onRemove: (turnId: string) => void;
  removing: boolean;
  canRemove: boolean;
  /** Its place in line when queued, 1 = next (#1442). Only the head offers Send now. */
  queuePosition?: number;
  /** It settled interrupted because Send now stopped it (#1442). */
  cutOff?: boolean;
  /** Sent, but the agent runs a turn of its own first (#1475): not running, not interruptible. */
  waiting?: boolean;
  /** The question block when this turn's question is still open (#1463). */
  question?: ReactNode;
  /** A queued message proven never sent (#1538): its reason and Send again, in place of the
   *  generic failure line. */
  notSent?: ReactNode;
  /** The agent a `signin` failure signs in to (the session's console agent), or null while the
   *  roster cannot say which. */
  signinAgent?: string | null;
  /** The session's logical key: which of `signinAgent`'s logins Sign in signs in (#2515). */
  signinKey?: string;
}) {
  const t = useT();
  const brand = useBrand();
  const active = turn.state === "running" || turn.state === "awaiting_approval";
  const failed = ["failed", "interrupted", "uncertain", "unavailable"].includes(turn.state);
  const arrive = useArriveClass();
  const primed = usePrimed();
  // Where the message stands while it has no answer yet: the receipt's words (#2866). The embedded
  // one-turn view draws no message, so there they stay a line of their own.
  const progress =
    turn.state === "queued"
      ? turn.delivery === "interrupting"
        ? t("structured.queued.interrupting")
        : turn.delivery === "steering"
          ? t("structured.queued.awaitingAck")
          : queuePosition === 1
            ? t("structured.queued.first")
            : t("structured.queued.later", { place: ordinal(queuePosition ?? 1) })
      : turn.state === "delivering"
        ? t("structured.queued.awaitingAck")
        : turn.state === "delivered"
          ? t("structured.queued.delivered")
          : active && waiting
            ? t("structured.turn.waitingOwnTurn", { agent })
            : null;
  const receipt = turnReceipt(turn, waiting);
  const receiptLabel =
    progress ??
    (receipt === "read"
      ? t("structured.receipt.read", { agent })
      : receipt === "failed"
        ? t("structured.receipt.failed")
        : receipt === "unknown"
          ? t("structured.receipt.unknown")
          : t("structured.receipt.sent"));
  const canSendNow =
    queuePosition === 1 && (!turn.delivery || turn.delivery === "interrupt_failed");
  // What can be done with a queued message, beside its symbol (#2866).
  const queueActions = !readOnly &&
    turn.state === "queued" &&
    ((sendNowMode && canSendNow) || (canRemove && turn.delivery !== "steering")) && (
      <span className={styles.queueActions}>
        {canRemove && turn.delivery !== "steering" && (
          <button type="button" className={styles.remove} disabled={removing || sendingNow}
            aria-label={t("structured.queued.removeAria")}
            title={removing ? t("structured.queued.removing") : t("structured.queued.remove")}
            onClick={() => onRemove(turn.turn_id)}>
            <X size={14} aria-hidden />
          </button>
        )}
        {/* Send now stays while Always send now is on: if an automatic attempt is
            refused and nothing changes, a click is still the way through. */}
        {sendNowMode && canSendNow && (
          <button type="button" className={styles.sendNow} disabled={sendNowDisabled}
            title={sendNowMode === "steer"
              ? t("structured.queued.sendNowTitleSteer")
              : t("structured.queued.sendNowTitleInterrupt", protect({ agent }))}
            onClick={() => onSendNow(turn.turn_id)}>
            {sendingNow ? t("structured.queued.sending") : t("structured.queued.sendNow")}
          </button>
        )}
        {sendNowMode && canSendNow && !alwaysSendNow && (
          <button type="button" className={styles.alwaysSendNow} disabled={sendNowDisabled}
            title={t("structured.queued.alwaysSendNowTitle")}
            onClick={() => onAlwaysSendNow(turn.turn_id)}>
            {t("structured.queued.alwaysSendNow")}
          </button>
        )}
      </span>
    );
  const interruptFailed = turn.state === "queued" && turn.delivery === "interrupt_failed" && (
    <p className={styles.activityFailed} role="alert">
      {t("structured.queued.interruptFailed", { reason: turn.delivery_reason ?? "" })}
    </p>
  );
  const { order, first, last } = activityGroups(turn.reply, turn.tools, turn.reply_breaks);
  const activity = (tools: StructuredTool[]) => tools.length > 0 && (
    <details className={styles.activity} data-testid="structured-activity">
      <summary>
        {toolCount(tools, turn.tools_truncated && tools === first)}
        {active && tools === last && ` · ${t("structured.activity.working")}`}
        {tools.some((tool) => /failed|error/i.test(tool.outcome)) && (
          <span className={styles.activityFailed}> · {t("structured.activity.failed")}</span>
        )}
        {tools.some((tool) => tool.risk?.level === "risky") && (
          <span className={styles.activityRisk}> · {t("structured.activity.risky")}</span>
        )}
      </summary>
      <ToolList tools={tools} label={t("structured.turn.toolsLabel")} turnId={turn.turn_id} />
    </details>
  );
  // A running reply shows each new word as it lands (#1727): faded in, the caret riding the end of
  // the newest message while the turn streams. Finished replies are plain Markdown.
  const replyText = (text: string, end: boolean) => (
    <div className={`${chat.txt} ${styles.replyText}`}>
      {turn.state === "running" ? (
        <LiveReply
          text={end && turn.reply_truncated ? `${text}…` : text}
          caret={end && !!turn.stream}
          appear={primed}
        />
      ) : (
        <Markdown text={end && turn.reply_truncated ? `${text}…` : text} />
      )}
    </div>
  );
  return (
    <div className={`${chat.exchange}${arrive(`turn:${turn.turn_id}`)}`} data-testid="structured-turn"
      data-state={turn.state} data-seq={hideOperator ? undefined : (turn.position ?? undefined)}>
      {!hideOperator && <div className={`${chat.turn} ${chat.user}`} data-message="">
        {/* A visitor's turn (#1404 P2) names them; the name is their own choice, not proof. When
            attribution can't be read, no turn claims to be the operator's. */}
        <MessageHeader
          speaker={
            turn.from_hq
              // HQ sent it (#2397): a drive send, or the first message of a session HQ started.
              ? <span data-testid="structured-from-hq">{t("structured.author.fromHq")}</span>
              : turn.author?.via === "peer"
              // A paired instance's turn (#2061): the SAME label the public viewer and the remote
              // pane draw (`share/Turns.tsx`), so it never passes for the operator's.
              ? <PeerAttribution author={{ name: turn.author.name ?? "", edited: turn.author.edited }} owner />
              : turn.author?.via === "public_link"
              ? t("structured.author.publicLink", { name: turn.author.name })
              : turn.author?.via === "unknown"
                ? t("structured.author.unknown")
                : t("structured.author.you")
          }
          title={
            turn.from_hq
              ? t("structured.author.fromHqTitle")
              : turn.author?.via === "peer"
              ? t("structured.author.peerTitle")
              : turn.author?.via === "public_link"
              ? t("structured.author.publicLinkTitle")
              : turn.author?.via === "unknown"
                ? t("structured.author.unknownTitle")
                : undefined
          }
          kind="user"
          author={turn.author}
        />
        {turn.guarded && (
          <span
            className={styles.guardedChip}
            data-testid="structured-guarded"
            title={t("structured.guarded.title")}
          >
            {t("structured.guarded.label")}
          </span>
        )}
        {!!turn.attachments?.length && (
          <div className={styles.turnImages}>
            {turn.attachments.map((a) => a.mime.startsWith("image/") ? (
              // UploadImage's slot fills its parent: this box bounds it to one thumbnail.
              <span key={a.stored} className={styles.turnImageBox}>
                <UploadImage
                  path={a.stored}
                  alt={t("structured.attachment.imageAlt")}
                  className={styles.turnImage}
                  fallback={<span className={styles.turnImageGone}>{t("structured.attachment.imageGone")}</span>}
                />
              </span>
            ) : (
              <span
                key={a.stored}
                className={`${compose.pill} ${styles.turnFile}`}
                title={a.name ?? attachmentName(a.stored)}
              >
                <Paperclip size={14} aria-hidden />
                <span className={compose.pn}>{a.name ?? attachmentName(a.stored)}</span>
              </span>
            ))}
          </div>
        )}
        {!!turn.text && <OperatorText text={turn.text} truncated={!!turn.text_truncated} />}
        <ReadBy
          testId={turn.state === "queued" ? "structured-queued" : undefined}
          time={<>{queueActions}<MessageTime ts={turn.ts} kind="user" /></>}
          state={receipt}
          label={receiptLabel}
          symbol={turn.state === "queued" && typeof turn.ts === "number" && turn.ts > 0 ? (
            <QueuedReceipt ts={turn.ts} label={receiptLabel} />
          ) : (
            <Receipt state={receipt} label={receiptLabel} live={active || !!progress}
              testId={active && waiting ? "structured-waiting-own-turn" : undefined} />
          )}
          rows={readers && turn.position
            ? readerRows(turn.position, otherReaders(readers, turn.author), [], (r) => r.name ?? "")
            : []}
          more={moreReaders}
          words={readerWords(t)}
        />
        {interruptFailed}
      </div>}
      {activity(order ? order.lead : turn.tools)}
      <RequestQueue requests={requests} label={queueLabel(requests, agent, brand.name)} dockKey={`turn:${turn.turn_id}`}
        render={(r) => requestQuestions(r) ? (
        <QuestionRequest
          key={requestKey(r)}
          req={r}
          questions={requestQuestions(r)!}
          agent={agent}
          deciding={deciding[requestKey(r)] ?? null}
          readOnly={readOnly || approvalsDisabled}
          interrupting={interrupting}
          onDecide={onDecide}
          sent={answerMessages[requestKey(r)] ?? null}
          answered={questionAnswerIds(r).map((id) => answeredQuestions.get(id)).find((text) => text !== undefined) ?? null}
          onAnswerAsMessage={onAnswerAsMessage}
        />
      ) : (
        <RequestCard
          key={requestKey(r)}
          req={r}
          folder={folder}
          agent={agent}
          deciding={deciding[requestKey(r)] ?? null}
          readOnly={readOnly || approvalsDisabled}
          onDecide={onDecide}
          onInterrupt={() => onInterrupt(turn.turn_id)}
          interrupting={interrupting}
        />
      )} />
      {beforeReply}
      {/* A reply the shared snapshot budget left no text for (#1643) still says it was not
          loaded, rather than reading as no reply at all (Hermes on #1651). */}
      {(turn.reply || hasOmission(turn.reply_omitted)) && (
        <div className={`${chat.turn} ${chat.asst} ${styles.reply}`} data-testid="structured-reply">
          <MessageHeader
            speaker={agent}
            kind="assistant"
            ts={turn.reply_ts}
            shareTurn={turn.state === "completed" && turn.reply ? turn.turn_id : undefined}
          />
          <NotLoaded omitted={turn.reply_omitted} />
          {order ? (
            <FoldedReply
              parts={order.parts}
              partialStart={!!turn.first_message_partial}
              renderPart={(part, end) => (
                <>
                  {replyText(part.text, end)}
                  {activity(part.tools)}
                </>
              )}
              signals={(groups) => (
                <>
                  {active && groups.includes(last) && <span> · {t("structured.activity.working")}</span>}
                  {groups.flat().some((tool) => /failed|error/i.test(tool.outcome)) && (
                    <span className={styles.activityFailed}> · {t("structured.activity.failed")}</span>
                  )}
                  {groups.flat().some((tool) => tool.risk?.level === "risky") && (
                    <span className={styles.activityRisk}> · {t("structured.activity.risky")}</span>
                  )}
                </>
              )}
            />
          ) : (
            turn.reply && replyText(turn.reply, true)
          )}
        </div>
      )}
      {question}
      {/* The embedded one-turn view draws no message for them to sit on. */}
      {hideOperator && turn.state === "queued" && (
        <div className={styles.queued} data-testid="structured-queued">
          <div className={styles.queueRow}>
            <span role="status">{progress}</span>
            {queueActions}
          </div>
          {interruptFailed}
        </div>
      )}
      {hideOperator && progress && (turn.state === "delivering" || turn.state === "delivered") && (
        <div className={chat.wait} role="status">{progress}</div>
      )}
      {!!turn.oom_kills && <OomNotice count={turn.oom_kills} />}
      {active && waiting && hideOperator && (
        <div className={chat.wait} role="status" data-testid="structured-waiting-own-turn">
          {t("structured.turn.waitingOwnTurn", { agent })}
        </div>
      )}
      {active && !waiting && (
        <div className={chat.wait} data-testid="structured-working">
          <span className={chat.bars} aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
          {turnStateLabel(turn.state)}
          {!readOnly && (
            <button
              type="button"
              className={`${chat.ghost} ${styles.inline} ${styles.interrupt}`}
              disabled={interrupting}
              onClick={() => onInterrupt(turn.turn_id)}
            >
              {interrupting ? t("structured.interrupting") : t("structured.interrupt")}
              {!interrupting && <EscHint />}
            </button>
          )}
        </div>
      )}
      {cutOff ? (
        <p className={styles.cutNote} role="status" data-testid="structured-sendnow-cut">
          {t("structured.turn.cutBySendNow")}
        </p>
      ) : notSent ? (
        notSent
      ) : failed && (
        <div className={chat.failed}>
          <div className={chat.err} role="alert" data-testid="structured-failed">
            {turnStateLabel(turn.state)}
            {turn.reason ? ` — ${turn.reason}` : ""}
            {turn.state === "uncertain" &&
              ` ${t("structured.turn.uncertainNote", { product: brand.name })}`}
          </div>
          {turn.state === "failed" && turn.remedy === "signin" && !readOnly && signinAgent && (
            <SigninLink agent={signinAgent} label={agent} sessionKey={signinKey ?? ""} />
          )}
        </div>
      )}
    </div>
  );
}

/** The kernel OOM-killed processes in this session (#1732): #1651's memory banner treatment, a
 *  count and never a name. In a turn (`oom_kills`, killed while it ran) or between turns
 *  (`between`: a session-level notice that belongs to no turn). */
function OomNotice({ count, between = false }: { count: number; between?: boolean }) {
  const t = useT();
  return (
    <div
      className={`${styles.banner} ${styles.memBanner} ${styles.memCritical}`}
      role="status"
      data-testid={between ? "structured-oom-between" : "structured-oom"}
      data-count={count}
    >
      <p>
        <b>{t("structured.oom.title")}</b> {oomKillSentence(count)}
      </p>
    </div>
  );
}

const NO_HOST: PaneHost = {};

/** A native API client's session (#1311): BattleLab drives the installed CLI through its
 *  structured protocol and keeps a journal; this view only READS it and sends operator input.
 *  Reconnects resume from the event cursor — a closed tab never cancels a turn — and every send
 *  and decision carries an id that makes a retry a no-op on the server. */
/** The SERVER-side order of one launch (#1505), for responses the client sequence fence cannot
 *  order (both sent after the last action): within a generation a launch only moves forward
 *  (starting → ready | failed), and a later generation is never replaced by an earlier one.
 *  Response ORDER on this client is the sequence fence's job (`apply`), not this one's. */
const LAUNCH_ORDER = { starting: 1, ready: 2, failed: 2 } as const;
function staleLaunch(previous: StructuredSnapshot, incoming: StructuredSnapshot): boolean {
  const before = previous.launch;
  const after = incoming.launch;
  if (!before || !after) return false;
  if (before.gen !== after.gen) {
    // Another generation (#1518): a Start again's launch replaces the one before it, and a late
    // read of the earlier one must not replace it back. Each view is stamped when it is written,
    // and only ever by its own generation, so an earlier stamp is an earlier generation.
    return before.since != null && after.since != null && after.since < before.since;
  }
  return LAUNCH_ORDER[after.state] < LAUNCH_ORDER[before.state];
}

export function StructuredPane({
  engine,
  id,
  host = NO_HOST,
  runtimeConfirmed = true,
  focusTurn,
}: {
  engine: string;
  id: string;
  /** Show ONE turn of this session and nothing else of the pane (#2547): what the agent is
   *  doing for it (commands and tools, the working line, the streamed reply), its pending
   *  requests with their answers, Stop and Send now, and the session's background work. No
   *  head, no log, no message box. A room shows a bot's turn this way, so the turn looks and
   *  behaves as it does in the bot's own session, from the same code. */
  focusTurn?: string;
  /** What the session's host hands a pane: Files, To map, a window's chrome slot (#1332). */
  host?: PaneHost;
  /** False while this pane was chosen from a CACHED runtime hint the roster has not confirmed
   *  yet (#1502). The hint can be stale (the engine is a terminal engine now), so until the roster
   *  answers, a failed first read — "This conversation does not exist" above all — is provisional:
   *  it renders as "Opening…" (bounded by Retry), never as a verdict. */
  runtimeConfirmed?: boolean;
}) {
  const t = useT();
  const brand = useBrand();
  // The API-session look (#1494 P3), on the conversation log only: `{}` for the default look.
  const logLook = useApiLogProps();
  useEngineRoster();
  const key = `${engine}:${id}`;
  // Actions act on the id the URL settled on (#867), the same split the terminal keeps.
  const actionKey = host.rowKey || key;
  // #1726: the rail's open state, its tab, and the pane's measured box (the dock/sheet rule).
  const [rail, setRail] = useState<{ open: boolean; trigger: HTMLElement | null }>({
    open: false,
    trigger: null,
  });
  const [railTab, setRailTab] = useState<RailTab>("session");
  const paneRef = useRef<HTMLDivElement>(null);
  const [paneBox, setPaneBox] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = paneRef.current;
    if (!el) return;
    const measure = () =>
      setPaneBox((b) =>
        b.w === el.clientWidth && b.h === el.clientHeight
          ? b
          : { w: el.clientWidth, h: el.clientHeight },
      );
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Files opening takes the shared dock slot: the rail gives way.
  const filesNowOpen = !!host.filesOpen;
  const [filesSeen, setFilesSeen] = useState(filesNowOpen);
  if (filesSeen !== filesNowOpen) {
    setFilesSeen(filesNowOpen);
    if (filesNowOpen && rail.open) setRail({ open: false, trigger: null });
  }
  const { row, phase: rowPhase } = useSessionLookup(key, host.rowKey);
  // #2064: an archived session is frozen — history stays readable, nothing can be sent or decided,
  // and the composer is the ARCHIVED strip with Unarchive. A request the server refuses as
  // archived (another device archived it) freezes the pane the same way (`act` below).
  const arch = useArchivedSession(actionKey, row);
  const archived = arch.archived;
  const { markArchived } = arch;
  const isMobile = useIsMobile();
  // The in-pane head folds on touch tablets too (#1589); the window chrome keeps `isMobile`.
  const compactHead = useCompactHead();
  // The agent is the console agent this client drives (`api.source`), named by its own label.
  const source = engineInfo(engine)?.api?.source;
  const agent = source ? engineLabel(source) : engineLabel(engine);
  // Whose login a `signin` failure needs (that same console agent), once the roster can say.
  const signinAgent = engineInfo(engine) ? (source ?? engine) : null;
  const [snap, setSnap] = useState<StructuredSnapshot | null>(null);
  const config = useConfig();
  const avatarVersion = config?.avatar;
  // The initial comes from the display name the operator chose (#1942), else the login name.
  const operatorName = config?.operator_name || config?.username;
  const avatarSrc = useOperatorAvatarSrc(avatarVersion);
  const operatorAvatar = useMemo(
    () => operatorAvatarSpec(avatarSrc, operatorName),
    [avatarSrc, operatorName],
  );
  // A skip start's own outcome (#1505): handed over by New session, or this pane's Start. A
  // refusal shows its reason; a lost answer says the start may not have reached BattleLab.
  // Keyed, so an outcome never shows on another session's pane.
  const [attempt, setStartOutcome] = useState<
    | null
    | { key: string; phase: "sending" }
    | { key: string; phase: "refused"; reason: Said }
    | { key: string; phase: "unknown" }
  >(() => (peekStart(key) ? { key, phase: "sending" } : null));
  // The latest rendered snapshot, for a POST started from an effect or a click.
  const snapRef = useRef<StructuredSnapshot | null>(null);
  snapRef.current = snap;
  const [loadError, setLoadError] = useState<Said | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  // Consecutive failed reads: the uplink veil's try count, as the socket's backoff counter is the
  // terminal's (#1570 follow-up — one veil, every session).
  const [failures, setFailures] = useState(0);
  // A read failed since the last APPLIED snapshot (#1591, Hermes on #1592). Only a fresh snapshot
  // clears it — a healthy `/events` cursor alone does not — so the outbox never posts against a
  // conversation it has not re-read since the outage.
  const [needFresh, setNeedFresh] = useState(false);
  // The poll loop's view of it: after an outage the next good cursor read re-reads the snapshot.
  const needFreshRef = useRef(false);
  useEffect(() => {
    needFreshRef.current = needFresh;
  }, [needFresh]);
  const [draft, setDraft] = useState("");
  // Files and pictures this send carries, by their server-owned upload identities.
  const [attachments, setAttachments] = useState<{ name: string; stored: string }[]>([]);
  // Uploads in flight, counted (Hermes on #1345): overlapping pastes each hold a slot, a send
  // waits for ALL of them, and the cap counts reserved slots — never a stale render's length.
  const [inFlight, setInFlight] = useState(0);
  const uploading = inFlight > 0;
  const slots = useRef({ held: 0, inFlight: 0 }); // synchronous truth; state only renders it
  // A send in flight admits no new picture, and every draft clear starts a new generation: an
  // upload or clipboard read that settles into an older generation is dropped, never carried
  // onto the next message (Hermes on #1345, round 2).
  const sending = useRef(false);
  const generation = useRef(0);
  // Sent history and templates (#1332 Phase 3b): the terminal composer's ring and picker.
  const [history, setHistory] = useState<SentMessage[]>(() => readSent());
  // Open = the trigger focus returns to on close; null = closed.
  const [historyOpen, setHistoryOpen] = useState<HTMLElement | null>(null);
  const [templatesOpen, setTemplatesOpen] = useState<HTMLElement | null>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  // The terminal composer's auto-grow: the box follows its text up to 28% of the viewport.
  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, Math.round(window.innerHeight * 0.28))}px`;
  }, [draft]);
  /** The history entry of a restored unconfirmed message (with `op`), so its re-send keeps ONE entry. */
  const historyFor = useRef<{ op: string; id: string | null } | null>(null);
  // An "outcome unknown" entry of THIS session is settled by the conversation itself: once its
  // operation shows up as a turn, the server had it (Hermes on #1346).
  useEffect(() => {
    if (!snap) return;
    const turns = new Set(operatorTurns(snap).map((t) => t.turn_id));
    const settled = readSent().filter(
      (e) => !e.confirmed && e.session === key && e.operation && turns.has(e.operation),
    );
    for (const e of settled) confirmOperation(e.operation!);
  }, [snap, key]);
  // The ring is shared: another tab (`storage`) or another composer in this tab can write the
  // first entry after this pane mounted, and Sent must appear then (Hermes on #1346).
  useEffect(() => {
    const refresh = () => setHistory(readSent());
    const onStorage = (e: StorageEvent) => {
      if (e.key === null || e.key === SENT_HISTORY_KEY) refresh();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(SENT_HISTORY_EVENT, refresh);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SENT_HISTORY_EVENT, refresh);
    };
  }, []);
  const fileRef = useRef<HTMLInputElement>(null);
  const [sendError, setSendError] = useState<Said | null>(null);
  const [busy, setBusy] = useState(false);
  const [deciding, setDeciding] = useState<Record<string, Deciding>>({});
  const [answerMessages, setAnswerMessages] = useState<Record<string, MessageAnswer>>({});
  // A question's message answer is ONE operation, under the first of its deterministic ids the
  // server hasn't proven dead (refused and never in the conversation, e.g. the queued answer was
  // removed). Every check (answered, Remove, sending) knows all of them, so a reload or another
  // tab still recognises an answer sent under a fallback id (independent review of #1490).
  const [answerAttempts, setAnswerAttempts] = useState<Record<string, number>>({});
  const answerIdFor = (req: StructuredRequest) =>
    questionAnswerIds(req)[Math.min(answerAttempts[requestKey(req)] ?? 0, questionAnswerIds(req).length - 1)];
  const [actionError, setActionError] = useState<Said | null>(null);
  const [interrupting, setInterrupting] = useState(false);
  // The turn an acknowledged Interrupt is waiting on (#1438): "Interrupting…" until it ends, with
  // a retry after STOPPING_RETRY_MS in case the agent never acts on it.
  const [stoppingTurn, setStoppingTurn] = useState<string | null>(null);
  const [sendingNow, setSendingNow] = useState<string | null>(null);
  const [sendNowUnknown, setSendNowUnknown] = useState<{ key: string; queuedTurnId: string } | null>(null);
  const recoveringSendNow = sendNowUnknown?.key === key ? sendNowUnknown : null;
  const sendNowIds = useRef(new Map<string, { id: string; turnId: string }>());
  const sendNowBusy = useRef(false);
  // Send now refused because only a Stop could cut the turn (#1644): the operator chooses Wait or
  // Stop all and send. `previous`: the tasks a confirmation named that no longer match.
  const [stopChoice, setStopChoice] = useState<{
    key: string;
    queuedTurnId: string;
    previous: StructuredBackgroundTask[] | null;
  } | null>(null);
  const [stoppingAll, setStoppingAll] = useState(false);
  const [alwaysSendNow, setAlwaysSendNow] = useAlwaysSendNow();
  // Always send now (#1447) presses Send now once per queued head; a refusal the agent may
  // outgrow (its turn not acknowledged yet) is retried when the journal moves, a few times.
  const autoTries = useRef(new Map<string, { revision: number; tries: number }>());
  const [removing, setRemoving] = useState<string | null>(null);
  // A lost Remove response keeps its operation id, so pressing Remove again replays it.
  const removeIds = useRef(new Map<string, string>());
  const [stopping, setStopping] = useState(false);
  const [containment, setContainment] = useState<Containment | null>(null);
  // Stop while background work runs (#1724): what the operator is asked to confirm, and the
  // list it replaced when the server answered that the work changed (409).
  const [stopConfirm, setStopConfirm] = useState<{
    key: string;
    inventory: StructuredStopInventory;
    previous: StructuredStopInventory | null;
  } | null>(null);
  // Share publicly… (#1404 P4): a link anyone can open, made and revoked in its own dialog.
  // Share this reply (#1956): which finished reply's dialog is open, and what to refocus after.
  const [replyShare, setReplyShare] = useState<{ turnId: string; trigger: HTMLElement } | null>(
    null,
  );
  const openReplyShare = useCallback(
    (turnId: string, trigger: HTMLElement) => setReplyShare({ turnId, trigger }),
    [],
  );
  const [sharePublic, setSharePublic] = useState<{ open: boolean; trigger: HTMLElement | null }>({
    open: false,
    trigger: null,
  });
  const [sharePeer, setSharePeer] = useState<{ open: boolean; trigger: HTMLElement | null }>({
    open: false,
    trigger: null,
  });
  // Working together (#2062): the live grants of this session, read by the share strip.
  // Only the names of the peers that can send: a poll that changes nothing re-renders nothing.
  const [sendNames, setSendNames] = useState<{ key: string; names: string[] }>({ key: "", names: [] });
  const [paneNode, setPaneNode] = useState<HTMLDivElement | null>(null);
  const bindPane = useCallback((el: HTMLDivElement | null) => {
    paneRef.current = el;
    setPaneNode(el);
  }, []);
  const onPeerGrants = useCallback(
    (grants: FederationGrant[]) => {
      const names = sendPeers(grants, Date.now() / 1000);
      setSendNames((held) =>
        held.key === actionKey && held.names.join("\u0000") === names.join("\u0000")
          ? held
          : { key: actionKey, names },
      );
    },
    [actionKey],
  );
  // The requests this pane saw pending, and the ones the operator answered here: what a settled
  // card says was asked, and whether this side's own answer came second. Memory only.
  const seenRequests = useRef<{ key: string; map: Map<string, SeenRequest>; tried: Set<string> }>({
    key: "",
    map: new Map(),
    tried: new Set(),
  });
  // "Adopt to mission" / "Open mission" (#948 P5, here since #2173): the header half of
  // session-side adoption. An API session is the only kind the server admits (#1902).
  const [adoptOpen, setAdoptOpen] = useState(false);
  const [adoptTrigger, setAdoptTrigger] = useState<HTMLElement | null>(null);
  // The header the dialog was opened from. Adoption replaces the Adopt chip with Open mission, and
  // a longer label can fold it into "…", so focus is resolved against the header, not one node.
  const adoptHeadRef = useRef<HTMLElement | null>(null);
  const resolveAdoptReturn = useCallback(() => {
    const head = adoptHeadRef.current;
    return (
      head?.querySelector<HTMLElement>('[data-head-action="mission"]') ??
      head?.querySelector<HTMLElement>("button[data-head-more]") ??
      null
    );
  }, []);
  const { remember } = useSessionsStore();
  const [permissionsOpen, setPermissionsOpen] = useState<{
    trigger: HTMLElement | null;
  } | null>(null);
  const [enablingPermissions, setEnablingPermissions] = useState(false);
  const [permissionError, setPermissionError] = useState<Said | null>(null);
  const permissionOperation = useRef<string | null>(null);
  const permissionSending = useRef(false);
  const [handoff, setHandoff] = useState<{
    open: boolean;
    trigger: HTMLElement | null;
  }>({
    open: false,
    trigger: null,
  });
  /** The composer's next request identity: set only by Restore of this session's unconfirmed
   *  entry (#1346), so an unchanged re-send replays it. Consumed at Send; never the identity of a
   *  queued message — each outbox entry carries its own (#1465). */
  const op = useRef<{ id: string; text: string } | null>(null);
  const cursor = useRef(0);
  const logRef = useRef<HTMLDivElement>(null);
  // The pinned question dock (#2234): questions portal into it from their turns.
  const [questionDock, setQuestionDock] = useState<HTMLDivElement | null>(null);
  // What is docked there, which item shows, and minimise (#2668).
  const ownDock = useDecisionDock();
  // A host that owns a dock (a room, #2668 P2) gets this one-turn pane's decisions in ITS dock:
  // the embedded pane then mounts none of its own.
  const hostDock = useContext(DecisionDock);
  const hostDockTarget = useContext(QuestionDockTarget);
  // The outbox (#1465): sent messages the conversation does not show yet, FIFO, only the head in
  // flight. A late POST result for an unmounted pane (a session switch) touches nothing.
  const { outbox, outboxRef, setOutbox } = useOutbox();
  const alive = useAlive();

  // ONE ordering fence for everything this pane shows (#1505, Hermes on #1518). Every snapshot
  // read and every state-changing request takes a sequence number WHEN IT IS SENT. A response is
  // applied only if it was sent after the last one applied, and a completed action raises the
  // floor past everything sent before it finished — so no read sent before an action (or while
  // it ran) can overwrite that action's result; the read that follows the action shows it. The
  // journal revision and `staleLaunch` stay as secondary guards for the server's own order.
  const sentSeq = useRef(0);
  const floorSeq = useRef(-1);
  // The snapshot this pane holds, decided synchronously (React state lags a render): a streamed
  // text page (#1727) is applied only to exactly the snapshot it was read after.
  const held = useRef<StructuredSnapshot | null>(null);
  const apply = useCallback((s: StructuredSnapshot, sent: number): boolean => {
    if (sent <= floorSeq.current) return false;
    // Reads race (the poll, and a re-read after every action): an older answer arriving last
    // must never roll the view back. The journal revision only grows.
    if (s.revision < cursor.current) return false;
    // Only the snapshot READ carries presence (#1931): an action's own snapshot keeps the last.
    if (s.presence === undefined && held.current?.presence)
      s = { ...s, presence: held.current.presence };
    // …and so does who drives it (#2397).
    if (s.driver === undefined && held.current?.driver)
      s = { ...s, driver: held.current.driver };
    if (s.reads === undefined && s.presence === held.current?.presence && held.current?.reads)
      s = { ...s, reads: held.current.reads }; // an action's own snapshot carries neither
    floorSeq.current = sent;
    cursor.current = s.event_cursor;
    // A recorded turn replaces its pending entry, whatever that entry's POST says or will say.
    setOutbox((list) => reconcile(list, operatorTurns(s).map((t) => t.turn_id), s.revision));
    if (s.bypass) setPermissionsOpen(null);
    {
      // Lifecycle changes need not advance the journal. Reject the entire older snapshot:
      // preserving just its mode would still resurrect closed approvals and the old worker.
      const previous = held.current;
      const prior = previous?.permission_change?.state;
      const incoming = s.permission_change?.state;
      held.current = previous && ((prior === "enabled" && incoming !== "enabled") ||
        (prior === "stopping" && !incoming) ||
        staleLaunch(previous, s))
        ? previous
        : s;
      setSnap(held.current);
    }
    // A decision is over once its exact request is no longer pending — forget it, so a later
    // request that reuses the native id never inherits it.
    setDeciding((all) => Object.fromEntries(Object.entries(all).filter(([, d]) =>
      d.phase === "sending" || s.pending_requests.some((r) => requestKey(r) === d.key),
    )));
    setLoadError(null);
    setReconnecting(false);
    setFailures(0);
    setNeedFresh(false);
    return true;
  }, [setOutbox]);
  /** A state-changing request: sequenced when sent; when it settles (either way) nothing sent
   *  before that moment may be applied. Its own snapshot, if it answers with one, is applied at
   *  its send sequence — so a newer read already shown is never replaced by it. */
  const act = useCallback(
    async <T,>(request: Promise<T>, own?: (value: T) => StructuredSnapshot): Promise<T> => {
      const sent = ++sentSeq.current;
      try {
        const value = await request;
        if (own) apply(own(value), sent);
        return value;
      } catch (e) {
        // Refused as archived (#2064): every caller keeps its own handling (an outbox entry stays
        // in the outbox, refused, with its words), and the pane freezes.
        if (isArchivedRefusal(e)) markArchived();
        throw e;
      } finally {
        floorSeq.current = Math.max(floorSeq.current, sentSeq.current);
      }
    },
    [apply, markArchived],
  );
  const failed = useCallback((e: unknown) => {
    if (e instanceof ApiError && e.status === 404)
      setLoadError(NOT_FOUND);
    else {
      setReconnecting(true);
      setFailures((n) => n + 1);
      setNeedFresh(true);
    }
  }, []);
  const load = useCallback(async (signal?: AbortSignal): Promise<StructuredSnapshot | null> => {
    const sent = ++sentSeq.current;
    try {
      const s = await api.structuredSnapshot(key, signal);
      if (signal?.aborted) return null;
      apply(s, sent);
      return s;
    } catch (e) {
      // A cancelled or superseded poll cannot disconnect a newer view.
      if (!signal || (!signal.aborted && sent > floorSeq.current)) failed(e);
      return null;
    }
  }, [key, apply, failed]);
  // Older turns, loaded as the operator scrolls up past the snapshot's window (#1504).
  const earlier = useApiHistory(key, snap, logRef, load);

  useEffect(() => {
    let alive = true;
    const sent = ++sentSeq.current;
    api
      .structuredSnapshot(key)
      .then((s) => alive && apply(s, sent))
      .catch((e: unknown) => alive && failed(e));
    return () => {
      alive = false;
    };
  }, [key, apply, failed]);

  // The skip start New session fired without waiting (#1505): its outcome, read once.
  useEffect(() => {
    const handed = peekStart(key);
    if (!handed) return;
    let alive = true;
    // Sent before this pane's first read: the oldest request here. Its answer applies only if
    // nothing has been shown since, and its completion — like any action's — retires every read
    // sent before it settled.
    void handed.then((outcome: StartOutcome) => {
      if (!alive) return;
      consumeStart(key, handed);
      const shown = outcome.kind === "ok" && apply(outcome.snap, 0);
      floorSeq.current = Math.max(floorSeq.current, sentSeq.current);
      if (outcome.kind === "ok") {
        setStartOutcome(null);
        if (!shown) void load(); // a newer read was shown first: read again, after the start
      } else if (outcome.kind === "refused") {
        setStartOutcome({ key, phase: "refused", reason: outcome.reason });
      } else {
        setStartOutcome({ key, phase: "unknown" });
      }
    });
    return () => {
      alive = false;
    };
  }, [key, apply, load]);

  // The launch view (#1505): the page opens on launch, and the snapshot says when it is ready.
  const launch = snap?.launch;
  const launchStarting = launch?.state === "starting" || !!snap?.start_in_flight;
  // Once the snapshot shows a launch, its truth wins over a refused or lost start answer.
  const startAttempt =
    attempt?.key !== key ||
    (attempt.phase !== "sending" && (launchStarting || launch?.state === "ready"))
      ? null
      : attempt;
  // A guarded create whose worker never became ready: its own stop closed it, and `/start` does
  // not relaunch a guarded creation, so it offers New session — never Start again.
  const createFailed =
    launch?.state === "failed" && !snap?.pending_start && !snap?.start_expired;
  const startFailure =
    startAttempt?.phase === "refused"
      ? said(t, startAttempt.reason)
      : launch?.state === "failed"
        ? (launch.reason ?? t("structured.start.notReady"))
        : snap?.start_failed
          ? (snap.start_failed_reason ?? t("structured.start.notReady"))
          : null;
  // The cursor loop: cheap reads of the journal's revision; a change re-reads the snapshot.
  const active = isActive(snap);
  // Task progress reads live without changing the turn-active predicate used by Send (#1461).
  // Starting polls too (#1505): ready or failed repaints within one tick. A message on its way
  // (or of unknown outcome) is settled by the conversation: read it promptly too (#1465).
  const startSending = startAttempt?.phase === "sending";
  const pollingActive = active || backgroundWorking(snap) || launchStarting || startSending ||
    outbox.some((e) => e.phase === "sending" || e.phase === "unknown");
  // Starting, or a start request still in flight: the snapshot itself is read every tick.
  const readSnapshotEachTick = launchStarting || startSending;
  // #1647: a start on a loaded host can take tens of seconds, and its Starting state is already
  // the loading state. A read gap inside it reaches the veil only after START_VEIL_HOLD_MS plus
  // the veil's own LOST_GRACE_MS (15 s together), so a short gap never flashes LINK LOST and then
  // RESTORED over a session that is simply starting. A longer one still shows: delayed, never
  // hidden. Only this pane's status is held; the veil's rules and the terminals' are unchanged.
  const [startVeilDue, setStartVeilDue] = useState(false);
  const startGap = readSnapshotEachTick && (reconnecting || needFresh);
  useEffect(() => {
    setStartVeilDue(false);
    if (!startGap) return;
    const timer = setTimeout(() => setStartVeilDue(true), START_VEIL_HOLD_MS);
    return () => clearTimeout(timer);
  }, [startGap]);
  const startQuiet = readSnapshotEachTick && !!snap && !startVeilDue;
  useEffect(() => {
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    let backoff = 0;
    let lastFull = performance.now();
    // A held read still open when the pane goes (a session switch) is cancelled, freeing its
    // connection and the server's waiter slot at once.
    const abort = new AbortController();
    const tick = async () => {
      let delay = pollingActive ? STRUCTURED_ACTIVE_POLL_MS : STRUCTURED_IDLE_POLL_MS;
      try {
        if (readSnapshotEachTick) {
          // Starting (#1505): readiness changes the lifecycle, not the journal, so the cursor
          // need not move — the snapshot itself is read every tick until the launch settles. So
          // is the pending → starting handoff while a start request is in flight.
          await load();
          if (!alive) return;
        } else if (!pollingActive && held.current && !needFreshRef.current) {
          // A quiet tick always needs lifecycle facts, even if the cursor stayed put.
          // Read them directly. A gap takes the ordinary cursor + snapshot recovery path.
          const fresh = await load(abort.signal);
          if (!alive) return;
          backoff = fresh ? 0 : Math.min(MAX_BACKOFF_MS, (backoff || 1_000) * 2);
        } else {
          const after = cursor.current;
          // Held only while a turn runs and the view is current: after an outage the snapshot
          // is re-read first (needFresh), never waited for.
          const wait = pollingActive && !needFreshRef.current ? STRUCTURED_EVENTS_WAIT_S : 0;
          const asked = performance.now();
          const page = await api.structuredEvents(key, after, 100, wait, abort.signal);
          if (!alive) return;
          const now = performance.now();
          backoff = 0;
          setReconnecting(false);
          setFailures(0);
          const moved = page.next_cursor !== after || page.events.length > 0;
          // Lifecycle facts that write no journal record — a worker's idle exit, the client
          // turning read only — are picked up by a full re-read every idle tick and every few
          // seconds while active (Hermes on #1315).
          const due = !pollingActive || needFreshRef.current || now - lastFull >= FULL_READ_MS;
          // A streaming turn's text (#1727): applied to exactly the snapshot it follows, with the
          // projection's own rules. Anything else on the page is the snapshot's to show.
          const streamed = moved && !due && cursor.current === after && held.current
            ? applyTextDeltas(held.current, page)
            : null;
          if (streamed) {
            held.current = streamed;
            cursor.current = streamed.event_cursor;
            setSnap(streamed);
            delay = 0; // the next read waits on the server for the next flush
          } else if (moved || due) {
            await load();
            if (!alive) return;
            lastFull = performance.now();
            // The snapshot rebased onto a turn that streams (a new message just opened, #1727):
            // hold the next read at once so its words keep the flush cadence. Only when the
            // snapshot moved the cursor on, so a refused or stale one never loops reads.
            if (wait && cursor.current > after && held.current && streaming(held.current)) delay = 0;
          } else if (wait && now - asked >= HELD_MS) {
            delay = 0; // a quiet held read: hold the next one at once
          }
        }
      } catch (e) {
        if (!alive) return;
        if (e instanceof ApiError && e.status === 409) await load();
        else {
          setReconnecting(true);
          setFailures((n) => n + 1);
          setNeedFresh(true);
          backoff = Math.min(MAX_BACKOFF_MS, (backoff || 1_000) * 2);
        }
      }
      if (alive) timer = setTimeout(tick, backoff || delay);
    };
    timer = setTimeout(tick, pollingActive ? STRUCTURED_ACTIVE_POLL_MS : STRUCTURED_IDLE_POLL_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
      abort.abort();
    };
  }, [key, pollingActive, readSnapshotEachTick, load]);

  // Follow-scroll (#1379), eased in Full, with Jump to latest while reading above (#1727).
  const follow = useFollow(logRef, key, loadError, !!snap);
  // How far the operator has read (#2866): told only while the session is shared with someone, and
  // from the start again when a link or share is added. The embedded one-turn view tells nothing.
  const audience = focusTurn ? undefined : snap?.reads?.audience;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- a new audience is a new report
  const reportSeen = useCallback((seq: number) => api.structuredSeen(key, seq), [key, audience]);
  useSeen(logRef, snap?.turns.length ?? 0, audience ? reportSeen : null, "", SESSION_ROWS);
  // Rows that arrived since the first paint (#1727): they enter with the arrival motion, and while
  // the reader is away they are what Jump to latest counts. Text growth is never a row.
  const arrived = useArrivals(snap, requestKey, outbox.map((e) => e.request.id));
  const { noteRows } = follow;
  const { at: arrivedAt, added: arrivedRows } = arrived;
  useEffect(() => {
    if (arrivedRows) noteRows(arrivedRows);
  }, [arrivedAt, arrivedRows, noteRows]);
  // Set after the first snapshot has rendered: a live reply mounting from then on is new text.
  const painted = useRef(false);
  useEffect(() => {
    if (snap) painted.current = true;
  }, [snap]);
  const jumpRef = useRef<HTMLButtonElement>(null);
  const jumpToLatest = () => {
    // The plate goes once following resumes: a keyboard press hands focus to the composer, never
    // to the page body.
    const hadFocus = document.activeElement === jumpRef.current;
    follow.jump();
    if (hadFocus) taRef.current?.focus({ preventScroll: true });
  };

  // The client's own read-only state (the snapshot says why), and the pane's: an archived session
  // (#2064) is read-only too, so every send, decision and composer tool below is off with it.
  const clientReadOnly = !!snap?.read_only;
  const readOnly = clientReadOnly || archived;
  // An unstarted (or expired) skip creation takes no message: nothing runs until Start (#1339).
  // Nor does a discarded one (#1647): the server refuses every send to it, so the box is off.
  const notStarted = !!snap?.pending_start || !!snap?.start_expired || !!snap?.start_discarded;
  const permissionPending = enablingPermissions || snap?.permission_change?.state === "stopping";

  // Push-to-talk (#1332 Phase 3c): the terminal composer's own recognizer lifecycle, writing into
  // this draft. No global Space hotkey — the terminal composer on the same page keeps that.
  const [dictNote, setDictNote] = useState<Said>("");
  const dict = useDictation(
    {
      readDraft: () => draft,
      writeDraft: setDraft,
      note: (message) => {
        // Dictation's notices are kept messages (#2614), shown in the language active then.
        setDictNote(message);
        window.setTimeout(() => setDictNote(""), 4000);
      },
      globalSpace: false,
    },
    !readOnly && !!snap && !focusTurn,
  );
  const {
    listening: dictListening,
    finalizing: dictFinalizing,
    supported: dictSupported,
    micBtnRef,
    micHandlers,
  } = dict;
  /** Dictation still owes the draft words: a held mic (set at the press, before the mic grant)
   *  or a finalizing tail. Handlers re-check `dict.settled()` for the exact state. */
  const dictating = dictListening || dictFinalizing;
  // A send pressed while dictation still owes the draft words is HELD and re-issued once the
  // draft has settled, as the terminal composer does (Hermes on #908) — never a half sentence.
  const sendAfterDictation = useRef(false);

  // An async question's answer (#1463) is an ordinary message with its own operation id, so it
  // never takes the composer's draft or pictures with it. It names the question it answers
  // (`reply_to`), and the server admits it only while that question is still open, inside the
  // journal claim. A Retry therefore resends the identical operation: it replays the original,
  // or it is refused once the question closed. It can never answer a newer question or answer
  // twice, so nothing here fences the composer or survives a reload.
  // It is shown only on its own question while that question is open, so once its message is
  // in the conversation, or a newer question or another message closed it, it simply goes away.
  const [answer, setAnswer] = useState<HeldAnswer | null>(null);

  /** Send (#1465): the composer's message becomes ONE outbox entry, frozen with its own operation
   *  id, and the composer is free at once. The pump below posts it when it is the head. */
  const send = async () => {
    if (!dict.settled()) {
      sendAfterDictation.current = true;
      if (!dict.finalizingNow()) dict.release(); // end capture; the tail still lands
      if (!dict.settled()) return;
      sendAfterDictation.current = false;
    }
    const text = draft.trim();
    const names = attachments.map((a) => a.stored);
    if ((!text && !names.length) || busy || readOnly || permissionPending || notStarted || !snap) return;
    // Starting (#1505): Send waits for ready; the draft stays in the box, nothing is queued.
    if (launchStarting || createFailed) return;
    if (slots.current.inFlight > 0) return; // a picture is still on its way
    const attempt = operationFor(op.current, sendIdentity(text, names), uuid);
    if (outboxRef.current.some((e) => e.request.id === attempt.id)) {
      // A restored unconfirmed message that is already on its way: one operation, sent once.
      setSendError(keep("structured.send.alreadyOnItsWay"));
      return;
    }
    // Recorded at submit time, untrimmed, so Restore round-trips exactly what was typed. A
    // restored unconfirmed entry re-sends under its own id and keeps its one history entry.
    const history = historyFor.current?.op === attempt.id
      ? historyFor.current.id
      : appendSent({ text: draft, attachments: names, session: key, operation: attempt.id });
    setHistory(readSent());
    op.current = null;
    historyFor.current = null;
    setOutbox((list) => [
      ...list,
      outboxEntry({ id: attempt.id, text, draft, attachments, history }),
    ]);
    setDraft("");
    clearAttachments();
    setSendError(null);
  };

  const confirmHistory = (history: string | null) => {
    // The server recorded the turn — never a claim that the agent has acted on it.
    if (!history) return;
    confirmSent(history);
    setHistory(readSent());
  };

  /** POST one entry: exactly its frozen request. The outcome only ever updates THAT entry, and
   *  only while it is still in the outbox (a snapshot may have settled it first). */
  const post = async (entry: OutboxEntry) => {
    // What the pane shows right now (decided synchronously, a render ahead of `snap`).
    const s = held.current ?? snapRef.current;
    if (!s) return;
    const { id, text, attachments: files, history } = entry.request;
    // A resend goes only over the conversation it was scheduled over (#1420): anything newer on
    // screen is the operator's to read, and this stays on Retry.
    if (!resendStands(entry, s)) {
      setOutbox((list) =>
        updateEntry(list, id, (e) => ({
          ...e,
          phase: "refused",
          reason: keep("structured.send.conversationChanged"),
          remedy: "retry",
          resendFence: undefined,
        })),
      );
      return;
    }
    setOutbox((list) => updateEntry(list, id, (e) => ({ ...e, phase: "sending" })));
    try {
      // Sequenced (#1505): no snapshot read sent before this settles can overwrite what follows it.
      const answer = await act(
        api.structuredSubmit(key, id, text, revisionFor(s), files.map((a) => a.stored)),
      );
      confirmHistory(history);
      if (!alive.current) return;
      // The answer's revision is the durable receipt: a later snapshot at or past it settles the
      // entry even if its (completed) turn has aged out of the bounded window meanwhile.
      const receipt = typeof answer?.revision === "number" ? answer.revision : undefined;
      setOutbox((list) => updateEntry(list, id, (e) => ({ ...e, recorded: true, receipt })));
      setContainment(null);
      await load(); // its turn replaces the entry; then the next head goes
    } catch (e) {
      if (!alive.current) return;
      const latest = await load();
      if (!alive.current) return;
      if (operatorTurns(latest).some((t) => t.turn_id === id)) {
        confirmHistory(history); // the conversation has it: `apply` already dropped the entry
        return;
      }
      // A send to an idled session starts its worker (#1819): at the limit it is refused, the
      // message stays in the outbox, and the way out opens. It is a definite refusal (below).
      if (isSessionLimit(e)) openSessionLimit();
      // #1420: a worker's last records move the revision and change nothing the operator could
      // have been answering. The conversation as this pane showed it and as it is now say which:
      // the same, nothing running → the same message goes once more, the same operation id, at
      // the revision just read. The server's own check still decides. A real change stays here.
      // Only a read the pane ACCEPTED counts: one older than a poll already shown (`apply` refused
      // it) says nothing of what the operator is looking at, and it stays on Retry.
      const shown = held.current;
      if (revisionMoved(e) && latest !== null && shown === latest && mayResend(entry, s, shown)) {
        const fence = conversationReading(shown);
        setOutbox((list) =>
          updateEntry(list, id, (x) => ({ ...x, phase: "waiting", resent: true, resendFence: fence })),
        );
        return;
      }
      setOutbox((list) =>
        updateEntry(list, id, (x) =>
          definite(e)
            ? {
                ...x,
                phase: "refused",
                reason: detail(
                  e,
                  e instanceof ApiError && e.status === 409
                    ? keep("structured.send.conversationChanged")
                    : keep("structured.fallback.refused"),
                ),
                // #1733: a KNOWN refusal before any claim — the session's record could not be
                // written. Only the server's closed reason says so, never a status alone.
                unwritable: journalUnwritable(e),
                unwritableCause: journalUnwritable(e) ? journalCause(e) : undefined,
                remedy: remedyOf(e),
              }
            : { ...x, phase: "unknown", remedy: remedyOf(e) },
        ),
      );
    }
  };

  // The pump: the head goes when it is waiting and nothing holds it; a refused or unknown head
  // stops the queue. A native worker queues turns itself, so a busy agent does not hold the head
  // (the HTTP chat client, which takes one reply at a time, is ChatPane's: it waits for idle).
  const blocked = readOnly || permissionPending || notStarted;
  // While reads are failing the head waits instead of being posted into a dead link (where it would
  // land as "unknown" and stop the queue): the outbox holds it and the pump resumes on the first good
  // read. What the uplink veil promises an API session (#1570 follow-up).
  const holdQueue = blocked || reconnecting || needFresh;
  useEffect(() => {
    const head = nextToPost(outboxRef.current, !!snap && !holdQueue);
    if (head) void post(head);
    // `post` reads the latest snapshot itself; the outbox, the snapshot and the guards are the triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outbox, snap, holdQueue]);

  // Anything the server does not have yet is lost on a reload or close: ask first.
  useLeaveGuard(unrecorded(outbox));

  const retryEntry = (id: string) => setOutbox((list) => retried(list, id));
  /** The action a refusal names (#1725). Retry: the same id, now. Stop and resume: the pane's own
   *  Stop, which asks first when work is running, and the same id once it has really stopped. No
   *  route of its own, so nothing here can skip what those routes check. */
  const resumeAfterStop = useRef<{ id: string; key: string; over: StopCapture | null } | null>(null);
  const remedyEntry = (id: string, remedy: Remedy) => {
    if (remedy === "retry") {
      setOutbox((list) => recovered(list, id));
      return;
    }
    // The conversation it was pressed over: what comes back after Stop must still be that.
    const shown = held.current;
    resumeAfterStop.current = { id, key, over: shown ? stopCapture(shown) : null };
    void stop();
  };
  /** Send again after the record could not be written (#1733): nothing was claimed, so the same
   *  words go out as a NEW operation (a new id), in place, once the pump admits it. */
  const sendAgainEntry = (id: string) => {
    const entry = outboxRef.current.find((e) => e.request.id === id);
    if (!entry || entry.phase !== "refused") return;
    // Before it can post, this device's sent history must name the id that goes out, or a
    // reload's Restore could send the words under the other one too (Hermes on #1771). If the
    // history cannot be rebound (storage refused), the words go again under the REFUSED id: it
    // was never claimed — the refusal proved that — so it is still a first, single send.
    const fresh = uuid();
    const next = !entry.request.history || rebindSent(entry.request.history, fresh) ? fresh : id;
    if (entry.request.history) setHistory(readSent());
    setOutbox((list) => renewed(list, id, next));
  };
  const dropEntry = (id: string) => {
    setOutbox((list) => withoutEntry(list, id));
    requestAnimationFrame(() => taRef.current?.focus());
  };
  // Edit replaces nothing the operator is writing: it needs an empty, settled composer.
  const composerHolds = !!draft.trim() || attachments.length > 0 || uploading || dictating || busy;
  /** Edit (refused only — the server took nothing under its id): its words and pictures go back
   *  into the composer and it leaves the queue, releasing the messages behind it. Sent again, it
   *  is a NEW message (new id) at the end of the queue. */
  const editEntry = (id: string) => {
    const entry = outboxRef.current.find((e) => e.request.id === id);
    if (!entry || entry.phase !== "refused" || composerHolds || slots.current.inFlight > 0) return;
    setOutbox((list) => list.filter((e) => e.request.id !== id));
    clearAttachments();
    slots.current.held = entry.request.attachments.length;
    setAttachments(entry.request.attachments.map((a) => ({ name: a.name, stored: a.stored })));
    op.current = null; // a new request
    historyFor.current = null;
    setDraft(entry.request.draft);
    setSendError(null);
    requestAnimationFrame(() => taRef.current?.focus());
  };

  /** Send again (#1538): a queued message proven never sent goes out again under the ONE
   *  operation id the server derived for it (`not_sent.retry`), so a second tab, a reload or a
   *  repeated click resends the same operation and the server delivers it at most once. It goes
   *  through the outbox, so it shows pending at once behind anything already waiting; whether it
   *  was sent again is read from the server (`not_sent.retried`), never remembered here. */
  const [, setDiscardTick] = useState(0);
  const discardNotSent_ = (turnId: string) => {
    discardNotSent(key, turnId);
    setDiscardTick((n) => n + 1);
    requestAnimationFrame(() => taRef.current?.focus());
  };
  const sendAgain = (turn: StructuredTurn, files: NotSentAttachment[]) => {
    const id = turn.not_sent?.retry;
    if (readOnly || !id || turn.not_sent?.retried || turn.not_sent?.retry_recorded) return;
    const text = turn.text ?? "";
    if (!text.trim() && files.length === 0) return;
    const held = outboxRef.current.find((e) => e.request.id === id);
    if (held && held.phase !== "refused") return; // already on its way
    setOutbox((list) => [
      // A refused retry recorded nothing: the same id goes again, at the end of the queue.
      ...list.filter((e) => e.request.id !== id),
      outboxEntry({
        id,
        text,
        draft: text,
        attachments: files.map((a) => ({ name: a.name ?? attachmentName(a.stored), stored: a.stored })),
        history: null,
      }),
    ]);
    requestAnimationFrame(() => taRef.current?.focus());
  };

  const sendAnswer = async (attempt: { question: string; id: string; text: string }) => {
    if (busy || readOnly || permissionPending || notStarted || !snap || sending.current) return;
    if (!attempt.text.trim()) return;
    sending.current = true;
    setBusy(true);
    setAnswer({ session: key, ...attempt, phase: "sending" });
    try {
      // No revision expectation: Codex keeps working, and the question binding is the check.
      await act(api.structuredSubmit(key, attempt.id, attempt.text, undefined, [], attempt.question));
      setAnswer(null);
      await load();
    } catch (e) {
      const s = await load();
      if (operatorTurns(s ?? null).some((t) => t.turn_id === attempt.id)) {
        setAnswer(null);
      } else if (definite(e)) {
        setAnswer({
          session: key,
          ...attempt,
          phase: "refused",
          message: detail(e, keep("structured.fallback.refused")),
          remedy: remedyOf(e),
        });
      } else {
        setAnswer({ session: key, ...attempt, phase: "unknown" });
      }
    } finally {
      sending.current = false;
      setBusy(false);
    }
  };

  const decide = async (req: StructuredRequest, choice: string, grant?: string, answers?: Answers) => {
    if (readOnly || permissionPending) return;
    const reqKey = requestKey(req);
    const decidingNow = deciding[reqKey];
    if (decidingNow && decidingNow.phase !== "unknown") return;
    // A retry reuses the id only for the SAME decision, grant and answers (#1339, #1463): the
    // server binds all three.
    const decision_id =
      decidingNow?.key === reqKey &&
      decidingNow.decision === choice &&
      decidingNow.grant === grant &&
      JSON.stringify(decidingNow.answers) === JSON.stringify(answers)
        ? decidingNow.decision_id
        : uuid();
    const next: Deciding = {
      key: reqKey,
      request_id: req.request_id,
      decision: choice,
      ...(grant ? { grant } : {}),
      ...(answers ? { answers } : {}),
      decision_id,
      phase: "sending",
    };
    setDeciding((all) => ({ ...all, [reqKey]: next }));
    seenRequests.current.tried.add(decisionKeyOf(req.turn_id, req.request_id));
    setActionError(null);
    try {
      await act(api.structuredDecide(key, {
        decision_id,
        turn_id: req.turn_id,
        request_id: req.request_id,
        decision: choice,
        ...(grant ? { grant } : {}),
        ...(answers ? { answers } : {}),
      }));
      setDeciding((all) => ({ ...all, [reqKey]: { ...next, phase: "sent" } })); // settled by the next snapshot, not by this answer
      await load();
    } catch (e) {
      if (definite(e)) {
        setDeciding((all) => Object.fromEntries(Object.entries(all).filter(([k]) => k !== reqKey)));
        setActionError(keep("structured.action.decisionNotTaken", { reason: detail(e, keep("structured.fallback.refused")) }));
        await load();
      } else {
        setDeciding((all) => ({ ...all, [reqKey]: { ...next, phase: "unknown" } }));
      }
    }
  };

  /** `message` mode (#1463): the answers go as the operator's next message, then the pending
   *  question is stopped so the agent reads them. Message FIRST: while the question holds the
   *  turn it waits in the queue, so a failed send leaves the question pending and answerable; a
   *  failed stop leaves the message visibly queued and Stop the turn on the card. */
  const answerAsMessage = async (req: StructuredRequest, text: string, retry?: MessageAnswer) => {
    if (readOnly || permissionPending || !text.trim()) return;
    const reqKey = requestKey(req);
    const current = answerMessages[reqKey];
    if (current && current.phase === "sending") return;
    // ONE operation per question, whatever this tab remembers (Hermes #6495): a retry, a resend
    // after a reload or from another tab is the same id, so the server keeps a single message.
    const id = answerIdFor(req);
    const attempt = { id, text: retry?.id === id ? retry.text : text };
    const set = (next: MessageAnswer | null) =>
      setAnswerMessages((all) => {
        const rest = Object.fromEntries(Object.entries(all).filter(([k]) => k !== reqKey));
        return next ? { ...rest, [reqKey]: next } : rest;
      });
    set({ ...attempt, phase: "sending" });
    try {
      await act(api.structuredSubmit(key, attempt.id, attempt.text, undefined));
    } catch (e) {
      const s = await load();
      // Already in the conversation — this send, or an earlier one with other picks (the server
      // refuses a changed text under the same id): either way the answer is sent; stop the question.
      const recorded = new Map(operatorTurns(s ?? null).map((t) => [t.turn_id, t.text ?? ""] as const));
      const sentText = questionAnswerIds(req).map((c) => recorded.get(c)).find((t) => t !== undefined);
      if (sentText !== undefined && sentText !== attempt.text) {
        // Another tab answered first, with other picks: the server refused ours. Say so, and leave
        // the stop to the operator — never claim this selection was sent (Hermes #6498).
        set({ ...attempt, phase: "refused", message: keep("structured.question.anotherAnswerSent") });
        return;
      }
      if (sentText === undefined) {
        if (definite(e)) {
          // Refused, and the conversation (read successfully) holds none of its ids: this one never
          // reached the agent and may be dead, so the next Send moves to the next derived id.
          if (s) setAnswerAttempts((all) => ({ ...all, [reqKey]: (all[reqKey] ?? 0) + 1 }));
          set({ ...attempt, phase: "refused", message: detail(e, keep("structured.fallback.refused")) });
        } else {
          set({ ...attempt, phase: "unknown" });
        }
        return;
      }
    }
    set(null);
    await decide(req, "cancel");
  };

  const interrupt = async (turnId: string) => {
    if (interrupting) return; // Esc held or pressed twice: one request
    setInterrupting(true);
    setActionError(null);
    try {
      await act(api.structuredInterrupt(key, uuid(), turnId));
      setStoppingTurn(turnId);
    } catch (e) {
      setActionError(keep("structured.action.interruptNotSent", { reason: detail(e, keep("structured.fallback.noAnswer")) }));
    } finally {
      setInterrupting(false);
      await load();
    }
  };

  // Only while that turn still runs: its end (or the retry window) releases the button.
  const stoppingNow = snap?.turns.some(
    (t) => t.turn_id === stoppingTurn && (t.state === "running" || t.state === "awaiting_approval"),
  )
    ? stoppingTurn
    : null;
  useEffect(() => {
    if (!stoppingNow) return;
    const retry = setTimeout(() => setStoppingTurn(null), STOPPING_RETRY_MS);
    return () => clearTimeout(retry);
  }, [stoppingNow]);

  /** Esc interrupts the running turn — the operator's, else the agent's own (#1438) — but only
   *  when nothing else wanted the key: a menu, list or dialog closes first (they handle Escape
   *  before it bubbles here), portaled UI is not this pane, and IME composition is typing. */
  const onPaneKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.repeat || e.nativeEvent.isComposing) return;
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
    if (document.querySelector('[aria-modal="true"], [role="menu"]')) return;
    if (readOnly || interrupting) return;
    const target = interruptTarget(snap);
    if (!target || stoppingNow === target) return;
    // The one-turn view (#2547) stops only the turn it shows: under a message that waits behind
    // another running turn, Escape must not stop that other, unseen work.
    if (focusTurn && target !== focusTurn) return;
    e.preventDefault();
    void interrupt(target);
  };

  const sendNow = async (queuedTurnId: string, auto = false) => {
    if (sendNowBusy.current) return;
    const target = `${key}:${queuedTurnId}`;
    let operation = sendNowIds.current.get(target);
    if (recoveringSendNow?.queuedTurnId === queuedTurnId) {
      // Observe the original receipt even after delivery, worker exit, or journal truncation.
      // Current capability/turn state cannot authorize a replacement request on this path.
      if (!operation) return;
    } else {
      const sendTarget = sendNowTarget(snap);
      if (recoveringSendNow || readOnly || permissionPending || !snap || !sendTarget) return;
      const queued = operatorTurns(snap).find((t) => t.turn_id === queuedTurnId);
      // Only the head goes now (#1442); the server refuses anything else too.
      if (queuePositions(snap).get(queuedTurnId) !== 1) return;
      if (queued?.state !== "queued" || (queued.delivery && queued.delivery !== "interrupt_failed")) return;
      if (queued.delivery === "interrupt_failed") operation = undefined;
      operation ??= { id: uuid(), turnId: sendTarget.turnId };
    }
    sendNowIds.current.set(target, operation);
    sendNowBusy.current = true;
    setSendingNow(queuedTurnId);
    setActionError(null);
    try {
      await act(api.structuredSendNow(key, operation.id, operation.turnId, queuedTurnId));
      setSendNowUnknown(null);
    } catch (e) {
      // Refusing a recovery request says nothing about the original unknown handoff.
      if (definite(e) && !recoveringSendNow) {
        sendNowIds.current.delete(target);
        setSendNowUnknown(null);
        if (!auto && refusalReason(e) === "would_stop_background") {
          // Only a Stop could cut it now (#1644): a choice, never a dead end. Always send now
          // never offers it; its hint above the composer says why the message waits.
          setStopChoice({ key, queuedTurnId, previous: null });
        } else if (!auto || (autoTries.current.get(target)?.tries ?? 0) >= AUTO_SEND_TRIES) {
          // An automatic attempt retries on its own; only its last refusal is worth showing.
          setActionError(keep("structured.action.sendNowNotApplied", { reason: detail(e, keep("structured.fallback.refused")) }));
        }
      } else {
        setSendNowUnknown({ key, queuedTurnId });
      }
    } finally {
      await load();
      setSendingNow(null);
      sendNowBusy.current = false;
    }
  };

  /** Stop all and send (#1644): the operator confirmed ending exactly the tasks shown. The
   *  worker checks the generation, the turn, the queued head and the task ids again, after its
   *  claim too; any change answers `inventory_changed` and the choice is shown again. */
  const stopAllAndSend = async () => {
    const choice = stopChoice?.key === key ? stopChoice : null;
    if (!choice || !snap || sendNowBusy.current || readOnly) return;
    const sendTarget = sendNowTarget(snap);
    const worker = snap.native?.worker;
    // Only the engine's tasks: a Stop-style Send now ends those, never a process (#1724).
    const tasks = (snap.native?.background_tasks ?? []).filter((t) => t.source !== "process");
    if (!sendTarget || !worker || tasks.length === 0) return;
    sendNowBusy.current = true;
    setStoppingAll(true);
    setActionError(null);
    try {
      // A new identity each time: what it confirms is part of the request.
      await act(api.structuredSendNow(key, uuid(), sendTarget.turnId, choice.queuedTurnId, {
        worker,
        task_ids: tasks.map((t) => t.task_id),
      }));
      setStopChoice(null);
    } catch (e) {
      if (definite(e) && refusalReason(e) === "inventory_changed") {
        // The tasks, the turn, the queued head or the worker moved: ask again about what runs
        // NOW, for the message that is first in line now (Hermes on #1650).
        const fresh = await load();
        const head = fresh
          ? [...queuePositions(fresh)].find(([, position]) => position === 1)?.[0] ?? null
          : null;
        if (fresh && head && sendNowTarget(fresh)) {
          setStopChoice({ key, queuedTurnId: head, previous: tasks });
        } else {
          setStopChoice(null);
          setActionError(head
            ? keep("structured.action.stopAllNotNeeded")
            : keep("structured.action.stopAllNoMessage"));
        }
      } else {
        setStopChoice(null);
        setActionError(definite(e)
          ? keep("structured.action.stopAllNotApplied", { reason: detail(e, keep("structured.fallback.refused")) })
          : keep("structured.action.stopAllUnknown"));
      }
    } finally {
      await load();
      setStoppingAll(false);
      sendNowBusy.current = false;
    }
  };

  const removeQueued = async (queuedTurnId: string) => {
    if (removing || readOnly) return;
    const target = `${key}:${queuedTurnId}`;
    const operation = removeIds.current.get(target) ?? uuid();
    removeIds.current.set(target, operation);
    setRemoving(queuedTurnId);
    setActionError(null);
    try {
      await act(api.structuredWithdraw(key, operation, queuedTurnId));
      removeIds.current.delete(target);
    } catch (e) {
      if (definite(e)) {
        removeIds.current.delete(target);
        setActionError(keep("structured.action.notRemoved", { reason: detail(e, keep("structured.fallback.refused")) }));
      } else {
        setActionError(keep("structured.action.removeUnknown", { reason: detail(e, keep("structured.fallback.noAnswer")) }));
      }
    } finally {
      await load();
      setRemoving(null);
    }
  };

  // Not while the worker says Send now would stop background tasks (#1644): every attempt would
  // be refused. It goes once that changes; the composer says why it waits meanwhile.
  const autoHead = alwaysSendNow && !readOnly && !permissionPending && !recoveringSendNow && !sendingNow
    && snap?.native?.send_now_state !== "would_stop_background"
    ? autoSendNowHead(snap)
    : null;
  useEffect(() => {
    if (!autoHead || !snap || sendNowBusy.current) return;
    const target = `${key}:${autoHead}`;
    const seen = autoTries.current.get(target);
    if (seen && (seen.tries >= AUTO_SEND_TRIES || seen.revision === snap.revision)) return;
    autoTries.current.set(target, { revision: snap.revision, tries: (seen?.tries ?? 0) + 1 });
    void sendNow(autoHead, true);
    // sendNow reads the current snapshot itself; the head and revision are the triggers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoHead, snap?.revision, key]);

  // Send now refused because only a Stop could cut the turn (#1644): Wait, or Stop all and send
  // naming every task it ends. Shown while that message is still the one waiting.
  const choice = stopChoice?.key === key ? stopChoice : null;
  const choiceQueued = choice && snap
    ? operatorTurns(snap).find((t) => t.turn_id === choice.queuedTurnId)?.state === "queued"
    : false;
  const choiceTasks = (snap?.native?.background_tasks ?? []).filter((t) => t.source !== "process");
  // Which message the choice sends: it may have been rebound to a new head after a change.
  const choiceFull = choice && snap
    ? operatorTurns(snap).find((t) => t.turn_id === choice.queuedTurnId)?.text ?? ""
    : "";
  const choiceText = choiceFull.length > 80 ? `${choiceFull.slice(0, 79)}…` : choiceFull;
  const stopChoiceView = choice && choiceQueued && !readOnly ? (() => {
    const before = new Set((choice.previous ?? []).map((t) => t.task_id));
    const now = new Set(choiceTasks.map((t) => t.task_id));
    const gone = (choice.previous ?? []).filter((t) => !now.has(t.task_id));
    const changed = choice.previous !== null;
    return (
      <section className={styles.stopChoice} role="dialog" aria-labelledby="structured-stop-choice-title"
        data-testid="structured-stop-choice">
        <h4 id="structured-stop-choice-title" className={styles.stopChoiceTitle}>
          {changed ? t("structured.stopChoice.changedTitle") : t("structured.stopChoice.title")}
        </h4>
        {choiceText && <p className={styles.stopChoiceFor}>{t("structured.stopChoice.for", { text: choiceText })}</p>}
        {choiceTasks.length === 0 ? (
          <p>{t("structured.stopChoice.ended")}</p>
        ) : (
          <p>{changed
            ? t("structured.stopChoice.changedLead")
            : t("structured.stopChoice.lead")}</p>
        )}
        {(choiceTasks.length > 0 || gone.length > 0) && (
          <ul className={styles.stopChoiceList} data-testid="structured-stop-choice-tasks">
            {choiceTasks.map((t) => (
              <li key={t.task_id} className={changed && !before.has(t.task_id) ? styles.stopChoiceAdded : undefined}>
                {changed && !before.has(t.task_id) ? "+ " : ""}{taskLabel(t)}
              </li>
            ))}
            {gone.map((task) => (
              <li key={`gone:${task.task_id}`} className={styles.stopChoiceGone}>
                {t("structured.stopChoice.taskEnded", { task: taskLabel(task) })}
              </li>
            ))}
          </ul>
        )}
        <div className={styles.stopChoiceActions}>
          <button type="button" className={styles.sendNow} disabled={stoppingAll}
            onClick={() => setStopChoice(null)}>
            {t("structured.stopChoice.wait")}
          </button>
          {choiceTasks.length === 0 ? (
            <button type="button" className={styles.sendNow} disabled={stoppingAll || !!sendingNow}
              onClick={() => { setStopChoice(null); void sendNow(choice.queuedTurnId); }}>
              {t("structured.queued.sendNow")}
            </button>
          ) : (
            <button type="button" className={styles.stopAll} disabled={stoppingAll}
              onClick={() => void stopAllAndSend()}>
              {stoppingAll
                ? t("structured.stopChoice.stopping")
                : changed
                  ? t("structured.stopChoice.stopThese", { n: String(choiceTasks.length) })
                  : t("structured.stopChoice.stopAll")}
            </button>
          )}
        </div>
      </section>
    );
  })() : null;
  // What Send now would do right now (#1644), BEFORE sending: only where the operator expects it
  // to cut in (Always send now, or a message waiting for it), and only for a Stop-style Send now.
  const sendNowState = snap?.native?.send_now_state;
  const stopStyle = sendNowTarget(snap)?.mode === "interrupt";
  const waitingHead = !!snap && operatorTurns(snap).some((t) => t.state === "queued");
  const sendNowShown = !readOnly && isActive(snap) && stopStyle && (alwaysSendNow || waitingHead)
    && (sendNowState === "would_stop_background" || sendNowState === "unknown") && !stopChoiceView;
  const sendNowSentence = sendNowState === "unknown"
    ? t("structured.sendNow.unknown")
    : choiceTasks.length === 1
      ? t("structured.sendNow.wouldStopTask")
      : choiceTasks.length > 1
        ? t("structured.sendNow.wouldStopTasks", { n: String(choiceTasks.length) })
        : t("structured.sendNow.wouldStopWork");
  // With the background strip shown, the hint is a tag on the strip's line (the work it names is
  // the work Send now would stop); the sentence stays here for screen readers. Without it, a line.
  const sendNowInStrip = sendNowShown && hasBackgroundJobs(snap);
  const sendNowHint = sendNowShown ? (
    <p role="status" data-testid="structured-sendnow-hint" data-state={sendNowState}
      className={sendNowInStrip
        ? "nj-sr-only"
        : `${styles.sendNowHint} ${sendNowState === "unknown" ? styles.sendNowHintUnknown : styles.sendNowHintBlocked}`}>
      {sendNowSentence}
    </p>
  ) : null;

  const turnOnAlwaysSendNow = (queuedTurnId: string) => {
    setAlwaysSendNow(true);
    // This click is a Send now too; the effect then follows with the next queued message.
    autoTries.current.set(`${key}:${queuedTurnId}`, { revision: snap?.revision ?? 0, tries: 1 });
    void sendNow(queuedTurnId);
  };

  // The second phase of a skip-permissions creation (#1339): nothing ran yet; the operator starts
  // it here or discards it (the existing stop closes a never-launched creation for good).
  const [starting, setStarting] = useState(false);
  const startPending = async () => {
    setStarting(true);
    setActionError(null);
    setStartOutcome({ key, phase: "sending" });
    try {
      await act(api.structuredStart(key), (s) => s);
      setStartOutcome(null);
    } catch (e) {
      // A definite refusal shows its reason; no answer may still have reached BattleLab (#1505).
      if (isSessionLimit(e)) openSessionLimit();
      setStartOutcome(
        e instanceof ApiError && e.status >= 400 && e.status < 500
          ? { key, phase: "refused", reason: detail(e, keep("structured.fallback.refused")) }
          : { key, phase: "unknown" },
      );
    } finally {
      setStarting(false);
      await load();
    }
  };
  const [checking, setChecking] = useState(false);
  const checkStart = async () => {
    setChecking(true);
    const s = await load();
    setChecking(false);
    if (s && (s.launch || s.start_in_flight || !s.pending_start)) setStartOutcome(null);
  };
  const navigate = useNavigate();
  const memory = snap?.native?.memory_pressure ?? null;
  // Back to New session with this session's agent, project and model preselected (#1505) —
  // and GUARDED, as this session was: the form's stored skip default must not turn it into one.
  // The folder comes with the project: the form takes no folder of its own (#1458). So the project is
  // never GUESSED (Hermes on #1646): a session with no project hands over an explicit "" (No
  // project; the form then names the folder it would use, or asks for a project), never the
  // `null` that means "untouched" and lets the starred project — and ITS folder — be preselected.
  // While this session's row is still being looked up there is nothing to hand over yet, so the
  // button waits for it (`rowPending`); a lookup that settled with no row is a session with no
  // project we can name, so it hands over "" too.
  const rowPending = !row && rowPhase === "pending";
  const newSessionLikeThis = () =>
    navigate(SESSIONS_PATH, {
      state: {
        apiGuardedEngine: engine,
        restoreDraft: {
          engineChoice: engine,
          bypassChoice: null,
          returnTo: null,
          projectChoice: row?.project?.kind === "project" ? row.project.id : "",
          ...(snap?.model_requested
            ? { modelChoice: { engine, model: snap.model_requested } }
            : {}),
        },
      },
    });

  /** Stop everything (#1724), asked for directly (jobs an interrupted Stop could not resume): the
   *  dialog opens with Stop everything as its only confirm and its disclosure. */
  const stopEverything = () => {
    const shown = snap?.native?.stop_inventory;
    if (shown) setStopConfirm({ key, inventory: { ...shown, digest: null }, previous: null });
  };

  /** Stop (#1724). With background work running it asks first, listing what Stop ends; the
   *  request names that list (`stop_inventory`) and the worker rechecks it before stopping. A
   *  changed list comes back as a 409 and the dialog shows the new one: nothing stopped. */
  const stop = async (confirmed?: StructuredStopInventory, everything = false) => {
    const shown = confirmed ?? snap?.native?.stop_inventory ?? null;
    if (!confirmed && hasBackgroundWork(shown) && shown) {
      setStopConfirm({ key, inventory: shown, previous: null });
      return;
    }
    setStopping(true);
    setActionError(null);
    let stopped = false;
    try {
      const request = !shown
        ? api.structuredStop(key)
        : everything || shown.digest === null
          ? api.structuredStop(key, { worker: shown.worker, everything: true })
          : api.structuredStop(key, { worker: shown.worker, digest: shown.digest });
      const outcome = (await act(request)).containment;
      setContainment(outcome);
      setStopConfirm(null);
      stopped = outcome === "gone";
      if (!stopped) resumeAfterStop.current = null; // not proved gone: the message stays as it is
    } catch (e) {
      const record = e instanceof ApiError
        ? (e.record as { reason?: string; inventory?: StructuredStopInventory | null } | undefined)
        : undefined;
      if (record?.reason === "inventory_changed" && record.inventory) {
        // The work changed since it was shown: show the current list; confirm again.
        const changed = confirmed && !everything && confirmed.reach !== "unreachable" ? shown : null;
        setStopConfirm({ key, inventory: record.inventory, previous: changed });
      } else if (record?.reason === "worker_unreachable" && record.inventory) {
        // Nothing stopped: the worker could not answer. Offer Stop everything for that generation.
        setStopConfirm({ key, inventory: record.inventory, previous: null });
      } else {
        resumeAfterStop.current = null;
        setStopConfirm(null);
        setContainment("unknown");
        setActionError(keep("structured.action.stopNotConfirmed", { reason: detail(e, keep("structured.fallback.noAnswer")) }));
      }
    } finally {
      setStopping(false);
      const latest = await load();
      // Stop and resume (#1725): only once it really stopped, only the message it was for, and
      // only over a read the pane ACCEPTED that shows the conversation it was pressed over, every
      // request accounted for. A turn from another tab, a request decided elsewhere or arriving
      // by itself, a failed read or one that lost a race stays on Retry: the operator's to read.
      // A dialog still open keeps it waiting.
      const resume = resumeAfterStop.current;
      if (stopped && resume) {
        resumeAfterStop.current = null;
        const shown = held.current;
        const stands =
          resume.key === key &&
          latest !== null &&
          shown === latest &&
          resume.over !== null &&
          stopStands(resume.over, shown);
        setOutbox((list) =>
          stands ? recoveredOver(list, resume.id, shown) : leftForRetry(list, resume.id),
        );
      }
    }
  };

  const enablePermissions = async () => {
    if (permissionSending.current || readOnly || !snap?.can_enable_bypass || snap.bypass) return;
    const id = snap.permission_change?.operation_id ?? permissionOperation.current ?? uuid();
    permissionOperation.current = id;
    permissionSending.current = true;
    setEnablingPermissions(true);
    setPermissionError(null);
    try {
      await act(api.structuredEnableBypass(key, id), (s) => s);
      setPermissionsOpen(null);
    } catch (e) {
      const latest = await load();
      if (latest?.bypass) setPermissionsOpen(null);
      else {
        if (definite(e) && !latest?.permission_change?.operation_id)
          permissionOperation.current = null;
        setPermissionError(
          keep("structured.permissions.notConfirmed", { detail: detail(e, keep("structured.permissions.responseLost")) }),
        );
      }
    } finally {
      permissionSending.current = false;
      setEnablingPermissions(false);
    }
  };

  /** Upload pictures into this send (#1332 Phase 3). The server re-checks every one — format by
   *  content, size, count — when the turn is submitted; this only keeps the obvious out. */
  const clearAttachments = () => {
    // A new draft: the old one's pending uploads and clipboard reads are abandoned — their slots
    // are released here, and their completions (fenced by generation) touch nothing of this one.
    generation.current += 1;
    slots.current.held = 0;
    slots.current.inFlight = 0;
    setInFlight(0);
    setAttachments([]);
  };
  const removeAttachment = (stored: string) => {
    slots.current.held -= 1;
    setAttachments((prev) => prev.filter((x) => x.stored !== stored));
  };

  // The restored unconfirmed message this composer holds (#1346) has landed: retire its id so
  // Send can never replay it (Hermes on #1346). If the draft is still exactly that message, it
  // WAS sent — clear it as a send does; an edited draft stays, as a new request.
  useEffect(() => {
    const held = op.current;
    if (!held || !snap || sending.current) return;
    if (!operatorTurns(snap).some((t) => t.turn_id === held.id)) return;
    op.current = null;
    const names = attachments.map((a) => a.stored);
    if (sendIdentity(draft.trim(), names) === held.text) {
      setDraft("");
      clearAttachments();
      setSendError(null);
    }
  }, [snap, draft, attachments]);

  /** Restore / Insert: replace the draft with supported uploads, up to the shared cap. */
  const fill = (text: string, uploads: string[]): string[] | null => {
    // Tools are disabled then too. A live dictation would overwrite a replaced draft with its
    // next result, so it counts as in flight.
    if (sending.current || slots.current.inFlight > 0 || !dict.settled()) return null;
    clearAttachments();
    const supported = snap?.files
      ? uploads
      : snap?.images ? uploads.filter((p) => /\.(png|jpe?g|gif|webp)$/i.test(p)) : [];
    const kept = supported.slice(0, MAX_ATTACHMENTS).map((p) => {
      const stored = uploadStoredName(p);
      return { name: attachmentName(stored), stored };
    });
    slots.current.held = kept.length;
    setAttachments(kept);
    op.current = null; // a new draft is a new request
    setDraft(text);
    const dropped = uploads.length - kept.length;
    const left = { count: dropped, n: String(dropped), max: String(MAX_ATTACHMENTS), agent };
    setSendError(
      dropped > 0
        ? snap?.files || snap?.images
          ? snap.files
            ? keep("structured.attach.droppedFiles", left)
            : keep("structured.attach.droppedImages", left)
          : keep("structured.attach.droppedNoImages", left)
        : null,
    );
    requestAnimationFrame(() => taRef.current?.focus());
    return kept.map((k) => k.stored);
  };
  useEffect(() => {
    if (!sendAfterDictation.current || dictFinalizing || !dict.settled()) return;
    sendAfterDictation.current = false;
    void send();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- re-checked whenever dictation or the draft moves; `send` reads the latest state
  }, [dictFinalizing, dictListening, draft]);

  // Restore and Insert make a FRESH draft, and only while nothing is in flight — a restore can
  // never abandon work or interleave with a send (Hermes on #1346). One exception keeps a
  // possibly-recorded turn from running twice: THIS session's entry whose outcome is unknown
  // re-sends unchanged under its own operation id, so the server replays it if it has it. A
  // confirmed entry is a deliberate repeat (new id); any edit is a new request.
  const restoreSent = (entry: SentMessage) => {
    setHistoryOpen(null);
    const names = fill(entry.text, entry.attachments);
    if (names && entry.operation && entry.session === key && !entry.confirmed) {
      op.current = {
        id: entry.operation,
        text: sendIdentity(entry.text.trim(), names),
      };
      historyFor.current = { op: entry.operation, id: entry.id };
    }
  };
  // INSERT only: a template with secret fields is rendered and delivered by the server, which
  // has no structured-session path yet — the picker disables Insert for it, so no secret ever
  // reaches this text box.
  const insertTemplate = (t: Template, values: Record<string, string>) => {
    setTemplatesOpen(null);
    fill(
      substituteFields(t.body, t.fields, values),
      t.images.map((i) => i.path),
    );
  };

  const attach = async (files: File[]) => {
    if (sending.current) {
      setSendError(keep("structured.attach.waitForSend"));
      return;
    }
    const supported = snap?.files ? files : files.filter((f) => f.type.startsWith("image/"));
    if (!supported.length) {
      if (files.length) setSendError(keep("structured.attach.imagesOnly"));
      return;
    }
    // Reserve slots NOW, before any await: a second paste racing this one sees them taken.
    const room = MAX_ATTACHMENTS - slots.current.held - slots.current.inFlight;
    const taken = supported.slice(0, Math.max(0, room));
    if (taken.length < supported.length) {
      setSendError(
        snap?.files
          ? keep("structured.attach.maxFiles", { max: String(MAX_ATTACHMENTS) })
          : keep("structured.attach.maxImages", { max: String(MAX_ATTACHMENTS) }),
      );
    } else setSendError(null);
    if (!taken.length) return;
    slots.current.inFlight += taken.length;
    setInFlight(slots.current.inFlight);
    const gen = generation.current;
    let failure: Said | null = null;
    try {
      for (const file of taken) {
        try {
          const up = await api.upload(file);
          if (gen !== generation.current) continue; // its draft was sent or cleared meanwhile
          const stored = up.stored ?? uploadStoredName(up.path);
          slots.current.held += 1;
          setAttachments((prev) => [...prev, { name: up.name, stored }]);
        } catch (e) {
          failure = e instanceof ApiError && e.status === 413
            ? keep("structured.attach.tooLarge", { name: file.name })
            : detail(e, keep("structured.attach.uploadFailed"));
        } finally {
          // An abandoned draft's slot was already released by `clearAttachments`.
          if (gen === generation.current) {
            slots.current.inFlight -= 1;
            setInFlight(slots.current.inFlight);
          }
        }
      }
    } finally {
      if (gen === generation.current) {
        if (failure) setSendError(failure);
        if (fileRef.current) fileRef.current.value = "";
      }
    }
  };

  // A file paste becomes an attachment; plain text is left to the textarea. A deferred
  // clipboard that delivers neither falls back to the async clipboard (#530), as Compose does.
  const onPaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    if (!snap?.files && !snap?.images) return;
    if (sending.current) {
      // A read-only textarea still receives paste: nothing joins a message already sending.
      e.preventDefault();
      return;
    }
    const files = snap.files ? filesFromData(e.clipboardData) : imageFilesFromData(e.clipboardData);
    if (files.length) {
      e.preventDefault();
      void attach(files);
      return;
    }
    if (e.clipboardData?.getData("text/plain")) return;
    if (!Array.from(e.clipboardData?.items ?? []).some((i) => i.kind === "file")) return;
    e.preventDefault();
    // The deferred read holds a slot like an upload does, so Send waits for it too.
    slots.current.inFlight += 1;
    setInFlight(slots.current.inFlight);
    const gen = generation.current;
    const release = () => {
      if (gen !== generation.current) return; // released already, with its draft
      slots.current.inFlight -= 1;
      setInFlight(slots.current.inFlight);
    };
    void imageFilesFromAsyncClipboard().then((fallback) => {
      release();
      if (fallback.length && gen === generation.current) void attach(fallback);
    }, release);
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
    }
  };

  const live = !!snap?.native?.worker;
  const workerChip = reconnecting && !startQuiet
    ? { cls: styles.ledWarn, text: t("structured.worker.reconnecting") }
    : launchStarting
      ? { cls: styles.ledIdle, text: t("structured.worker.starting") }
      : startFailure && (createFailed || snap?.pending_start)
        ? { cls: styles.ledDown, text: t("structured.worker.startFailed") }
    : containment === "gone"
      ? { cls: styles.ledIdle, text: t("structured.worker.stopped") }
      : containment === "unknown"
        ? { cls: styles.ledWarn, text: t("structured.worker.stopUnconfirmed") }
        : live
          ? { cls: styles.ledUp, text: t("structured.worker.live") }
          : { cls: styles.ledIdle, text: t("structured.worker.none") };
  // What this session runs (#1511): an "agent default" session names the model and level its
  // client reported, not the literal "agent default" — the same resolution the recap uses.
  const running = resolveApiModel(snap ?? {});

  // A map window's chrome LED reads this pane's connection state (#1109), as it reads the
  // terminal's socket status: the journal read is this pane's connection.
  // #1502: nothing has been read yet and the runtime is only a cached hint — not an answer.
  const provisional = !runtimeConfirmed && !snap && (loadError !== null || reconnecting);
  const status: TermStatus = provisional
    ? { kind: "connecting" }
    : loadError
    ? { kind: "rejected", reason: said(t, loadError) }
    : // Still down until a fresh snapshot is APPLIED, not merely once the cursor answers (Hermes on
      // #1592): the veil and the outbox hold on the same condition, so RESTORED is never announced
      // over a conversation that cannot be read yet.
      (reconnecting || needFresh) && !startQuiet
      ? { kind: "reconnecting", attempt: Math.max(1, failures) }
      : snap
        ? { kind: "connected" }
        : { kind: "connecting" };
  // #1570 follow-up: the same uplink veil as a terminal, from the same status, with the same rules.
  const veil = useUplinkVeil(status);
  // A pane that already shows a conversation announces a slow or lost read as a strip over the
  // log's top edge, never a veil over it: what is shown stays readable and usable, and sends wait
  // in the outbox exactly as under the veil (#2828). Nothing shown yet: the full veil.
  const veilCompact = !!snap;
  const veilUp = !!veil && veil.phase !== "restored" && !veilCompact;
  const onTermStatus = host.onTermStatus;
  const statusKind = status.kind;
  const statusReason = status.kind === "rejected" ? status.reason : "";
  useEffect(() => {
    if (!onTermStatus) return;
    onTermStatus(
      // An archived session's chrome LED reads ARCHIVED, neutral (#2064) — not the journal read.
      archived
        ? {
            kind: "rejected",
            reason: t("structured.status.archived"),
            code: CLOSE_ARCHIVED,
          }
        : statusKind === "rejected"
          ? { kind: "rejected", reason: statusReason }
          : statusKind === "reconnecting"
            ? { kind: "reconnecting", attempt: 1 }
            : { kind: statusKind },
    );
  }, [onTermStatus, statusKind, statusReason, archived, t]);

  // The plan & tools rail (#1726). Where it goes follows the Files drawer's measured-width rule
  // (`filePanelLayout`): docked on the pane's right edge when the pane can spare the column,
  // else a sheet over the pane. It shares the dock slot with Files: one open at a time.
  const railOpen = rail.open;
  const railMode = panelMode(paneBox.w);
  const railWidth = clampW(RAIL_DEFAULT_W, paneBox.w);
  const closeRail = () => {
    const trigger = rail.trigger;
    setRail({ open: false, trigger: null });
    // After the sheet unmounts and gives the pane back (it was inert behind the sheet).
    if (trigger) window.setTimeout(() => document.contains(trigger) && trigger.focus(), 0);
  };
  const toggleRail = (trigger?: HTMLElement | null) => {
    if (rail.open) return closeRail();
    if (host.filesOpen) host.onToggleFiles?.(null);
    setRail({ open: true, trigger: trigger ?? null });
  };

  // The pane head (#1332): the terminal's actions, in the terminal's order, wherever they work
  // for an API session. Recap and Hand off read the session's journal (#1311's transcript fold);
  // the mission action is offered here and only here (#2173): the server admits an API session
  // into a mission and refuses every terminal one (#1902). The roster does not carry
  // `mission_ready`, so a not-yet-ready client is still refused and the dialog shows the reason.
  // Repaint and text size are terminal controls.
  const placeholder = isNewSessionPlaceholder(actionKey);
  const headActions: HeadAction[] = [
    ...(snap?.can_enable_bypass && !readOnly
      ? [
          {
            id: "skip-permissions",
            label: t("structured.head.skipPermissions"),
            aria: t("structured.head.skipPermissionsAria"),
            title: t("structured.head.skipPermissionsTitle"),
            icon: <ShieldOff size={13} aria-hidden="true" />,
            disabled: enablingPermissions,
            run: (trigger?: HTMLElement | null) =>
              setPermissionsOpen({ trigger: trigger ?? taRef.current }),
          },
        ]
      : []),
    ...(host.onToggleFiles
      ? [
          {
            id: "files",
            label: t("structured.head.files"),
            aria: t("structured.head.filesAria"),
            title: host.filesDisabledReason ?? t("structured.head.filesTitle"),
            icon: <PanelRight size={13} aria-hidden="true" />,
            active: host.filesOpen,
            disabled: Boolean(host.filesDisabledReason),
            run: (trigger?: HTMLElement | null) => host.onToggleFiles?.(trigger),
          },
        ]
      : []),
    // The Properties rail (#1726, renamed from Plan & tools in #2567): pressed while open. It
    // holds the session brief too, so it replaces the terminal's Recap action here. In a map
    // window it folds into the chrome's one ⋯ like every other pane action (#1109).
    {
      id: "properties",
      label: t("structured.head.properties"),
      aria: railOpen ? t("structured.head.propertiesHide") : t("structured.head.propertiesShow"),
      title: t("structured.head.propertiesTitle"),
      icon: <Info size={13} aria-hidden="true" />,
      active: railOpen,
      run: (trigger?: HTMLElement | null) => toggleRail(trigger),
    },
    // Not while archived (#2064): Hand off, Stop and Skip permissions need a session that can run.
    ...(isAgent(engine) && !placeholder && !archived
      ? [
          {
            id: "handoff",
            label: t("structured.head.handoff"),
            aria: t("structured.head.handoffAria"),
            title: t("structured.head.handoffTitle"),
            icon: <ArrowLeftRight size={13} aria-hidden="true" />,
            run: (trigger?: HTMLElement | null) =>
              setHandoff({
                open: true,
                trigger: trigger ?? (document.activeElement as HTMLElement | null),
              }),
          },
        ]
      : []),
    // Adopt to mission / Open mission (#948 P5). POSITION: after Hand off, before To map, as the
    // terminal head had it. Offered only when the row KNOWS the membership (`mission` absent = the
    // store could not be read), never on an archived session and never on an unreconciled
    // `new-<uuid>` placeholder, which the server's canonical_key refuses.
    ...(row && row.mission !== undefined && !archived && !placeholder
      ? [
          row.mission
            ? {
                id: "mission",
                label:
                  row.mission.title.length > 28
                    ? `${row.mission.title.slice(0, 27)}…`
                    : row.mission.title,
                aria: t("structured.head.missionAria", { title: row.mission.title }),
                title: t("structured.head.missionTitle", { title: row.mission.title, state: row.mission.state }),
                icon: <Crosshair size={13} aria-hidden="true" />,
                active: true,
                // #1329: the window's ⋯ menu already carries "Open mission" — menu-first.
                menuFirst: host.suppressHead,
                run: () => navigate(missionLink(row.mission!.id)),
              }
            : {
                // The SAME id as Open mission: HeadActions keys its buttons by id, so a successful
                // adoption relabels this button instead of unmounting the dialog's opener (#953).
                id: "mission",
                label: t("structured.head.adopt"),
                aria: t("structured.head.adoptAria"),
                title: t("structured.head.adoptTitle"),
                icon: <Crosshair size={13} aria-hidden="true" />,
                // #1329: the window's ⋯ menu already carries "Adopt to mission…" — menu-first.
                menuFirst: host.suppressHead,
                run: (trigger?: HTMLElement | null) => {
                  const opener = trigger ?? (document.activeElement as HTMLElement | null);
                  adoptHeadRef.current =
                    opener?.closest<HTMLElement>("[data-fit-width]") ?? null;
                  setAdoptTrigger(opener);
                  setAdoptOpen(true);
                },
              },
        ]
      : []),
    ...(host.onToMap
      ? [
          {
            id: "to-map",
            label: t("structured.head.toMap"),
            aria: t("structured.head.toMapAria"),
            title: t("structured.head.toMapTitle"),
            icon: <SquareDashedBottom size={13} aria-hidden="true" />,
            run: () => host.onToMap?.(),
          },
        ]
      : []),
    ...(!placeholder
      ? [
          // Share (#2173): one action, two choices — Public… (#1404 P4, a link anyone opens) and
          // Peer… (#2055, one paired instance). A chip with its own menu on the bar; a labelled
          // group once folded.
          shareHeadAction({
            subject: "api",
            onPublic: (trigger) => setSharePublic({ open: true, trigger }),
            onPeer: (trigger) => setSharePeer({ open: true, trigger }),
            // #1329: in a window the ⋯ menu is Share's home, as for Recap, Hand off and mission.
            menuFirst: host.suppressHead,
          }),
        ]
      : []),
    // Stop is a head action while a worker runs, in the pane's own bar and in a window's chrome
    // (and either one's ⋯): a running worker is never stranded behind a missing button.
    ...(live && !archived
      ? [
          {
            id: "stop",
            label: t("structured.head.stop"),
            aria: t("structured.head.stopAria"),
            title: t("structured.head.stopTitle"),
            icon: <Square size={13} aria-hidden="true" />,
            disabled: stopping,
            run: () => void stop(),
          },
        ]
      : []),
  ];

  // The composer's chips, in the terminal's order where they overlap (attach, Sent, Templates).
  // The terminal-only keys (arrows, esc, tab, collapse) have nothing to drive here.
  // A session that takes no message (unstarted, expired, discarded) takes nothing into its box
  // either: every writer of the draft is off with the textarea (#1647).
  const toolsBusy = busy || uploading || dictating || notStarted;
  const keyActions: KeyAction[] =
    readOnly || !snap
      ? []
      : [
          ...(snap.files || snap.images
            ? [
                {
                  id: "attach",
                  aria: snap.files ? t("structured.keys.attachFiles") : t("structured.keys.attachImages"),
                  title: snap.files ? t("structured.keys.attachFiles") : t("structured.keys.attachImages"),
                  icon: <Paperclip size={16} />,
                  disabled: busy || notStarted || attachments.length + inFlight >= MAX_ATTACHMENTS,
                  run: () => fileRef.current?.click(),
                },
              ]
            : []),
          ...(history.length > 0
            ? [
                {
                  id: "history",
                  aria: t("structured.keys.history"),
                  title: t("structured.keys.historyTitle", { n: String(history.length) }),
                  icon: <History size={16} />,
                  disabled: toolsBusy,
                  run: () => {
                    setHistory(readSent()); // another tab may have sent since we last looked
                    // The chip may sit in KeyBar's "…" menu: focus returns to whatever held it.
                    setHistoryOpen(document.activeElement as HTMLElement);
                  },
                },
              ]
            : []),
          {
            id: "templates",
            aria: t("structured.keys.templates"),
            title: t("structured.keys.templatesTitle"),
            icon: <BookMarked size={16} />,
            disabled: toolsBusy,
            run: () => setTemplatesOpen(document.activeElement as HTMLElement),
          },
        ];

  const presence = snap?.presence ?? null;
  const headLeftRef = useRef<HTMLSpanElement | null>(null);

  // The terminal session's own bar (#1348): the shared facts run + the same actions, so an API
  // session and a terminal session cannot drift apart. The journal read is this pane's link LED.
  const header = host.suppressHead ? null : (
    <div className={term.panelHead} data-panel-head="">
      <span className={term.headLeft} ref={headLeftRef}>
        <HeadFacts
          engine={engine}
          status={
            archived
              ? {
                  kind: "rejected",
                  reason: t("structured.status.archived"),
                  code: CLOSE_ARCHIVED,
                }
              : status
          }
          row={row}
        />
        {presence && presence.visitors.length > 0 && (
          // #1931: who has this session open — you, and anyone on one of its links. #2567: only
          // while someone ELSE is here; "shared, nobody on it" is a Properties fact, not a chip.
          <span
            className={`${chat.chip} ${styles.presentChip}`}
            data-testid="structured-present"
            title={presenceTitle(presence)}
          >
            {/* Compact (icon + count): the head is the app's most crowded bar. The words are there
                for a screen reader; the names are in the tooltip. */}
            <Users size={12} aria-hidden="true" />
            <span aria-hidden="true">{presence.count}</span>
            <span className="sr-only">{presentLabel(presence.count)}</span>
          </span>
        )}
        {/* #2567: who drives it lives in Properties → Session and in the bar above the
            composer (DriverBar), not in this bar: the head carries the terminal's facts. */}
        {/* Show the effective mode, including an explicit change after starting. */}
        {snap?.bypass && (
          <span
            className={`${chat.chip} ${styles.skipChip}`}
            data-testid="structured-bypass"
            title={t("structured.head.bypassTitle")}
          >
            <span className={styles.skipLong}>{t("structured.head.bypassLong")}</span>
            <span className={styles.skipShort} aria-hidden="true">
              {t("structured.head.bypassShort")}
            </span>
          </span>
        )}
      </span>
      {/* #2173: the same merged session menu as the terminal pane's and a map window's. */}
      <PaneHeadActions
        row={row}
        className={term.headActions}
        btnClassName={term.restartBtn}
        labelClassName={term.headActionLabel}
        actions={headActions}
        collapsed={compactHead}
        // #2055: this bar's run carries chips after its facts; the fold leaves them their room.
        reserveRef={headLeftRef}
      />
    </div>
  );

  const overlays = (
    <>
      {permissionsOpen && (
        <PermissionsDialog
          busy={enablingPermissions}
          retry={!!snap?.permission_change?.operation_id || !!permissionError}
          active={active}
          error={permissionError && said(t, permissionError)}
          onConfirm={() => void enablePermissions()}
          onClose={() => setPermissionsOpen(null)}
          returnFocusTo={permissionsOpen.trigger}
          fallbackFocusRef={taRef}
        />
      )}
      {host.suppressHead &&
        host.headActionsSlot &&
        createPortal(
          <HeadActions
            className={term.headActions}
            btnClassName={term.restartBtn}
            labelClassName={term.headActionLabel}
            actions={headActions}
            collapsed={isMobile}
            reservePx={host.headReservePx}
            foldInto="external"
            overflowRef={host.headOverflowRef}
            allRef={host.headAllRef}
            barRef={host.headBarRef}
          />,
          host.headActionsSlot,
        )}
      {replyShare && (
        <ReplyShareModal
          sessionKey={actionKey}
          turnId={replyShare.turnId}
          agent={engineLabel(engine)}
          onClose={() => setReplyShare(null)}
          returnFocusTo={replyShare.trigger}
        />
      )}
      {adoptOpen && row && (
        <AdoptToMissionModal
          session={row}
          sessionKey={actionKey}
          onClose={() => setAdoptOpen(false)}
          // A session the sidebar's page does not hold lives in the lookup cache instead; the list
          // listener cannot reach that copy, so it is updated here.
          onAdopted={(mission) => remember(actionKey, { ...row, mission })}
          returnFocusTo={adoptTrigger}
          resolveReturnFocus={resolveAdoptReturn}
        />
      )}
      <Suspense fallback={null}>
        {sharePublic.open && (
          <SharePubliclyModal
            sessionKey={actionKey}
            title={row?.title || t("structured.share.fallbackTitle", { product: brand.name })}
            agent={engineLabel(engine)}
            onClose={() => setSharePublic({ open: false, trigger: null })}
            returnFocusTo={sharePublic.trigger}
          />
        )}
      </Suspense>
      <Suspense fallback={null}>
        {sharePeer.open && (
          <SharePeerModal
            sessionKey={actionKey}
            title={row?.title || t("structured.share.fallbackTitle", { product: brand.name })}
            agent={engineLabel(engine)}
            missionHeld={!!row?.mission}
            onClose={() => setSharePeer({ open: false, trigger: null })}
            returnFocusTo={sharePeer.trigger}
          />
        )}
      </Suspense>
      {handoff.open && (
        <HandoffModal
          sessionId={actionKey}
          engine={engine}
          title={row?.title ?? agent}
          onClose={() => setHandoff({ open: false, trigger: null })}
          returnFocusTo={handoff.trigger}
        />
      )}
    </>
  );

  if (provisional) return <OpeningPanel reload={reloadRoster} />;

  if (loadError) {
    return (
      <div className={`${chat.pane} ${styles.pane}`} data-testid="structured-pane">
        {header}
        {overlays}
        <div className={chat.center}>
          <p className={chat.note}>{said(t, loadError)}</p>
        </div>
      </div>
    );
  }

  const turns = earlier.turns;
  const groups = conversationGroups(turns);
  const positions = queuePositions(snap);
  const questionTurn = openQuestionTurn(snap);
  const questionFor = (turn: {
    turn_id: string;
    questions?: { title: string; options: string[] }[];
    question_id?: string;
  }) => {
    if (turn.turn_id !== questionTurn || !turn.questions?.length || !turn.question_id) return undefined;
    const questions = turn.questions;
    const question = turn.question_id;
    // An answer in flight, or one whose outcome is unknown, holds this question: its only action
    // is the identical Retry, so a different pick can't race it.
    const mine = answer?.session === key && answer.question === question ? answer : null;
    const holding = mine?.phase === "sending" || mine?.phase === "unknown";
    return (
      // Pinned in the pane's dock above the composer (#2234); its marker stays in the turn.
      <DockedQuestion key={`${turn.turn_id}:${question}`} label={t("structured.asyncQuestion.heading", { agent })}>
      <ChoiceQuestions
        key={`${turn.turn_id}:${question}`}
        heading={t("structured.asyncQuestion.heading", { agent })}
        questions={questions.map((q) => ({ title: q.title, options: q.options.map((label) => ({ label })) }))}
        disabled={readOnly || permissionPending || notStarted || busy || holding}
        submitLabel={questions.length > 1 ? t("structured.question.sendAnswers") : t("structured.question.sendAnswer")}
        onSubmit={(answers) =>
          void sendAnswer({
            question,
            id: uuid(),
            text: answerText(questions, answers.map((a) => a.selected[0])),
          })
        }
        status={
          mine && (
            <>
              <p className={styles.pendingDecision} role="status" data-testid="structured-question-status">
                {mine.phase === "sending"
                  ? t("structured.deciding.sending", { choice: t("structured.quoted", { text: mine.text }) })
                  : mine.phase === "unknown"
                    ? t("structured.asyncQuestion.mayNotHaveReached", {
                      choice: t("structured.quoted", { text: mine.text }),
                      product: brand.name,
                    })
                    : t("structured.notSentReason", { reason: said(t, mine.message) })}
              </p>
              {mine.phase === "unknown" && (
                <button
                  type="button"
                  className={`${chat.ghost} ${styles.inline}`}
                  disabled={readOnly || permissionPending || busy}
                  onClick={() => void sendAnswer({ question: mine.question, id: mine.id, text: mine.text })}
                  data-testid="structured-question-retry"
                >
                  {t("structured.asyncQuestion.retry")}
                </button>
              )}
              {/* The action its refusal names (#1725). Stop asks first when work is running, and
                  an answer's question is the operator's to read again once the session has
                  stopped: it is never re-sent behind that. */}
              {mine.phase === "refused" && mine.remedy && (
                <button
                  type="button"
                  className={`${chat.ghost} ${styles.inline}`}
                  disabled={readOnly || permissionPending || busy}
                  data-testid="structured-question-remedy"
                  onClick={() =>
                    mine.remedy === "retry"
                      ? void sendAnswer({ question: mine.question, id: mine.id, text: mine.text })
                      : void stop()
                  }
                >
                  {mine.remedy === "retry" ? t("structured.asyncQuestion.retry") : t("structured.asyncQuestion.stopResume")}
                </button>
              )}
            </>
          )
        }
        hint={(answers) => {
          const text = answerText(questions, answers.map((a) => a.selected[0]));
          return answers.every((a) => a.selected.length)
            ? t("structured.asyncQuestion.hintSent", { text })
            : t("structured.asyncQuestion.hintPick");
        }}
      />
      </DockedQuestion>
    );
  };
  // Background jobs are the strip above the composer (#1726), never a transcript row.
  const conversation: ConversationGroup[] = groups;
  // Where loaded history meets the window (a steering addition grouped under an older turn
  // carries no seam of its own).
  const seam = earlier.seam;
  // Work that ended with an earlier worker, and idle exits (#1724): after the turn each follows,
  // from the snapshot and from every history page held (each carries the ends of its turns).
  const endsAfter = new Map<string | null, NonNullable<StructuredSnapshot["native"]>["worker_ends"]>();
  for (const end of earlier.ends) {
    endsAfter.set(end.after_turn, [...(endsAfter.get(end.after_turn) ?? []), end]);
  }
  const pending = snap?.pending_requests ?? [];
  // Working together (#2062): a request a peer answered is shown answered, with the stored
  // author. The owner's own answers are already in its conversation and get no card.
  if (seenRequests.current.key !== actionKey)
    seenRequests.current = { key: actionKey, map: new Map(), tried: new Set() };
  for (const r of pending) {
    if (r.background_task) continue;
    const preview = questionPreview(r);
    const asked = preview ? (preview[0]?.title ?? "") : null;
    seenRequests.current.map.set(decisionKeyOf(r.turn_id, r.request_id), {
      kind: r.kind,
      summary: typeof r.summary === "string" ? r.summary : "",
      question: asked,
    });
  }
  const peerAnswered = settledShown(
    cleanDecisions(snap?.decisions).filter((d) => d.author.via === "peer"),
    new Set(pending.map((r) => decisionKeyOf(r.turn_id, r.request_id))),
    seenRequests.current.map,
    snap?.turns[snap.turns.length - 1]?.turn_id,
  );
  const raceLine =
    !readOnly && sendNames.key === actionKey && !row?.mission ? ownerRaceLine(sendNames.names) : null;
  const operatorIds = new Map(operatorTurns(snap).map((t) => [t.turn_id, t.text ?? ""] as const));
  const pendingAnswerIds = new Set(
    pending.filter((r) => questionAnswerMode(r) === "message").flatMap((r) => questionAnswerIds(r)),
  );
  const renderTurn = (t: StructuredTurn, beforeReply?: ReactNode) => (
    <TurnView
      key={t.turn_id}
      beforeReply={beforeReply}
      turn={t}
      folder={snap?.cwd}
      agent={agent}
      // A background task's request has its own queue (below), even when its turn id names a turn
      // on screen: one card and one count per request (#2668).
      requests={pending.filter((r) => r.turn_id === t.turn_id && !r.background_task)}
      deciding={deciding}
      readOnly={readOnly}
      approvalsDisabled={permissionPending}
      onDecide={(r, c, g, a) => void decide(r, c, g, a)}
      answerMessages={answerMessages}
      answeredQuestions={operatorIds}
      onAnswerAsMessage={(r, text, retry) => void answerAsMessage(r, text, retry)}
      onInterrupt={(tid) => void interrupt(tid)}
      interrupting={interrupting || stoppingNow === t.turn_id}
      onSendNow={(tid) => void sendNow(tid)}
      sendNowMode={sendNowTarget(snap)?.mode}
      sendingNow={sendingNow === t.turn_id}
      queuePosition={positions.get(t.turn_id)}
      cutOff={cutBySendNow(snap, t)}
      waiting={t.turn_id === snap?.active_turn && waitingBehindOwnTurn(snap)}
      sendNowDisabled={permissionPending || !!sendingNow || !!recoveringSendNow || operatorTurns(snap).some((q) => q.state === "queued" && q.delivery === "interrupting")}
      alwaysSendNow={alwaysSendNow}
      onAlwaysSendNow={turnOnAlwaysSendNow}
      onRemove={(tid) => void removeQueued(tid)}
      removing={removing === t.turn_id}
      // A question's queued answer is settled by Stop the question, not removed: removing it
      // would leave the question pending with its answer gone.
      canRemove={!!snap?.native?.withdraw && !pendingAnswerIds.has(t.turn_id)}
      question={questionFor(t)}
      signinAgent={signinAgent}
      signinKey={key}
      hideOperator={!!focusTurn}
      readers={snap?.reads?.people}
      moreReaders={snap?.reads?.more}
      notSent={t.not_sent && (
        <NotSentRow
          turn={t}
          choice={notSentState(
            t,
            outbox.find((e) => e.request.id === t.not_sent?.retry)?.phase ?? null,
            notSentDiscarded(key, t.turn_id),
          )}
          readOnly={readOnly}
          probe={(stored) => api.uploadBlob(stored)}
          onSendAgain={(files) => sendAgain(t, files)}
          onDiscard={() => discardNotSent_(t.turn_id)}
        />
      )}
    />
  );
  if (focusTurn) {
    const hosted = !!hostDock;
    const dockReg = hostDock ?? ownDock;
    const dockAt = hosted ? hostDockTarget : questionDock;
    // A message a room (or any host) sent is the operator's turn; an agent's own turn is not shown here.
    const focused = operatorTurns(snap).find((t) => t.turn_id === focusTurn);
    return (
      <div
        ref={bindPane}
        className={styles.embed}
        data-testid="structured-embed"
        data-turn={focusTurn}
        onKeyDown={onPaneKey}
      >
        <DecisionDock.Provider value={dockReg}><QuestionDockTarget.Provider value={dockAt}>
          {focused && renderTurn(focused)}
          {/* Only a background task THIS turn started asks here; another turn's request stays
              in the session, where its own turn is in view (Hermes on #2574). */}
          {focused && pending.some((r) => r.background_task && r.turn_id === focusTurn) && (
            <div className={styles.backgroundRequests} data-testid="structured-background-requests">
              <RequestQueue
                label={queueLabel(pending.filter((r) => r.background_task && r.turn_id === focusTurn), agent, brand.name, true)}
                dockKey={`background:${actionKey}`}
                requests={pending.filter((r) => r.background_task && r.turn_id === focusTurn)}
                render={(r) => (
                  <BackgroundRequest
                    key={requestKey(r)}
                    req={r}
                    folder={snap?.cwd}
                    agent={agent}
                    deciding={deciding[requestKey(r)] ?? null}
                    readOnly={readOnly || permissionPending}
                    onDecide={(q, c) => void decide(q, c)}
                  />
                )}
              />
            </div>
          )}
        </QuestionDockTarget.Provider></DecisionDock.Provider>
        {!hosted && <QuestionDock dock={ownDock} dockRef={setQuestionDock} />}
        <BackgroundStrip
          snap={snap}
          onStop={readOnly ? undefined : () => void stop()}
          onStopEverything={readOnly ? undefined : stopEverything}
          sendNow={sendNowInStrip
            ? { state: sendNowState as "would_stop_background" | "unknown", sentence: sendNowSentence }
            : undefined}
        />
        {stopChoiceView}
        {stopConfirm?.key === key && (
          <StopConfirmDialog
            key={`${stopConfirm.inventory.worker}:${stopConfirm.inventory.digest ?? "everything"}`}
            inventory={stopConfirm.inventory}
            previous={stopConfirm.previous}
            busy={stopping}
            onKeep={() => {
              resumeAfterStop.current = null;
              setStopConfirm(null);
            }}
            onStop={(everything) => void stop(stopConfirm.inventory, everything)}
            resuming={!!resumeAfterStop.current}
          />
        )}
        {sendNowHint}
        {(sendError || actionError) && (
          <p className={chat.sendError} role="alert" data-testid="structured-error">
            {said(t, sendError ?? actionError)}
          </p>
        )}
      </div>
    );
  }
  return (
    <div
      ref={bindPane}
      className={`${chat.pane} ${styles.pane}`}
      data-testid="structured-pane"
      onKeyDown={onPaneKey}
      style={railOpen && railMode === "dock" ? { paddingRight: railWidth } : undefined}
    >
      {header}
      {/* Who this session is shared with, and whether that operator is looking (#2062). */}
      {!readOnly && (
        <ShareStrip
          sessionKey={actionKey}
          sharesOpen={sharePeer.open}
          anchor={paneNode}
          onOpenShare={(trigger) => setSharePeer({ open: true, trigger })}
          onGrants={onPeerGrants}
        />
      )}
      {overlays}
      {snap?.permission_change?.state === "stopping" && !enablingPermissions && (
        <div className={styles.banner} role="status">
          <p>
            {t("structured.permissions.stopping")}
          </p>
          {!readOnly && (
            <button
              type="button"
              className={chat.send}
              onClick={(e) => setPermissionsOpen({ trigger: e.currentTarget })}
            >
              {t("structured.permissions.retryEnabling")}
            </button>
          )}
        </div>
      )}
      {snap?.pending_start && (
        <div
          className={`${styles.banner} ${startFailure && startAttempt?.phase !== "unknown" ? styles.failBanner : ""}`}
          role="status"
          data-testid="structured-pending-start"
        >
          {startAttempt?.phase === "unknown" ? (
            <p data-testid="structured-start-unknown">
              {t("structured.start.unknown", { product: brand.name })}
            </p>
          ) : startFailure && startAttempt?.phase !== "sending" ? (
            <p data-testid="structured-start-failed">
              <b>{t("structured.start.couldNotStart")}</b> {startFailure}
            </p>
          ) : (
            <p>
              {snap.start_incomplete
                ? t("structured.start.incomplete")
                : t("structured.start.pending")}
            </p>
          )}
          {startAttempt?.phase === "unknown" && (
            <button
              type="button"
              className={`${chat.ghost} ${styles.inline}`}
              disabled={checking || starting || stopping}
              onClick={() => void checkStart()}
            >
              {t("structured.start.checkAgain")}
            </button>
          )}
          <button
            type="button"
            className={chat.send}
            disabled={starting || stopping || startAttempt?.phase === "sending"}
            onClick={() => void startPending()}
          >
            {startFailure || startAttempt?.phase === "unknown"
              ? t("structured.start.again")
              : t("structured.start.skipsPrompts")}
          </button>
          <button
            type="button"
            className={`${chat.ghost} ${styles.inline}`}
            disabled={starting || stopping}
            onClick={() => void stop()}
          >
            {t("structured.start.discard")}
          </button>
        </div>
      )}
      {createFailed && (
        <div
          className={`${styles.banner} ${styles.failBanner}`}
          role="status"
          data-testid="structured-create-failed"
        >
          <p>
            <b>{t("structured.start.couldNotStart")}</b> {startFailure}
          </p>
          <button
            type="button"
            className={chat.send}
            onClick={newSessionLikeThis}
            disabled={rowPending}
            title={rowPending ? t("structured.start.readingProject") : undefined}
          >
            {t("structured.start.newSession")}
          </button>
          <button
            type="button"
            className={`${chat.ghost} ${styles.inline}`}
            disabled={stopping}
            onClick={() => void stop()}
          >
            {t("structured.start.discard")}
          </button>
        </div>
      )}
      {snap?.start_discarded && (
        <p className={styles.banner} role="status" data-testid="structured-start-discarded">
          {t("structured.start.discarded")}
        </p>
      )}
      {snap?.start_expired && (
        <p className={styles.banner} role="status" data-testid="structured-start-expired">
          {t("structured.start.expired")}
        </p>
      )}
      {/* A map window hides this pane's head behind its own chrome (#1109), and that chrome
          carries no permission mode: say it here, always visible, so a session that never asks
          is never mistaken for one that does (#1339, Hermes 5948). */}
      {host.suppressHead && snap?.bypass && (
        <p
          className={`${styles.banner} ${styles.skipBanner}`}
          role="status"
          data-testid="structured-bypass-banner"
        >
          {rich(t("structured.bypassBanner"), [(s) => <b>{s}</b>])}
        </p>
      )}
      {/* Near its memory limit (#1643): the live generation's own reading, fresh and pinned
          (the server sends nothing stale), with the way to raise the limit. */}
      {memory && (
        <div
          className={`${styles.banner} ${styles.memBanner} ${
            memory.level === "critical" ? styles.memCritical : styles.memHigh
          }`}
          role="status"
          data-testid="structured-memory"
          data-level={memory.level}
          data-scope={memory.scope ?? "session"}
        >
          <p>
            <b>{memory.level === "critical" ? t("structured.memory.critical") : t("structured.memory.high")}</b>{" "}
            {memorySentence(memory)}
          </p>
          {ownLimitHelps(memory) && (
            <button
              type="button"
              className={`${chat.ghost} ${styles.inline}`}
              onClick={() => navigate(settingsPath("resources"))}
            >
              {t("structured.memory.resourceLimits")}
            </button>
          )}
        </div>
      )}
      {clientReadOnly && (
        <p
          className={styles.banner}
          role="status"
          data-testid="structured-read-only"
        >
          {t("structured.readOnly", { reason: snap?.read_only ?? "" })}
        </p>
      )}
      {/* The conversation area: the log, and the uplink veil over it (a sibling, so the veil's
          heading is never inside the log's own live region or its busy state). */}
      <DecisionDock.Provider value={ownDock}><QuestionDockTarget.Provider value={questionDock}>
      <RecordFrom.Provider value={startedFrom.get(actionKey)}>
      <PeerRaceLine.Provider value={raceLine}>
      <ArrivalContext.Provider value={{ has: arrived.has, primed: painted.current }}>
      <OperatorAvatar.Provider value={operatorAvatar}>
      <ReplyShareCtx.Provider value={openReplyShare}>
      <div className={styles.logArea}>
        <div
          className={chat.log}
          ref={logRef}
          aria-live="polite"
          aria-busy={veilUp ? true : undefined}
          data-testid="api-log"
          {...logLook}
          {...earlier.handlers}
        >
          {snap && turns.length === 0 && (
            <div className={chat.center} data-testid="structured-empty">
              {launchStarting && (
                <div className={styles.starting} role="status" data-testid="structured-starting">
                  <p>
                    {rich(t("structured.starting", protect({ agent })), [(s) => <span>{s}</span>])}
                  </p>
                  <div className={styles.startingBar} aria-hidden="true" />
                </div>
              )}
              <section className={styles.info} aria-label={t("structured.info.aria")}>
                <p className={styles.infoTag}>{t("structured.info.tag", { agent })}</p>
                <dl className={styles.infoFacts}>
                  <div>
                    <dt>{t("structured.info.agent")}</dt>
                    <dd>{agent}</dd>
                  </div>
                  <div>
                    <dt>{t("structured.info.client")}</dt>
                    <dd>{engineLabel(engine)}</dd>
                  </div>
                  <div>
                    <dt>{t("structured.info.model")}</dt>
                    <dd data-testid="structured-model">
                      {/* One inline run: `dd` is a flex row, which would gap every fragment. */}
                      <span>
                        {running.model ? (
                          <>
                            {running.model} · {running.effort}
                            {running.agentDefault && (
                              <span className={styles.infoMuted}> · {t("structured.info.agentDefault")}</span>
                            )}
                          </>
                        ) : (
                          t("structured.info.agentDefault")
                        )}
                      </span>
                    </dd>
                  </div>
                  <div>
                    <dt>{t("structured.info.folder")}</dt>
                    <dd>
                      <code title={snap.cwd}>{snap.cwd}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>{t("structured.info.worker")}</dt>
                    <dd data-testid="structured-worker" role={veil ? undefined : "status"}>
                      <span className={`${styles.led} ${workerChip.cls}`} aria-hidden="true" />
                      {workerChip.text}
                    </dd>
                  </div>
                </dl>
              </section>
            </div>
          )}
          <HistoryTop status={earlier.status} onRetry={earlier.retry} />
          <WorkerEnds ends={endsAfter.get(null)} />
          {!!snap?.oom_kills_start && <OomNotice count={snap.oom_kills_start} between />}
          {conversation.map((group) => {
            const { turn, additions } = group;
            // Session-level OOM kills after this group, before the next turn (#1732).
            const oomAfter = [turn, ...additions].reduce((n, x) => n + (x.oom_kills_after ?? 0), 0);
            return (
              <Fragment key={turn.turn_id}>
                {turn.turn_id === seam && (
                  <p className={styles.historySeam} data-history-row="" data-testid="api-history-seam">
                    {earlier.catchingUp ? t("structured.history.catchingUp") : t("structured.history.seam")}
                  </p>
                )}
                {isAgentTurn(turn) ? (
                  <AgentTurnView
                    beforeReply={additions.map((added) => renderTurn(added))}
                    turn={turn}
                    agent={agent}
                    interruptible={ownTurnInterruptible(snap, turn)}
                    ahead={waitingBehindOwnTurn(snap)}
                    readOnly={readOnly}
                    live={!!snap?.native?.worker}
                    stopping={interrupting || stoppingNow === turn.turn_id}
                    onInterrupt={(tid) => void interrupt(tid)}
                    question={questionFor(turn)}
                  />
                ) : renderTurn(turn, additions.map((added) => renderTurn(added)))}
                {/* Ends anchored to the group's turn OR a nested addition (a delivered steer): after
                    the group, as the server placed them after that turn (#1724, Hermes). */}
                <WorkerEnds ends={[turn, ...additions].flatMap((x) => endsAfter.get(x.turn_id) ?? [])} />
                {oomAfter > 0 && <OomNotice count={oomAfter} between />}
              </Fragment>
            );
          })}
          {pending.some((r) => r.background_task) && (
            <div className={styles.backgroundRequests} data-testid="structured-background-requests">
              <RequestQueue
                label={queueLabel(pending.filter((r) => r.background_task), agent, brand.name, true)}
                dockKey={`background:${actionKey}`}
                requests={pending.filter((r) => r.background_task)}
                render={(r) => (
                  <BackgroundRequest
                    key={requestKey(r)}
                    req={r}
                    folder={snap?.cwd}
                    agent={agent}
                    deciding={deciding[requestKey(r)] ?? null}
                    readOnly={readOnly || permissionPending}
                    onDecide={(q, c) => void decide(q, c)}
                  />
                )}
              />
            </div>
          )}
          <OutboxBlock
            arrive
            entries={outbox}
            agent={agent}
            headHold={
              archived
                ? t("structured.hold.archived")
                : readOnly
                  ? t("structured.hold.readOnly")
                  : permissionPending
                    ? t("structured.hold.permission")
                    : null
            }
            editBlocked={composerHolds}
            onRetry={retryEntry}
            onEdit={editEntry}
            onDrop={dropEntry}
            onSendAgain={sendAgainEntry}
            onRemedy={readOnly ? undefined : remedyEntry}
            remedyWarning={remedyWarning(snap?.native?.stop_inventory)}
            onHandOff={isAgent(engine) && !placeholder
              ? (trigger) => setHandoff({ open: true, trigger })
              : undefined}
          />
          {recoveringSendNow && (
            <div className={styles.queued} data-testid="structured-send-now-recovery">
              <div className={styles.queueRow}>
                <span role="alert">{t("structured.sendNowRecovery.unknown")}</span>
                <button type="button" className={styles.sendNow} disabled={!!sendingNow}
                  onClick={() => void sendNow(recoveringSendNow.queuedTurnId)}>
                  {sendingNow ? t("structured.sendNowRecovery.checking") : t("structured.sendNowRecovery.retry")}
                </button>
              </div>
              <p className={styles.queueHint}>{t("structured.sendNowRecovery.hint")}</p>
            </div>
          )}
          {reconnecting && snap && !startQuiet && (
            <p className={chat.notice} data-testid="structured-reconnecting">
              {t("structured.connectionLost", { product: brand.name, cursor: String(snap.event_cursor) })}
            </p>
          )}
        </div>
        {/* Reading above while new content arrives (#1727): one plate over the log's foot (no
            layout shift), a 44 px target, the count in rows — never text flushes. */}
        {follow.away && (follow.rows > 0 || follow.grew) && (!veil || veilCompact) && (
          <button
            ref={jumpRef}
            type="button"
            className={styles.jump}
            onClick={jumpToLatest}
            data-testid="structured-jump"
            aria-label={follow.rows
              ? t("structured.jump.ariaNew", { n: String(follow.rows) })
              : t("structured.jump.label")}
          >
            <ArrowDown size={14} aria-hidden />
            <span>{t("structured.jump.label")}</span>
            {follow.rows > 0 && (
              <span className={styles.jumpCount}>· {t("structured.jump.count", { n: String(follow.rows) })}</span>
            )}
          </button>
        )}
        {veil && <TermUplinkVeil veil={veil} title={row?.title} input="outbox" compact={veilCompact} />}
      </div>
      </ReplyShareCtx.Provider>
      </OperatorAvatar.Provider>
      </ArrivalContext.Provider>
      </PeerRaceLine.Provider>
      </RecordFrom.Provider>
      </QuestionDockTarget.Provider></DecisionDock.Provider>
      {/* Every open decision, pinned between the log and the composer (#2234, #2668). */}
      <QuestionDock dock={ownDock} dockRef={setQuestionDock} />
      {/* "Call me back" waiting on this session (#2341 §4), where the background strip sits. */}
      {!readOnly && <CallbackBanner sessionKey={actionKey} />}
      {/* Live background jobs (#1726): one line glued above the composer, never in the log. */}
      <BackgroundStrip
        snap={snap}
        onStop={readOnly ? undefined : () => void stop()}
        onStopEverything={readOnly ? undefined : stopEverything}
        sendNow={sendNowInStrip
          ? { state: sendNowState as "would_stop_background" | "unknown", sentence: sendNowSentence }
          : undefined}
      />
      {stopChoiceView}
      {stopConfirm?.key === key && (
        <StopConfirmDialog
          // A refreshed list is a new question: remounting puts focus back on Keep running.
          key={`${stopConfirm.inventory.worker}:${stopConfirm.inventory.digest ?? "everything"}`}
          inventory={stopConfirm.inventory}
          previous={stopConfirm.previous}
          busy={stopping}
          onKeep={() => {
            resumeAfterStop.current = null;
            setStopConfirm(null);
          }}
          onStop={(everything) => void stop(stopConfirm.inventory, everything)}
          resuming={!!resumeAfterStop.current}
        />
      )}
      {sendNowHint}
      {(sendError || actionError) && (
        <p className={chat.sendError} role="alert" data-testid="structured-error">
          {said(t, sendError ?? actionError)}
        </p>
      )}
      {/* A request a paired instance answered (#2062): the answer and its stored author. */}
      {!readOnly && peerAnswered.length > 0 && (
        <section className={together.zone} aria-label={t("structured.peerAnswered")} data-testid="owner-decisions">
          {peerAnswered.map((d) => (
            <SettledDecisionCard
              key={d.key}
              decision={d}
              seen={seenRequests.current.map.get(d.key)}
              side="owner"
              owner=""
              lost={seenRequests.current.tried.has(d.key)}
            />
          ))}
        </section>
      )}
      {/* What a paired instance suggests (#2061): above the composer, each one the operator's own
          decision. Not part of the conversation and not shown to the agent until approved. */}
      {!readOnly && <PeerSuggestions sessionKey={actionKey} sharesOpen={sharePeer.open} />}
      {/* Who drives it (#2397): what typing does, and Hand back to HQ. */}
      {!readOnly && !archived && (
        <DriverBar
          sessionKey={actionKey}
          driver={snap?.driver}
          room={row?.room}
          onChanged={() => void load()}
        />
      )}
      {/* The terminal session's composer (#1348): Compose.module.css itself, so the two cannot
          drift — pills, the text box, then ONE row of chips, the push-to-talk chip and Send.
          Archived (#2064): the ARCHIVED strip takes its place; the draft is kept for the composer
          that comes back once the row reads active. */}
      {archived ? (
        <ArchivedStrip
          pane="api"
          state={arch.state}
          onUnarchive={() => void arch.unarchive()}
        />
      ) : (
        <form
          className={compose.compose}
          aria-label={t("structured.composer.aria")}
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <div className={compose.fields}>
            {attachments.length > 0 && (
              <div
                className={compose.pills}
                aria-label={t("structured.composer.attachments")}
                role="list"
              >
                {attachments.map((a) => (
                  <span
                    key={a.stored}
                    className={compose.pill}
                    title={a.name}
                    role="listitem"
                    data-testid="structured-attachment"
                  >
                    <span className={compose.pn}>{a.name}</span>
                    <button
                      type="button"
                      aria-label={t("structured.composer.removeAttachment", { name: a.name })}
                      disabled={busy}
                      onClick={() => removeAttachment(a.stored)}
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
            )}
            <textarea
              ref={taRef}
              className={compose.textarea}
              aria-label={t("structured.composer.messageAria", { agent })}
              placeholder={
                readOnly
                  ? t("structured.composer.readOnly")
                  : createFailed
                    ? t("structured.composer.didNotStart")
                    : snap?.start_discarded
                      ? t("structured.composer.discarded")
                      : notStarted
                        ? t("structured.composer.startFirst")
                        : snap?.driver?.who === "hq"
                          ? t("structured.composer.hqDriving", { agent })
                          : active &&
                            alwaysSendNow &&
                            sendNowTarget(snap) &&
                            snap?.native?.send_now_state ===
                              "would_stop_background"
                          ? t("structured.composer.queuesBehind", { agent })
                          : active && alwaysSendNow && sendNowTarget(snap)
                            ? sendNowTarget(snap)?.mode === "steer"
                              ? t("structured.composer.sendsNowSteer", { agent })
                              : t("structured.composer.sendsNowInterrupt", { agent })
                            : active
                              ? t("structured.composer.sendsAfter", { agent })
                              : t("structured.composer.idle", { agent })
              }
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={onKey}
              onPaste={onPaste}
              readOnly={busy}
              rows={2}
              disabled={
                readOnly || notStarted || createFailed || permissionPending
              }
            />
          </div>
          <div className={`${compose.row} ${styles.composeRow}`}>
            <div className={styles.composeTools}>
              <KeyBar actions={keyActions} />
              {!readOnly && (alwaysSendNow || snap?.native?.send_now) && (
                <button
                  type="button"
                  className={styles.alwaysChip}
                  aria-pressed={alwaysSendNow}
                  title={
                    alwaysSendNow
                      ? t("structured.composer.alwaysOnTitle")
                      : snap?.native?.send_now === "steer"
                        ? t("structured.composer.alwaysSteerTitle")
                        : t("structured.composer.alwaysInterruptTitle")
                  }
                  onClick={() => setAlwaysSendNow(!alwaysSendNow)}
                  data-testid="structured-always-send-now"
                >
                  <Zap size={14} aria-hidden />
                  <span className={styles.alwaysLabel}>{t("structured.queued.alwaysSendNow")}</span>
                </button>
              )}
            </div>
            <span
              className={`${compose.spacer} ${styles.composeNote}`}
              role="status"
            >
              {said(t, dictNote) ||
                (launchStarting && !readOnly
                  ? t("structured.composer.typeNow")
                  : "")}
            </span>
            {!readOnly && snap && dictSupported && (
              <button
                type="button"
                ref={micBtnRef}
                className={`${styles.micGlyph} ${
                  dictListening
                    ? `${compose.mic} ${compose.micOn}`
                    : dictFinalizing
                      ? `${compose.mic} ${compose.micFinalizing}`
                      : compose.mic
                }`}
                aria-label={
                  dictListening
                    ? t("structured.mic.stop")
                    : dictFinalizing
                      ? t("structured.mic.finishing")
                      : t("structured.mic.start")
                }
                aria-pressed={dictListening}
                aria-disabled={dictFinalizing || busy || notStarted}
                title={
                  dictListening
                    ? t("structured.mic.stopTitle")
                    : dictFinalizing
                      ? t("structured.mic.finishingTitle")
                      : t("structured.mic.startTitle")
                }
                disabled={busy || notStarted}
                {...micHandlers}
              >
                {/* #2341 S1: the mic is a glyph (hold to dictate, unchanged); Call speaks. */}
                <Mic size={16} aria-hidden />
              </button>
            )}
            {!readOnly && snap && (
              <SessionCallButton
                sessionKey={actionKey}
                title={row?.title ?? ""}
                className={styles.callBtn}
                onClassName={styles.callOn}
                labelClassName={styles.actionLabel}
                disabled={notStarted || createFailed}
              />
            )}
            <button
              type="submit"
              className={`${compose.send} shine`}
              title={t("structured.composer.sendTitle")}
              disabled={
                readOnly ||
                notStarted ||
                createFailed ||
                launchStarting ||
                permissionPending ||
                busy ||
                uploading ||
                !snap ||
                (!draft.trim() && attachments.length === 0)
              }
              data-testid="structured-send"
            >
              <Send size={15} aria-hidden />
              <span className={styles.actionLabel}>
                {uploading
                  ? t("structured.composer.uploading")
                  : launchStarting
                    ? t("structured.composer.starting")
                    : t("structured.composer.send")}
              </span>
            </button>
          </div>
          {(snap?.files || snap?.images) && !readOnly && (
            <input
              ref={fileRef}
              type="file"
              accept={
                snap.files
                  ? undefined
                  : "image/png,image/jpeg,image/gif,image/webp"
              }
              multiple
              hidden
              data-testid="structured-file-input"
              onChange={(e) => void attach(Array.from(e.target.files ?? []))}
            />
          )}
        </form>
      )}
      {historyOpen && (
        <SentMessagesModal
          entries={history}
          currentSession={key}
          onRestore={restoreSent}
          onClose={() => setHistoryOpen(null)}
          returnFocusTo={historyOpen}
        />
      )}
      {templatesOpen && (
        <TemplatePickerModal
          onInsert={insertTemplate}
          insertLabel={t("structured.composer.insertLabel")}
          insertTarget="message"
          onClose={() => setTemplatesOpen(null)}
          returnFocusTo={templatesOpen}
        />
      )}
      {/* The Properties rail (#1726, #2567), after the composer in the tab order. */}
      {railOpen && (
        <ApiRail
          snap={snap}
          mode={railMode}
          width={railWidth}
          tab={railTab}
          onTab={setRailTab}
          onClose={closeRail}
          session={
            <PropertiesSession
              sessionKey={actionKey}
              engine={engine}
              agent={agent}
              loginAgent={signinAgent}
              title={row?.title ?? agent}
              row={row}
              snap={snap}
              running={running}
              worker={workerChip}
              onSwitched={() => void load()}
            />
          }
        />
      )}
    </div>
  );
}
