/** ASK — HQ's conversation, streamed (#878, #1171; durable since #1443). Since
 * #1294 it lives in the right-hand sidebar (`AskSidebar`) that the corner icon opens on every route;
 * before that it was a page under Dashboard (#1058, #1171).
 *
 * It used to be the second mode of the mission composer, behind a `NEW MISSION | ASK` segmented
 * control on the mission landing. That put a question about *sessions* behind a section about
 * *missions*, and made it unlinkable: there was no URL that opened it. The transport, the payload,
 * the answer shape and the match rows are unchanged by that move — only where it lives.
 *
 * **The conversation is durable (#1443).** Each one is kept on the server (`/api/ask/*`), and a
 * turn is the SERVER's: it runs as a task there, so closing the panel, navigating, reloading or a
 * dropped connection never cancels it. A stream that ends early is a statement about the
 * connection, so the console reads the conversation again and, while that turn is still
 * `pending`, polls until it settles. The panel opens on an EMPTY thread whose conversation is
 * created on its first question; the head's switcher (`AskSwitcher`) opens a kept one, and New
 * conversation returns to an empty thread. Delete removes the conversation on screen, after a
 * confirm (the server refuses while it is still answering or a session from it is starting);
 * otherwise retention (30 days, 50 conversations) is the server's. (The transient
 * `/api/pulse/ask[/stream]` seam was retired in #2179.)
 *
 * Every late result is checked against the conversation it belongs to (`cidRef`), so an answer
 * for a conversation the operator has switched away from never lands in the one on screen. `live`
 * is hygiene — it keeps a late callback from setting state on a dead component — and it must be
 * set on the EFFECT RUN, not only cleared on cleanup: StrictMode runs an effect, cleans it up and
 * runs it again on the SAME fiber, and `useRef(true)` initialises once.
 *
 * **Missions are answers too (#1069).** The server may name missions beside sessions; they arrive as
 * `mission_matches` and render as their own group above the sessions, each opening the mission
 * through `missionLink` — the one deep link the console shape-checks.
 *
 * **A matched session opens two ways.** "Open" is the full-screen route, as before. "Open in map"
 * asks the map's window workspace for a floating window and goes to the map — the same request
 * the sidebar row and "To map" make (`requestOpen`, #936) — and an answer naming several sessions
 * offers "Open all in map". The drain hands a refused request back to the full-screen route, which
 * is right for one window and loses the tail of a batch, so a batch is held to what the map is
 * KNOWN to admit: no more windows than the cap still has room for (`room`, which counts a stored
 * layout not yet restored), and only once a map measurement said it can host at all (`hostable`
 * true — "never measured" is enough for one window, whose refusal has a home, not for several).
 * Window mode is offered only where it exists — never on a phone, never once the map has measured
 * too small to host one.
 *
 * **It is laid out like the mission thread, because it IS the same kind of surface (#1069).** A chat
 * column: a scrolling thread that grows UP from a composer docked on the bottom edge
 * (`.threadCol` / `.pane` / `.paneAtBottom` / `.composerDock`, the #942 layout), each question and
 * answer an `article` named for its speaker ("You" / "Answer", the mission thread's `MessageRow`
 * words). Before the first question the thread is empty, so a short greeting sits centred in it;
 * it gives way to the conversation, the way a chat does.
 *
 * **Its chrome is the switcher, a way to start over and a way to close (#1171, #1294, #1443).** The
 * head carries the conversation switcher, New conversation and the sidebar's ✕ — nothing else. NEEDS YOU still reaches the thread: an answer row for a session on that list
 * carries the marker and ⓘ.
 *
 * **The wait is shown (#1171).** The server streams the turn's steps — the model reading, the read
 * tool it is calling, which catalog a search covers and how many transcripts it checks — and the
 * pending turn names the step it is on under a moving scan bar. Text is revealed progressively —
 * instantly outside the Full motion mode (#1531).
 *
 * The composer box, the turn rows and the match rows are the console's own primitives
 * (`mission.module.css`) rather than a second copy of them — the same cross-directory import the
 * composer already made for the session pane's Send (`terminal/Compose.module.css`). One box, drawn
 * one way, wherever it appears.
 */
import { ChevronLeft, Info, Maximize2, Plus, Trash2, X } from "lucide-react";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";

import { Link, useNavigate } from "react-router-dom";

import { useScreen } from "../../app/screenControl";
import { showOf, type ScreenShow } from "../../app/screenDirective";
import { MAP_PATH, useMapWindows } from "../../app/workspaceWindows";
import { ACTION_RESOLVED_EVENT, announceActionResolved } from "../../lib/actionEvents";
import { ApiError, api } from "../../lib/api";
import { blockMarkup } from "../../lib/blockMarkup";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { useIsMobile } from "../../lib/useIsMobile";
import { missionLink } from "../../lib/missionLink";
import { settingsPath } from "../../routes/settingsTabs";
import type {
  AskAttachment,
  AskBatchReport,
  AskConversationTurn,
  AskInitiativeRef,
  AskFollow,
  AskOperationDecision,
  AskCommandDecision,
  AskMessageDecision,
  AskProposalCard,
  AskQuestionCard,
  AskSessionDecision,
  AskCreateCard,
  AskStepList,
  AskSubagent,
  AskStoredMatch,
  AskStoredMissionMatch,
  AskTurnEvent,
  AskUpdate,
} from "../../types/api";

import styles from "../pulse/mission.module.css";
import {
  CommandCard,
  FollowingBlock,
  MessageCard,
  NudgeCard,
  OperationCard,
  QuestionCard,
  SessionCard,
} from "./AskCards";
import { askAgainText, foldable, foldTally, specialistWatch } from "./specialistRows";
import { AttachmentList } from "./AskAttachments";
import { ASK_SEEN_EVENT, followRows } from "./askUpdates";
import { AskComposer } from "./AskComposer";
import { BatchReport } from "./BatchReport";
import { openQuestion, reportPlaces } from "./askReports";
import { HqHints } from "./HqHints";
import { ASK_DRAWER_MQ, useAskPanel } from "./askPanel";
import { mapBatch, matchRoute, matchSeed } from "./askMatches";
import a from "./AskConsole.module.css";
import type { AskStep } from "./askStep";
import { ConfirmDialog } from "../templates/ConfirmDialog";
import { AskSwitcher } from "./AskSwitcher";
import {
  conversationRemoved,
  pageEpochNow,
  refreshConversations,
  useAskConversations,
} from "./askConversationsStore";
import { AskProcess } from "./AskProcess";
import { AskShown } from "./AskShown";
import { StepList, StepsMoved } from "./StepList";
import {
  afterFailure,
  emptySlot,
  provenUnasked,
  stillUncertain,
  turnIdFor,
  type CreateAttempt,
} from "./createCard";
import { SubagentGroup } from "./SubagentGroup";
import { useLiveSubagents } from "./useLiveSubagents";
import { surfaceOver } from "./escOwner";
import {
  applyProcessEvent,
  EMPTY_PROCESS,
  processFromServer,
  startedProcess,
  type AskProcessState,
} from "./askProcess";
import {
  queueLabel,
  queueLine,
  queueOffer,
  queueStateOf,
  seenIsOwed,
  shownThrough as shownThroughOf,
  type AskQueueState,
} from "./askQueue";
import { contactById, EMPTY_ROSTER, type HqRoster } from "../hq/contacts";
import { useHqRoster } from "../hq/hqRoster";
import { announceHqTasks } from "../hq/tasks/hqTasksStore";
import { HqTasksStrip } from "../hq/tasks/HqTasksStrip";
import { HqPortrait } from "../hq/HqPortrait";
import { useHqContact } from "../hq/useHqContact";
import { RevealText } from "./RevealText";
import { MESSENGER, messengerOf } from "./messenger";
import { CallButton } from "../call/CallButton";
import { ASK_OPEN_CONVERSATION_EVENT, takeAskConversation } from "../call/callContext";

/** The line above a turn's folded specialist cards (#1938): how many wait, how many are decided. */
function FoldTally({ proposals }: { proposals: AskProposalCard[] }) {
  const t = useT();
  const n = foldTally(proposals);
  return (
    <p className={a.foldTally} data-testid="ask-specialist-tally">
      {rich(
        t("hqConsole.fold.tally", protect({ waiting: String(n.waiting), decided: String(n.decided) })),
        [(x) => <b>{x}</b>, (x) => <b>{x}</b>],
      )}
    </p>
  );
}

export interface AskTurn {
  /** The server's `turn_id`. */
  id: string;
  question: string;
  answer: string | null;
  /** Why it failed: the server's words, or this page's own (kept, `said.ts`). */
  error: Said | null;
  /** The sessions the answer is ABOUT, each with the reason it matched. Without these an answer
   *  naming a session gives the operator no way to reach it. */
  matches: AskStoredMatch[];
  /** Sessions HQ only looked up for its own work: never rows, only titles for its steps. */
  lookedUp?: AskStoredMatch[];
  /** The missions the answer is about (#1069), each with why it matched. */
  missions: AskStoredMissionMatch[];
  /** The step the turn is on while it runs (#1171); `null` once it has settled. */
  step: AskStep | null;
  /** Still running on the server. */
  pending: boolean;
  /** What it is doing and what it did (#2076): its steps, the totals, the time. */
  process: AskProcessState;
  /** The operator stopped it before HQ answered; what it did is kept. */
  stopped: boolean;
  /** A Stop is in and the turn has not settled yet. */
  stopping?: boolean;
  /** Who answers it (#1525): a contact id, or "off" for plain HQ. */
  contact: string;
  /** Its answer arrived while this page watched — the only answer that writes itself out. One read
   *  back from the server is history and shows at once. */
  live?: boolean;
  /** The question this turn ended on, and what it proposed: nudges (#1443 Phase 2) and sessions
   *  to start (Phase 3a). */
  ask: AskQuestionCard | null;
  proposals: AskProposalCard[];
  /** When it was asked (server time), to place followed sessions' updates around it; `null` for
   *  a turn this page has not had back from the server yet. */
  at: number | null;
  /** Files shared with the question (#1707). */
  attachments: AskAttachment[];
  /** What the turn asked this screen to show (#2102): the stored requests, plus a live one the
   *  moment its event arrives. Rendered as lines; never executed from here. */
  shows: ScreenShow[];
  /** The server's continuation after a confirmed card (#1950): its question is the server's
   *  note, not the Commander's words, so it renders as a slim line, never a "You" bubble. */
  continuation?: boolean;
  /** #2739: the messenger the Commander wrote this question in, when not typed here. */
  from?: "telegram" | "matrix" | null;
  /** #2475: the step whose card the Commander asked for, when that began this turn. */
  createCard?: string | null;
  /** #2726: HQ started this turn itself from a standing instruction; its question is the
   *  server's note, so it renders as a slim line naming the trigger, never a "You" bubble. */
  startedBy?: AskInitiativeRef | null;
  /** #2103: it waits behind the running turn (`queued`), or never ran (`withdrawn`, `not_started`).
   *  Absent or null for a turn that runs or ran. */
  queue?: AskQueueState;
  /** When its outcome was written (server time); null until it settles. What "seen" is marked
   *  through: a question that is still queued or running acknowledges nothing. */
  settledAt?: number | null;
}

/** Why HQ started a turn itself (#2726), in fixed words: their catalog ids. */
const STARTED_BY: Record<string, string> = {
  schedule: "hqConsole.startedBy.schedule",
  session_finished: "hqConsole.startedBy.sessionFinished",
  session_needs_you: "hqConsole.startedBy.sessionNeedsYou",
  notification: "hqConsole.startedBy.notification",
  followup: "hqConsole.startedBy.followup",
  // #2738: HQ looking for ways to help.
  event: "hqConsole.startedBy.event",
  next_look: "hqConsole.startedBy.nextLook",
};

/** A failure in this page's own words, kept (`said.ts`) so it reads in the language active when
 *  it is shown. */
class SaidError extends Error {
  readonly said: Said;
  constructor(said: Said) {
    super(typeof said === "string" ? said : said.id);
    this.said = said;
  }
}

/** How often a turn this page is not streaming is read again until it settles. */
const POLL_MS = 2000;
/** How many times a settled turn holding a done draft-mission card is read again, POLL_MS apart,
 *  for HQ's continuation to appear (#1950). */
const CONTINUE_RECHECKS = 4;
/** How often one step-list state that owes HQ's continuation is read again (#2251), POLL_MS apart,
 *  for that turn to appear: bounded, as a continuation may not come (a Stop, a newer message). */
const STEPS_RECHECKS = 15;
/** How often a conversation with an undecided or in-flight card is read again, so a decision
 *  taken elsewhere (Needs you, another tab) or a proposal's expiry reaches the card. */
export const CARD_POLL_MS = 15_000;
/** How long a conversation keeps reading after one of its cards was decided, even with nothing
 *  live or followed: the follow that decision earns is written by the server's next follower pass,
 *  up to a minute later, and must still reach an open conversation (#1443 Phase 4). */
export const RECONCILE_MS = 180_000;
/** Projections that can still change on their own — including `unknown`, an unreadable ledger
 *  that recovers without anyone acting. */
const LIVE_PROJECTIONS = new Set([
  "actionable",
  "in_flight_revocable",
  "in_flight_locked",
  "unknown",
]);
/** A nudge's ledger outcomes that earn its conversation a follow (`ask_follow.NUDGE_FOLLOWS`). */
const NUDGE_FOLLOWS = new Set(["delivered", "indeterminate"]);
/** A session card's states that can still change: undecided, launching, or unreadable. */
const LIVE_SESSION_STATES = new Set(["pending", "deciding", "unknown"]);

function cardLive(p: AskProposalCard): boolean {
  if (p.kind === "session" || p.kind === "operation" || p.kind === "message" || p.kind === "command")
    return LIVE_SESSION_STATES.has(p.state);
  return LIVE_PROJECTIONS.has(p.projection);
}

function fromServer(t: AskConversationTurn): AskTurn {
  return {
    id: t.turn_id,
    question: t.question,
    answer: t.answer,
    error:
      t.status === "failed"
        ? t.detail || keep("hqConsole.error.failed")
        : null,
    // A session HQ looked up for itself is not what the answer is about: only the ones the
    // Commander asked it to find are rows (`hidden` is the server's word for the rest).
    matches: (t.matches ?? []).filter((m) => m.hidden !== true),
    lookedUp: (t.matches ?? []).filter((m) => m.hidden === true),
    missions: t.mission_matches ?? [],
    // A running turn read back (a reload, another device) is on the step the SERVER says.
    step: t.steps?.live ? { step: "tool", tool: t.steps.live.tool } : null,
    pending: t.status === "pending",
    process: processFromServer(t, Date.now()),
    stopped: t.status === "stopped",
    stopping: t.stopping === true,
    ask: t.ask ?? null,
    proposals: t.proposals ?? [],
    at: typeof t.asked_at === "number" ? t.asked_at : null,
    contact: t.contact ?? "off",
    attachments: t.attachments ?? [],
    shows: (t.shows ?? []).map(showOf).filter((s): s is ScreenShow => s !== null),
    continuation: t.via === "card",
    from: messengerOf(t.via),
    createCard: t.create_card ?? null,
    startedBy: t.via === "initiative" ? (t.initiative ?? null) : null,
    queue: queueStateOf(t.status),
    settledAt: typeof t.settled_at === "number" ? t.settled_at : null,
  };
}

/** An answer's speaker (#1525): the contact stored on ITS turn, so switching relabels only new
 *  answers. Off, a removed contact and a turn from before HQ read as plain HQ. */
/** A staged file's DELETE, retried until it lands — never silently given up (#1720 round 5).
 *
 *  The server's `discard` correctly declines (409) while a turn holds the conversation, and a
 *  turn can outlive any fixed attempt window. A capped retry that then returned void left the
 *  blob staged invisibly (quota stranded until the 24 h reap). So: keep trying while the page
 *  lives — fast at first, then slow — and count the file as PENDING CLEANUP the whole time so
 *  the composer can say so and the next upload knows the slot is not actually free.
 */
export type DiscardState = { pending: number };

async function discardWithRetry(
  cid: string,
  aid: string,
  onPending: (delta: number) => void,
): Promise<void> {
  onPending(1);
  try {
    for (let i = 0; i < 1000; i += 1) {
      try {
        await api.askDiscardAttachment(cid, aid);
        return;
      } catch (e) {
        // 409 is the server's last word (gone or already sent) — stop. Everything else is
        // RETRYABLE (#1720 round 11): 503 means the durable marker could not be written and
        // the file still counts, so the cleanup must stay pending and keep trying.
        if (e instanceof ApiError && e.status === 409) return;
        await new Promise((r) => setTimeout(r, i < 8 ? 2500 : 15000));
      }
    }
  } finally {
    onPending(-1);
  }
}

function speakerName(roster: HqRoster, id: string, t: (id: string) => string): string {
  return contactById(roster, id)?.name ?? t("hqConsole.answer.hq");
}

function AnswerHead({ contact }: { contact: string }) {
  const t = useT();
  const who = contactById(useHqRoster() ?? EMPTY_ROSTER, contact);
  return (
    <div className={`${styles.eventHead} ${a.label} ${a.speaker}`} data-testid="ask-speaker">
      {who?.poster ? (
        <img
          className={a.speakerPoster}
          src={who.poster}
          alt=""
          aria-hidden="true"
          width={24}
          height={32}
          draggable={false}
        />
      ) : null}
      {who ? who.name : t("hqConsole.answer.hq")}
    </div>
  );
}

/** Fold one streamed progress line into its turn. */
function applyEvent(turn: AskTurn, ev: AskTurnEvent): AskTurn {
  if (ev.type === "screen") {
    // The request shows under the turn at once (#2102); the executor's outcome words it.
    const show = showOf({ ...(ev.directive as object), title: ev.title ?? "" });
    return show && !turn.shows.some((s) => s.id === show.id)
      ? { ...turn, shows: [...turn.shows, show] }
      : turn;
  }
  if (ev.type !== "progress") return turn;
  const t = { ...turn, process: applyProcessEvent(turn.process, ev, Date.now()) };
  if (ev.step === "tool_done") return t; // the next line says what runs now
  if (ev.step === "classify") return { ...t, step: { step: "classify" } };
  if (ev.step === "catalog")
    return {
      ...t,
      step: {
        step: "catalog",
        sessions: ev.sessions,
        missions: ev.missions,
        hits: ev.hits,
        missionHits: ev.mission_hits,
      },
    };
  if (ev.step === "content") return { ...t, step: { step: "content", candidates: ev.candidates } };
  if (ev.step === "tool") return { ...t, step: { step: "tool", tool: ev.tool } };
  if (ev.step === "replan") return { ...t, step: { step: "replan", text: ev.text } };
  if (ev.step === "busy") return { ...t, step: { step: "busy", limit: ev.limit } };
  return { ...t, step: { step: "thinking", round: ev.round } };
}

/** The server's turns, plus any turn this page submitted that the server does not have yet (its
 *  conversation is still being created, or the read was taken before it was stored). */
function merge(server: AskTurn[], local: AskTurn[]): AskTurn[] {
  const known = new Set(server.map((t) => t.id));
  // A question this page has just queued (#2103) survives a read that does not have it yet.
  return [
    ...server,
    ...local.filter(
      (t) => !known.has(t.id) && (t.pending || t.queue === "queued") && !t.error,
    ),
  ];
}

interface Gate {
  promise: Promise<void>;
  settled: boolean;
  open: () => void;
}

/** A one-shot gate: `promise` resolves, and `settled` turns true, on the first `open()`. */
function gate(): Gate {
  let resolve!: () => void;
  const g: Gate = {
    promise: new Promise<void>((r) => (resolve = r)),
    settled: false,
    open: () => {
      g.settled = true;
      resolve();
    },
  };
  return g;
}

function newTurnId(): string {
  return crypto.randomUUID();
}

export function AskConsole({
  configured,
  needsYou,
  onDetails,
  onClose,
  closeRef,
  cardPollMs = CARD_POLL_MS,
  visible = true,
  reconcileMs = RECONCILE_MS,
  conversationId,
  onConversationChange,
  chrome = "sidebar",
  onOpenPage,
  onBack,
  seed = null,
  home,
  model,
}: {
  /** False when no AI endpoint is configured. Ask has no local fallback, so the control is
   *  disabled and says why. */
  configured: boolean;
  /** Sessions currently on the NEEDS YOU list: an answer row for one of them carries the marker
   *  and ⓘ, which opens the same details the list does (#1086). */
  needsYou?: Set<string>;
  onDetails?: (sessionId: string) => void;
  /** The sidebar's ✕ (#1294). */
  onClose?: () => void;
  /** The ✕ itself: the mobile drawer moves focus to it on open, as the bell's drawer does. */
  closeRef?: RefObject<HTMLButtonElement | null>;
  /** How often undecided cards are re-read; a test shortens it rather than faking the clock. */
  cardPollMs?: number;
  /** Whether the operator can see this console (the sidebar is open): only then is an update
   *  marked seen (#1443 Phase 4). */
  visible?: boolean;
  /** How long the read continues after a session starts; a test shortens it. */
  reconcileMs?: number;
  /** CONTROLLED SELECTION (#1776), optional. The HQ page passes the route's conversation (`null`
   *  = an empty thread) and owns the URL; the sidebar passes neither and keeps its own. */
  conversationId?: string | null;
  /** What the console did to its selection: `created` (the first send or file minted it),
   *  `opened` (a call's "Continue in text"), `deleted` (the one on screen was deleted), `missing`
   *  (the server has no such conversation: unknown, expired or deleted read the same). */
  onConversationChange?: (
    id: string | null,
    why: "created" | "opened" | "deleted" | "missing",
  ) => void;
  /** `page` (#1776): the HQ page's list owns switching and New conversation, so the head shows
   *  neither; `onBack` adds the phone's ‹ back to the list. */
  chrome?: "sidebar" | "page";
  /** The sidebar's Open as page (#1776): called with the conversation on screen (`null` = the
   *  empty thread). Disabled while the composer holds an unsent draft or a staged file. */
  onOpenPage?: (id: string | null) => void;
  onBack?: () => void;
  /** HOME (#2850), HQ's page only: how the EMPTY thread is laid out there. The greeting leads,
   *  the composer follows at a fixed distance from the top, and the rest goes under it, so a
   *  section that arrives late grows downwards and never moves the composer. The composer is the
   *  same mounted one in every layout: the first send only moves it to the bottom. */
  home?: {
    greeting: ReactNode;
    /** Between the composer and the suggestions. */
    needs: ReactNode;
    /** At the bottom of the page. */
    foot: ReactNode;
    /** HQ can't answer yet: shown in the composer's place (which stays mounted, hidden). */
    setup: ReactNode | null;
  };
  /** The model a typed question goes to, in the composer's foot (#2850), and where it is set. */
  model?: { name: string; to: string } | null;
  /** A message another screen hands to HQ (#2152): a draft mission's Plan with HQ (`mission`
   *  binds the conversation to that draft, checked by the server). Sent ONCE per `key`, as the
   *  first message of a new conversation, as soon as the empty thread can send. */
  seed?: { key: string; text: string; mission?: string } | null;
}) {
  const t = useT();
  const [turns, setTurns] = useState<AskTurn[]>([]);
  // #1443 Phase 4: followed sessions' updates, which sessions are followed, and unseen updates.
  const [updates, setUpdates] = useState<AskUpdate[]>([]);
  // #2727: one report card per batch of work HQ handed out; a batch still waiting to report.
  const [reports, setReports] = useState<AskBatchReport[]>([]);
  const [batchesOpen, setBatchesOpen] = useState(false);
  const [following, setFollowing] = useState<string[]>([]);
  // #2251: HQ's step lists, each drawn once under the newest turn that changed it.
  const [stepLists, setStepLists] = useState<AskStepList[]>([]);
  // #2398: every spawn handle of this conversation's tasks (the group panel under each turn).
  const [subagents, setSubagents] = useState<AskSubagent[]>([]);
  const [stepsEnding, setStepsEnding] = useState(false);
  const [stepsError, setStepsError] = useState<Said | null>(null);
  // #2475: this page's own "Create the card" request, and the step the focus returns to.
  const [creating, setCreating] = useState<CreateAttempt | null>(null);
  const [stepFocus, setStepFocus] = useState<string | null>(null);
  // "Discuss this step": the composer's prefix, applied once per key.
  const [prefill, setPrefill] = useState<{ key: number; text: string } | null>(null);
  const [follows, setFollows] = useState<AskFollow[]>([]);
  const [followSince, setFollowSince] = useState<Record<string, number>>({});
  const [followsUnknown, setFollowsUnknown] = useState(false);
  // The ONE resolver the header, the dashboard card and a turn's `contact` share (#1525).
  const { contact, wire: contactWire, roster: hqRoster } = useHqContact();
  // Read at send time: a send callback made before a switch must still say who answers now.
  const contactRef = useRef(contactWire);
  useEffect(() => {
    contactRef.current = contactWire;
  }, [contactWire]);
  const [updatesPending, setUpdatesPending] = useState(false);
  const [followsExhausted, setFollowsExhausted] = useState(false);
  const [unread, setUnread] = useState(false);
  // #2103: how far the server says this conversation was seen; a newer settlement on screen is
  // marked seen, which retracts that turn's notification.
  const [seenAt, setSeenAt] = useState(0);
  /** Whether a question waits behind the running turn (#2103), for the settle of that turn. */
  const queuedRef = useRef(false);
  // A session just started or a nudge just delivered: keep reading for a while, so the follow it
  // earns arrives.
  const startedSeen = useRef(new Map<string, string>());
  /** HQ's continuation after a draft-mission card (#1950): how often each `card:phase` was read
   *  again (`CONTINUE_RECHECKS`). */
  const continueSeen = useRef(new Map<string, number>());
  /** The keys the last read armed a recheck for, and their limit: a recheck read that FAILS
   *  re-arms the next one from these, within the same count (#2050). */
  const continueArmed = useRef<{ keys: string[]; most: number } | null>(null);
  const [recheck, setRecheck] = useState(0);
  const [reconciling, setReconciling] = useState(false);
  const reconcileTimer = useRef<number | null>(null);
  const reconcile = useCallback(() => {
    setReconciling(true);
    if (reconcileTimer.current !== null) window.clearTimeout(reconcileTimer.current);
    reconcileTimer.current = window.setTimeout(() => {
      reconcileTimer.current = null;
      setReconciling(false);
    }, reconcileMs);
  }, [reconcileMs]);
  useEffect(
    () => () => {
      if (reconcileTimer.current !== null) window.clearTimeout(reconcileTimer.current);
    },
    [],
  );
  const [cid, setCid] = useState<string | null>(null);
  // #2398: the subagents' live states, ONE poller for every group in this conversation.
  const liveSubagents = useLiveSubagents(cid, subagents);
  const [title, setTitle] = useState("");
  /** #2726: HQ started this conversation itself from a standing instruction. */
  const [startedByHq, setStartedByHq] = useState<false | "instruction" | "proactive">(false);
  const conversations = useAskConversations();
  // The latest callback, read when the change happens (never a stale closure in a flight).
  const changeRef = useRef(onConversationChange);
  useEffect(() => {
    changeRef.current = onConversationChange;
  }, [onConversationChange]);
  const notify = (id: string | null, why: "created" | "opened" | "deleted" | "missing") =>
    changeRef.current?.(id, why);
  /** Unsent text or a staged file in the composer (#1776: Open as page waits for it). */
  const [hasDraft, setHasDraft] = useState(false);
  /** Every switch of the thread on screen (#1776): the composer keeps each conversation's draft. */
  const [thread, setThread] = useState(0);
  /** The conversation whose read has landed (#1776, Hermes review 7393): until the one on screen
   *  has been read, a turn the server already holds for it is unknown, so Send waits. */
  const [hydrated, setHydrated] = useState<string | null>(null);
  const markLoaded = (id: string) => {
    loadedFor.current = id;
    setHydrated(id);
  };
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const map = useMapWindows();
  // Window mode where it exists: the map provider is mounted, this is not a phone, and the map
  // has not measured too small to host one (`null` = never measured, treated as available — the
  // drain's hand-back covers a wrong guess, as for the pane's "To map").
  const canMap = Boolean(map) && !isMobile && map?.hostable !== false;
  const openInMap = useCallback(
    (list: AskStoredMatch[]) => {
      if (!map || !list.length) return;
      for (const m of list) map.requestOpen(matchSeed(m));
      navigate(MAP_PATH);
    },
    [map, navigate],
  );
  const [streaming, setStreaming] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  /** False once this console has unmounted (module note). */
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  /** Every read of a conversation, and every send, takes a new generation; a read applies only if
   *  no newer one started since. So a slow read never overwrites a turn submitted after it was
   *  sent, and A→B→A never lets the first A read land over the second. */
  const gen = useRef(0);
  /** The first selection (reopen the latest conversation, or none). A question asked before it
   *  settles is shown at once and WAITS for it, then goes to the conversation it opened (or a new
   *  one) — the latest conversation opening is never allowed to sweep the question away. */
  const selectedRef = useRef<Gate | null>(null);
  if (selectedRef.current === null) selectedRef.current = gate();
  /** The conversation whose read last landed. A send into one whose read was fenced off re-reads
   *  it after settling, so its earlier turns are shown. */
  const loadedFor = useRef<string | null>(null);
  /** The conversation on screen — read at RESOLUTION time, never captured. */
  const cidRef = useRef<string | null>(null);
  /** One in-flight conversation creation shared by every staged file AND the first question
   *  (#1707). #1720 round 3: bound to a conversation GENERATION — a switch/New invalidates the
   *  flight at once, and a creation that resolves late can no longer install its id into the new
   *  screen. Round 5: `ask` shares this flight too, so a first Send and a first Attach can never
   *  create two different conversations. */
  const ensureCid = useRef<Promise<string> | null>(null);
  const convGen = useRef(0);
  /** Files whose DELETE has not landed yet (#1720 round 5): the composer says so, and the
   *  quota they still hold is never silently promised as free. */
  const [cleanupPending, setCleanupPending] = useState(0);
  // A call started from HQ's phone drawer (#1640 review 6907): the drawer closes first, so the
  // call panel owns focus instead of the drawer's trap, and the call hands focus back to HQ's
  // corner icon (the drawer's own button is hidden by then).
  const askPanel = useAskPanel();
  const leaveDrawerForCall = () => {
    if (!(window.matchMedia?.(ASK_DRAWER_MQ).matches ?? false)) return undefined;
    askPanel.close();
    return askPanel.triggerRef.current;
  };
  const current = (id: string | null) => live.current && cidRef.current === id;

  /** HQ's screen executor (#2102), above the router: a live `screen` event is handed to it. */
  const screen = useScreen();
  /** The stream in flight has delivered a screen directive (#2102). Such a stream is watched to
   *  its end even if this console unmounts — the directive itself may have navigated away from
   *  HQ's page — so the directives queued behind it still reach the executor. */
  const showing = useRef(false);
  /** The stream being watched. Aborting it stops WATCHING; the server's turn goes on. */
  const inflight = useRef<AbortController | null>(null);
  useEffect(
    () => () =>
      queueMicrotask(() => {
        if (!live.current && !showing.current) inflight.current?.abort();
      }),
    [],
  );
  const stopWatching = () => {
    inflight.current?.abort();
    inflight.current = null;
    setStreaming(false);
  };

  /** The conversation LIST is the shared store's (#1776), generation guard included: a read sent
   *  before a delete never puts the deleted conversation back (Hermes on #1564). */
  const refreshList = refreshConversations;

  /** Show conversation `id` as the server has it. */
  const load = useCallback(async (id: string) => {
    // A read for a conversation that is not on screen would only advance the generation and
    // fence off the read the screen IS waiting for — and its answer would be dropped anyway.
    if (!current(id)) return;
    const g = ++gen.current;
    const fresh = () => current(id) && g === gen.current;
    /** One more continuation recheck for each key the last read armed (`continueArmed`), each
     *  within its limit: whether any was still owed one. */
    const armContinue = () => {
      const armed = continueArmed.current;
      let again = false;
      for (const key of armed?.keys ?? []) {
        const n = continueSeen.current.get(key) ?? 0;
        if (armed && n < armed.most) {
          continueSeen.current.set(key, n + 1);
          again = true;
        }
      }
      return again;
    };
    try {
      const c = await api.askConversation(id);
      if (!fresh()) return;
      markLoaded(id);
      ensureCid.current = Promise.resolve(id); // uploads go to the conversation on screen
      setTitle(c.title ?? "");
      setStartedByHq(
        c.started_by_hq ? ("proactive" in c.started_by_hq ? "proactive" : "instruction") : false,
      );
      setTurns((prev) => merge((c.turns ?? []).map(fromServer), prev));
      // Unreadable this time (null): keep the lists last read.
      if (Array.isArray(c.step_lists)) setStepLists(c.step_lists);
      setSubagents(Array.isArray(c.subagents) ? c.subagents : []);
      setUpdates(c.updates ?? []);
      setReports(Array.isArray(c.reports) ? c.reports : []);
      setBatchesOpen(Boolean(c.batches_open));
      // An unreadable follow state is not "following nothing" (Hermes on #1500): keep what was
      // last verified, and keep reading (below) until a read succeeds.
      setFollowsUnknown(Boolean(c.follows_incomplete));
      setUpdatesPending(Boolean(c.updates_pending));
      setFollowsExhausted(Boolean(c.follows_exhausted));
      if (!c.follows_incomplete) {
        setFollowing(c.following ?? []);
        setFollows(c.follows ?? (c.following ?? []).map((key) => ({ key, title: "" })));
        setFollowSince(c.follow_since ?? {});
        setUnread(Boolean(c.unread));
        setSeenAt((prev) => Math.max(prev, typeof c.seen_at === "number" ? c.seen_at : 0));
      }
      // A session STARTED, or a nudge DELIVERED (#1517) — from this card or another surface's —
      // earns a follow at the server's next follower pass, up to a minute later. Seen in that
      // state and not followed yet, the conversation keeps reading for a while (once per card's
      // move into it), so the follow, or the refusal row, reaches the open screen.
      const was = startedSeen.current;
      let earned = false;
      for (const t of c.turns ?? [])
        for (const p of t.proposals ?? []) {
          const state = p.state ?? "";
          const before = was.get(p.action_id);
          was.set(p.action_id, state);
          // An HQ operation (#1559) earns no follow: it changes something, it starts nothing. A
          // message (#1833) neither: it leaves BattleLab, there is no session to follow.
          if (p.kind === "operation" || p.kind === "message" || p.kind === "command") continue;
          const key = p.kind === "session" ? p.session_key : p.key;
          const earns = p.kind === "session" ? state === "started" : NUDGE_FOLLOWS.has(state);
          if (earns && before !== state && key && !(c.following ?? []).includes(key))
            earned = true;
        }
      if (earned) reconcile();
      // HQ continues by itself after a confirmed draft-mission card (#1950), and that turn can
      // start a moment AFTER the card reads done: a tap while the card's own turn was still
      // answering continues once that turn settles. Seen with nothing pending, this page would
      // stop reading and HQ would look stopped, so it reads again: once when such a card on the
      // newest turn turns done, and, once that turn has settled, until the continuation is the
      // newest turn — at most CONTINUE_RECHECKS times (no continuation may be coming at all).
      // A STOPPED turn too (#2050): a card tapped after the Stop continues once it settled.
      const newest = (c.turns ?? [])[(c.turns ?? []).length - 1];
      const phase = newest?.status === "pending" ? "pending" : "settled";
      const most = phase === "pending" ? 1 : CONTINUE_RECHECKS;
      const keys: string[] = [];
      for (const p of newest?.proposals ?? []) {
        // Every mission card continues (#2152): a create, HQ's own flow, a plan of a draft.
        if (p.kind !== "operation" || !p.op.startsWith("mission.") || p.state !== "done") continue;
        keys.push(`${p.action_id}:${phase}`);
      }
      continueArmed.current = keys.length ? { keys, most } : null;
      if (armContinue()) setRecheck((n) => n + 1);
    } catch (e) {
      // No such conversation (#1776): the page says so — unknown, expired and deleted alike.
      if (fresh() && e instanceof ApiError && e.status === 404) {
        notify(id, "missing");
        return;
      }
      // Keep what is shown; a fresh array re-arms the poll of a still-pending turn.
      if (fresh()) setTurns((prev) => [...prev]);
      // A failed read says nothing about the continuation: the recheck the last read armed is
      // armed again, within the same CONTINUE_RECHECKS (#2050).
      if (fresh() && armContinue()) setRecheck((n) => n + 1);
    }
    // `current` and `notify` read refs only; `reconcile` is stable.

  }, [reconcile]);

  /** `initial`: the first selection, which may land under a question already asked — so it
   *  neither stops that question's watch nor clears it from the thread. */
  const openConversation = useCallback(
    (id: string, initial = false) => {
      if (!initial) stopWatching();
      convGen.current += 1; // in-flight uploads belong to the conversation they started on
      ensureCid.current = null;
      cidRef.current = id;
      setCid(id);
      setThread((n) => n + 1);
      // EVERY selection waits for its own read (Hermes review 7399): A → B → A must not reuse A's
      // earlier read — A may have gained a pending turn meanwhile.
      setHydrated(null);
      setTitle("");
      setStartedByHq(false);
      setTurns((prev) => (initial ? prev.filter((t) => t.pending && !t.error) : []));
      setUpdates([]);
      setReports([]);
      setBatchesOpen(false);
      setStepLists([]);
      setCreating(null);
      setStepFocus(null);
      setSubagents([]);
      setFollowing([]);
      setFollows([]);
      setFollowSince({});
      setFollowsUnknown(false);
      setUpdatesPending(false);
      setFollowsExhausted(false);
      setUnread(false);
      setSeenAt(0);
      startedSeen.current = new Map();
      continueSeen.current = new Map();
      continueArmed.current = null;
      void load(id);
    },
    [load],
  );
  // A call's "Continue in text" / "Type" (#1397): HQ opens on the call's conversation, also when
  // the request came before this console mounted (the first open of HQ).
  useEffect(() => {
    const open = (id: string | null) => {
      if (typeof id === "string" && id && id !== cidRef.current) {
        openConversation(id);
        notify(id, "opened");
      }
    };
    open(takeAskConversation());
    const on = () => open(takeAskConversation());
    window.addEventListener(ASK_OPEN_CONVERSATION_EVENT, on);
    return () => window.removeEventListener(ASK_OPEN_CONVERSATION_EVENT, on);
    // `notify` reads a ref.

  }, [openConversation]);

  /** An empty thread: nothing on screen and no conversation chosen; the first question creates
   *  one. What New conversation does, and where a deleted conversation leaves the operator. */
  const startNew = useCallback(() => {
    stopWatching();
    // The flight must die with the conversation it belonged to (#1720 round 4): without these
    // two lines the next upload awaits the OLD conversation's cached promise and uploads there.
    convGen.current += 1;
    ensureCid.current = null;
    cidRef.current = null;
    setCid(null);
    setThread((n) => n + 1);
    setTitle("");
    setStartedByHq(false);
    setTurns([]);
    setUpdates([]);
    setReports([]);
    setBatchesOpen(false);
    setStepLists([]);
    setCreating(null);
    setStepFocus(null);
    setSubagents([]);
    setStepsError(null);
    setFollowing([]);
    setFollows([]);
    setFollowSince({});
    setFollowsUnknown(false);
    setUpdatesPending(false);
    setFollowsExhausted(false);
    setUnread(false);
    setSeenAt(0);
    startedSeen.current = new Map();
    continueSeen.current = new Map();
    continueArmed.current = null;
    inputRef.current?.focus();
  }, []);

  /** Deleting the conversation on screen: confirmed first, then the server deletes it with
   *  everything kept for it. A refusal (HQ still answering, a session still starting) is said in
   *  the dialog and nothing changes. */
  /** The button that opened the confirm (focus returns to it); `null` = no confirm open. */
  const [confirmDelete, setConfirmDelete] = useState<HTMLElement | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<Said | null>(null);
  const deleteCurrent = useCallback(async () => {
    const id = cidRef.current;
    if (!id) {
      setConfirmDelete(null);
      return;
    }
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.askDeleteConversation(id);
      if (!live.current) return;
      setConfirmDelete(null);
      conversationRemoved(id); // a list read still in flight predates the delete: it lands nowhere
      if (cidRef.current === id) {
        startNew();
        notify(null, "deleted");
      }
      void refreshList();
    } catch (e) {
      if (live.current)
        setDeleteError(e instanceof Error && e.message ? e.message : keep("hqConsole.delete.failed"));
    } finally {
      if (live.current) setDeleting(false);
    }
    // `notify` reads a ref.

  }, [refreshList, startNew]);

  // On first mount: the switcher's list. HQ opens on an EMPTY conversation; the kept ones are a
  // pick in the switcher away, and none is reopened on its own.
  useEffect(() => {
    let cancelled = false;
    void refreshConversations().finally(() => {
      if (!cancelled) selectedRef.current?.open();
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // CONTROLLED SELECTION (#1776): the route's conversation is the one on screen. A change the
  // console made itself (`created`, `deleted`) comes back here as the same id — nothing to do.
  useEffect(() => {
    if (conversationId === undefined) return;
    if (conversationId === null) {
      if (cidRef.current !== null) startNew();
      return;
    }
    if (conversationId !== cidRef.current) openConversation(conversationId);
  }, [conversationId, openConversation, startNew]);

  // The kept sidebar becoming visible again reads its conversation afresh IF HQ's page was used
  // while it was hidden (#1776): the page may have moved that conversation on. Used alone, the
  // sidebar behaves exactly as before.
  const wasVisible = useRef(visible);
  const epochSeen = useRef(pageEpochNow());
  useEffect(() => {
    const before = wasVisible.current;
    wasVisible.current = visible;
    if (!visible || before) return;
    const epoch = pageEpochNow();
    if (epoch === epochSeen.current) return;
    epochSeen.current = epoch;
    if (cidRef.current && !inflight.current) {
      setHydrated(null); // Send waits for this read too
      void load(cidRef.current);
    }
  }, [visible, load]);

  // The one extra read a done draft-mission card asks for (`load`, #1950).
  useEffect(() => {
    const id = cidRef.current;
    if (!recheck || !id) return;
    const timer = window.setTimeout(() => void load(id), POLL_MS);
    return () => window.clearTimeout(timer);
  }, [recheck, load]);

  // A turn still running on the server that this page is not streaming (a reload, a dropped
  // connection, another tab) is read again until it settles.
  // A queued question (#2103) is read again too: it starts when the running turn settles.
  const waiting = !streaming && turns.some((t) => t.pending || t.queue === "queued");
  useEffect(() => {
    if (!waiting || !cid) return;
    const timer = window.setTimeout(() => void load(cid), POLL_MS);
    return () => window.clearTimeout(timer);
  }, [waiting, cid, turns, load]);

  // #2251: a step settled and HQ is about to continue: read again until its turn appears, at
  // most STEPS_RECHECKS times for one state of the steps.
  const stepsSeen = useRef(new Map<string, number>());
  const stepsOwed = stepLists
    .filter((l) => l.owed)
    .map((l) => `${l.id}:${l.revision}:${l.steps.map((x) => `${x.state}${x.cards.length}`).join(",")}`)
    .join("|");
  useEffect(() => {
    if (!stepsOwed || streaming || waiting || !cid) return;
    const n = stepsSeen.current.get(stepsOwed) ?? 0;
    if (n >= STEPS_RECHECKS) return;
    const timer = window.setTimeout(() => {
      stepsSeen.current.set(stepsOwed, n + 1);
      void load(cid);
    }, POLL_MS);
    return () => window.clearTimeout(timer);
  }, [stepsOwed, streaming, waiting, cid, turns, load]);

  // Not read yet: a turn the server already holds is unknown, so Send waits (#1776). A read that
  // failed is retried until one lands.
  const notRead = cid !== null && hydrated !== cid;
  const busy = streaming || turns.some((t) => t.pending) || notRead;
  useEffect(() => {
    if (!notRead || streaming || !cid) return;
    const timer = window.setTimeout(() => void load(cid), POLL_MS);
    return () => window.clearTimeout(timer);
  }, [notRead, streaming, cid, turns, load]);

  // A card offers Send / Dismiss only while the LEDGER does. A decision taken elsewhere (Needs
  // you, the bell, another tab) or the proposal's TTL can settle it under an open card, so while
  // any card is undecided or in flight the conversation is read again: on the app's own
  // action-resolved event at once, and on a timer for everything that event cannot see.
  // …and while sessions are followed: their updates land between turns (#1443 Phase 4).
  const cardsLive =
    turns.some((t) => t.proposals.some(cardLive)) ||
    following.length > 0 ||
    reconciling ||
    // Keep reading while the follow state is unknown or an update is still being delivered:
    // either would otherwise strand an update off the open screen (Hermes on #1500).
    followsUnknown ||
    updatesPending ||
    // #2727: a batch that has not reported yet, or a report card's question still waiting.
    batchesOpen ||
    reports.some((r) => r.members.some(openQuestion));
  // A session being started settles in seconds, not minutes: follow it at the turn poll's pace.
  // A session starting, or an operation running (#1559), settles in seconds: follow it closely.
  const launching = turns.some((t) =>
    t.proposals.some(
      (p) =>
        (p.kind === "session" ||
          p.kind === "operation" ||
          p.kind === "message" ||
          p.kind === "command") &&
        p.state === "deciding",
    ),
  );
  const every = launching ? Math.min(POLL_MS, cardPollMs) : cardPollMs;
  useEffect(() => {
    if (!cardsLive || streaming || !cid) return;
    const timer = window.setInterval(() => void load(cid), every);
    const onResolved = () => void load(cid);
    window.addEventListener(ACTION_RESOLVED_EVENT, onResolved);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener(ACTION_RESOLVED_EVENT, onResolved);
    };
  }, [cardsLive, streaming, cid, load, every]);

  const ask = useCallback(
    async (
      q: string,
      atts: AskAttachment[] = [],
      reply?: { answers: string; option?: number },
      mission?: string,
      /** "Create the card" (#2475): the request in place of words; `turnId` is kept on a retry. */
      create?: { want: AskCreateCard; turnId: string },
    ): Promise<{
      outcome: "sent" | "refused" | "canceled" | "uncertain";
      conv: string | null;
      /** A create request's proven refusal, in the server's words (or this page's own). */
      detail?: Said;
    }> => {
      // The aim is CAPTURED (#1720 round 12): the thread this message was aimed at — created
      // or not — never whatever `cidRef` says at settlement time. A switch/New that aborts the
      // watch is "canceled", and a canceled draft may never be restored into the new thread.
      let aimConv: string | null = null;
      const wrap = (outcome: "sent" | "refused" | "canceled" | "uncertain") => ({
        outcome,
        conv: aimConv,
      });
      const refuse = () => wrap("refused");
      const sent = () => wrap("sent");
      const canceled = () => wrap("canceled");
      const uncertain = () => wrap("uncertain");
      // A canceled WATCH does not cancel the server turn (#1720 round 13): reconcile the
      // original turn id before calling the draft unsent. Found → it sent.
      //
      // Round 14: ABSENCE IS ONLY PROOF WHEN NO POST WAS EVER MADE. After the server has
      // received the streamed POST but before it appends the user turn, a reconcile GET sees
      // nothing — and the turn then lands anyway. So a missing turn is indeterminate for as
      // long as the POST may still be in flight: the draft is kept UNCERTAIN (never a blind
      // resend) unless the message request never started at all.
      const reconcileOr = async (
        fallback: () => { outcome: "sent" | "refused" | "canceled" | "uncertain"; conv: string | null },
      ) => {
        if (id !== null) {
          try {
            const c = await api.askConversation(id);
            if ((c.turns ?? []).some((t) => t.turn_id === turnId)) return sent();
          } catch {
            return uncertain();
          }
        }
        // The POST may still be admitted behind us: absence is not proof it was refused.
        return messageStarted ? uncertain() : fallback();
      };
      if ((!q && !atts.length && !create) || busy || !configured) return refuse();
      const turnId = create?.turnId ?? newTurnId();
      gen.current++; // a read already in flight must not land over this turn
      const ctl = new AbortController();
      inflight.current = ctl;
      showing.current = false;
      setStreaming(true);
      const optimistic: AskTurn = {
        id: turnId,
        question: q,
        answer: null,
        error: null,
        matches: [],
        missions: [],
        step: null,
        pending: true,
        process: startedProcess(Date.now()),
        stopped: false,
        ask: null,
        proposals: [],
        at: null,
        contact: contactRef.current,
        attachments: atts,
        shows: [],
        ...(create ? { continuation: true, createCard: create.want.sid } : {}),
      };
      setTurns((prev) => [...prev, optimistic]);
      const update = (fn: (t: AskTurn) => AskTurn) =>
        setTurns((prev) => prev.map((t) => (t.id === turnId ? fn(t) : t)));
      let id: string | null = null;
      let messageStarted = false; // (#1720 r11) a failure BEFORE the message is a refusal
      try {
        const sel = selectedRef.current;
        if (sel && !sel.settled) {
          await sel.promise;
          if (!live.current || ctl.signal.aborted) return reconcileOr(canceled);
        }
        // The SAME single-flight creation the file path uses (#1720 round 5): a first Send and
        // a first Attach racing each other must never create two conversations and split the
        // message from its files. The generation fence keeps a late settlement off a new screen.
        const gen = convGen.current;
        if (!ensureCid.current) {
          ensureCid.current = (async () => {
            let id = cidRef.current;
            if (id === null) {
              const c = await api.askNewConversation();
              if (!c?.id) throw new SaidError(keep("hqConsole.error.startAsk"));
              id = c.id;
              if (gen === convGen.current) {
                cidRef.current = id;
                markLoaded(id); // created empty: nothing earlier to read
                setCid(id);
                notify(id, "created");
              }
            }
            return id;
          })().catch((e) => {
            if (gen === convGen.current) ensureCid.current = null;
            throw e;
          });
        }
        id = await ensureCid.current;
        aimConv = id;
        if (!live.current || ctl.signal.aborted) return reconcileOr(canceled);
        messageStarted = true;
        const settled = await api.askMessageStream(
          id,
          {
            turnId,
            // An option is sent by INDEX: the server answers with the reply it stored.
            text: reply?.option !== undefined ? "" : q,
            ...(create ? { createCard: create.want } : {}),
            ...(reply ? { answers: reply.answers } : {}),
            ...(reply?.option !== undefined ? { option: reply.option } : {}),
            contact: optimistic.contact,
            ...(atts.length ? { attachments: atts.map((x) => x.id) } : {}),
            ...(mission ? { mission } : {}),
          },
          (ev) => {
            if (ev.type === "screen") {
              // Executed HERE, once, by the device that asked — whatever this console is doing
              // (a directive may already have navigated away from it). Never from a read.
              showing.current = true;
              screen?.execute(ev.directive, {
                title: ev.title,
                turnId: ev.turn_id ?? turnId,
                source: "typed",
              });
            }
            if (current(id)) update((t) => applyEvent(t, ev));
          },
          ctl.signal,
        );
        // A watch this page stopped (New conversation, a switch) applies nothing, however
        // late — and the draft it held is reconciled first (#1720 round 13): an admitted turn
        // must never be offered as "Not sent" and resent.
        if (ctl.signal.aborted) return reconcileOr(canceled);
        if (current(id)) {
          const done: AskTurn = { ...fromServer(settled), live: true };
          // Upsert: whatever a read did meanwhile, the settled turn is shown. A turn that answers
          // a question marks that question answered — as the server derives it on the next read.
          // Only a SETTLED answer answers — a failed one leaves the question open to try again.
          const answered = settled.status === "done" ? (settled.answers ?? null) : null;
          // A routing answer (#2728) says what it did, as the next read derives it.
          const routed = settled.route;
          setTurns((prev) =>
            (prev.some((t) => t.id === turnId)
              ? prev.map((t) => (t.id === turnId ? done : t))
              : [...prev, done]
            ).map((t) =>
              answered && t.ask?.question_id === answered && !t.ask.answered
                ? {
                    ...t,
                    ask: {
                      ...t.ask,
                      answered: true,
                      ...(t.ask.route && routed
                        ? {
                            route: {
                              ...t.ask.route,
                              outcome: {
                                project_id: routed.project,
                                remembered: routed.remembered,
                                dropped: routed.dropped,
                              },
                            },
                          }
                        : {}),
                    },
                  }
                : t,
            ),
          );
          if (!title && !create) setTitle(settled.question);
          // HQ continued by itself after a card tapped during this turn (#1950): its new turn
          // already exists, and nothing else here is pending to make the page read again.
          // …or a question waits behind it (#2103): the server has just started that one.
          if (
            loadedFor.current !== id ||
            settled.continued ||
            settled.steps_changed ||
            create || // however it ended, the step's state is the server's
            queuedRef.current
          )
            void load(id);
        }
        void refreshList();
        return sent();
      } catch (err) {
        if (!live.current || ctl.signal.aborted) return reconcileOr(canceled);
        const msg: Said =
          err instanceof SaidError
            ? err.said
            : err instanceof Error
              ? err.message
              : keep("hqConsole.error.failed");
        if (id !== null && current(id)) {
          // The turn may be stored and still running — ask the server what became of it.
          const g = ++gen.current;
          try {
            const c = await api.askConversation(id);
            if (!current(id) || g !== gen.current) return create ? uncertain() : refuse();
            if ((c.turns ?? []).some((t) => t.turn_id === turnId)) {
              setTurns((prev) => merge(c.turns.map(fromServer), prev));
              return sent(); // it landed after all — uncertain resolved toward the server
            }
          } catch {
            /* fall through: say what failed */
          }
        }
        if (create) {
          // No bubble of the Commander's to keep: the step's own slot says what became of it.
          if (current(id)) setTurns((prev) => prev.filter((t) => t.id !== turnId));
          if (!messageStarted || provenUnasked(err)) return { ...refuse(), detail: msg };
          return uncertain();
        }
        if (current(id)) update((t) => ({ ...t, error: msg, step: null, pending: false }));
        // #1720 round 5: only a CONFIRMED server refusal (nothing was written) may restore the
        // draft. Round 11: a failure BEFORE the message request ever started (a failed
        // conversation creation, an abort in between) is just as confirmed. Anything uncertain
        // after the message started — a dropped stream after acceptance — is "sent": the turn
        // may be the server's, and a restored draft would duplicate it.
        const confirmed =
          !messageStarted ||
          (err instanceof ApiError &&
            (err.status === 409 || err.status === 422 || err.status === 503));
        return confirmed ? refuse() : sent();
      } finally {
        if (inflight.current === ctl) {
          inflight.current = null;
          setStreaming(false);
        }
      }
    },
    // `current` reads refs only.
    [busy, configured, load, refreshList, title, screen],
  );

  /** "Create the card" (#2475): one request for the step as this page shows it. A request with no
   *  answer keeps its turn id, so pressing again is the same request, never a second one. */
  const createCard = useCallback(
    async (list: AskStepList, sid: string) => {
      const id = cidRef.current;
      if (!id || busy || !configured) return;
      const want = { list_id: list.id, revision: list.revision, sid };
      const { turnId, retry } = turnIdFor(
        creating,
        want,
        new Set(turns.map((t) => t.id)),
        newTurnId,
      );
      const attempt: CreateAttempt = { ...want, turnId, state: "sending", detail: "" };
      setCreating(attempt);
      setStepFocus(sid);
      const r = await ask("", [], undefined, undefined, { want, turnId });
      if (!live.current || cidRef.current !== id) return;
      if (r.outcome === "sent" || r.outcome === "canceled") {
        setCreating((a) => (a?.turnId === turnId ? null : a));
      } else {
        const proven = r.outcome === "refused";
        const after = afterFailure(attempt, { proven, retry, detail: r.detail ?? "" });
        setCreating((a) => (a?.turnId === turnId ? after : a));
        void load(id);
      }
      window.setTimeout(() => setStepFocus((f) => (f === sid ? null : f)), 0);
    },
    [ask, busy, configured, creating, load, turns],
  );
  // No answer came back: read again until the server shows the turn or the step moved on.
  const uncertainCard = stillUncertain(creating, new Set(turns.map((t) => t.id)), stepLists);
  useEffect(() => {
    if (!uncertainCard || streaming || waiting || !cid) return;
    const timer = window.setTimeout(() => void load(cid), POLL_MS);
    return () => window.clearTimeout(timer);
  }, [uncertainCard, streaming, waiting, cid, turns, load]);

  /** THE HANDED-OVER MESSAGE (#2152), sent once the empty thread is ready to send it. */
  const seeded = useRef<string | null>(null);
  useEffect(() => {
    if (!seed || seeded.current === seed.key) return;
    if (cid !== null || busy || !configured) return;
    // Sent from a task, never from the effect itself (its state updates are the send's own).
    const t = window.setTimeout(() => {
      if (seeded.current === seed.key) return;
      seeded.current = seed.key;
      void ask(seed.text, [], undefined, seed.mission);
    }, 0);
    return () => window.clearTimeout(t);
  }, [seed, cid, busy, configured, ask]);

  /** A QUESTION ASKED WHILE A TURN RUNS IS QUEUED (#2103), never refused: it is admitted behind
   *  the running turn and starts when that one settles. It has its own request (the running
   *  turn's stream is not touched) and shows at once as the Commander's bubble, marked Queued.
   *  The server is the authority: a full queue is its 409, and the draft goes back to the box. */
  const askBehind = useCallback(
    async (
      q: string,
      atts: AskAttachment[] = [],
    ): Promise<{ outcome: "sent" | "refused" | "canceled" | "uncertain"; conv: string | null }> => {
      const id = cidRef.current;
      if ((!q && !atts.length) || !configured || id === null)
        return { outcome: "refused", conv: id };
      const turnId = newTurnId();
      const optimistic: AskTurn = {
        id: turnId,
        question: q,
        answer: null,
        error: null,
        matches: [],
        missions: [],
        step: null,
        pending: false,
        process: EMPTY_PROCESS,
        stopped: false,
        ask: null,
        proposals: [],
        at: null,
        contact: contactRef.current,
        attachments: atts,
        shows: [],
        queue: "queued",
        settledAt: null,
      };
      setTurns((prev) => [...prev, optimistic]);
      const drop = () => setTurns((prev) => prev.filter((t) => t.id !== turnId));
      try {
        const settled = await api.askMessageStream(
          id,
          {
            turnId,
            text: q,
            contact: optimistic.contact,
            ...(atts.length ? { attachments: atts.map((x) => x.id) } : {}),
          },
          (ev) => {
            // The slot was free after all and it runs at once: its progress is its own.
            if (ev.type === "screen")
              screen?.execute(ev.directive, {
                title: ev.title,
                turnId: ev.turn_id ?? turnId,
                source: "typed",
              });
            if (current(id))
              setTurns((prev) =>
                prev.map((t) =>
                  t.id === turnId ? applyEvent({ ...t, queue: null, pending: true }, ev) : t,
                ),
              );
          },
        );
        if (live.current && current(id)) {
          const now = fromServer(settled);
          setTurns((prev) =>
            prev.some((t) => t.id === turnId)
              ? prev.map((t) => (t.id === turnId ? now : t))
              : prev,
          );
        }
        announceHqTasks();
        return { outcome: "sent", conv: id };
      } catch (err) {
        const refused =
          err instanceof ApiError &&
          (err.status === 409 || err.status === 422 || err.status === 503);
        if (refused) {
          // Nothing was written: the bubble goes and the composer gives the draft back.
          if (live.current && current(id)) drop();
          return { outcome: "refused", conv: id };
        }
        // Unknown: the next read says whether it was admitted; never a blind resend.
        if (live.current && current(id)) void load(id);
        return { outcome: "uncertain", conv: id };
      }
    },
    // `current` reads refs only.
    [configured, load, screen],
  );

  /** WITHDRAW a queued question (#2103). It names the turn; the server answers with the turn
   *  as it is, so one that started meanwhile simply shows as running. */
  const [withdrawing, setWithdrawing] = useState<ReadonlySet<string>>(new Set());
  const withdrawTurn = useCallback(async (turnId: string) => {
    const id = cidRef.current;
    if (!id) return;
    setWithdrawing((s) => new Set(s).add(turnId));
    try {
      const r = await api.askWithdrawTurn(id, turnId);
      if (!live.current || cidRef.current !== id) return;
      const now = fromServer(r.turn);
      setTurns((prev) => prev.map((t) => (t.id === turnId ? now : t)));
      announceHqTasks();
    } catch {
      if (live.current && cidRef.current === id) void load(id);
    } finally {
      setWithdrawing((s) => {
        const n = new Set(s);
        n.delete(turnId);
        return n;
      });
    }
  }, [load]);

  /** STOP (#2076). It names the running turn, so it can never end another; the server lets what
   *  the turn is doing reach its recorded outcome first and answers with the turn as it is. A
   *  turn whose message has not reached the server yet has nothing to stop. */
  const runningTurn = turns.find((t) => t.pending && !t.error) ?? null;
  const canStop = cid !== null && runningTurn !== null && (streaming || hydrated === cid);
  // What Send does while a turn runs (#2103): queue behind it (`open`), or nothing (`full`).
  // Only once the conversation exists and was read: before that there is nothing to queue behind.
  const offer = cid !== null && hydrated === cid ? queueOffer(turns) : "idle";
  const line = offer === "idle" ? null : queueLine(turns);
  const hasQueued = turns.some((t) => t.queue === "queued");
  useEffect(() => {
    queuedRef.current = hasQueued;
  }, [hasQueued]);
  // The task list (the strip, the working mark) hears of every change here at once.
  const taskSig = `${turns.filter((t) => t.pending).length}:${turns.filter((t) => t.queue === "queued").length}:${turns.filter((t) => t.settledAt).length}`;
  useEffect(() => {
    announceHqTasks();
  }, [taskSig]);
  /** Send from the box: into the free slot, or behind the running turn. */
  const sendFromBox = useCallback(
    (q: string, atts: AskAttachment[]) => (offer === "open" ? askBehind(q, atts) : ask(q, atts)),
    [offer, askBehind, ask],
  );
  const stopCid = canStop ? cid : null;
  const stopId = canStop ? (runningTurn?.id ?? null) : null;
  const stopTurn = useCallback(async () => {
    if (!stopCid || !stopId) return;
    const target = { cid: stopCid, turn: stopId };
    const mark = (stopping: boolean) =>
      setTurns((prev) =>
        prev.map((t) => (t.id === target.turn && t.pending ? { ...t, stopping } : t)),
      );
    mark(true);
    try {
      const r = await api.askStopTurn(target.cid, target.turn);
      if (!live.current || cidRef.current !== target.cid) return;
      const now = fromServer(r.turn);
      setTurns((prev) => prev.map((t) => (t.id === target.turn ? { ...now, live: t.live } : t)));
      // Settled, yet a turn runs: HQ's continuation after a card tapped once Stop was pressed
      // (#2050). Nothing else here is pending to read it, so the conversation is read again.
      if (r.running && !now.pending) void load(target.cid);
    } catch {
      // Not stopped as far as this page knows: the button comes back, and the stream or the
      // next read says what became of the turn.
      if (live.current) mark(false);
    }
  }, [stopCid, stopId, load]);
  /** A nudge card's decision goes to the SAME routes every decision uses; the card then reads
   *  the ledger's own verdict back (a 409 "out of date" is an outcome, not an error). */
  const [deciding, setDeciding] = useState<ReadonlySet<string>>(new Set());
  const decide = useCallback(
    async (actionId: string, approve: boolean) => {
      const id = cidRef.current;
      setDeciding((s) => new Set(s).add(actionId));
      try {
        await (approve ? api.approveAction(actionId) : api.rejectAction(actionId));
        // Everything else showing this decision (the bell, Needs you) hears it at once.
        announceActionResolved(null);
      } catch {
        /* the re-read below shows what the ledger says happened */
      } finally {
        setDeciding((s) => {
          const n = new Set(s);
          n.delete(actionId);
          return n;
        });
        // Only the conversation still on screen is re-read: a decision that settles after the
        // operator switched away must not disturb the one they are now reading.
        if (id && cidRef.current === id) void load(id);
      }
    },
    [load],
  );

  /** A session card's tap (#1443 Phase 3a): the decision and the bypass value the card showed —
   *  never what to start. 202 = launching; the re-read follows it. A refusal that changed the
   *  card (the default moved) shows on the card; one that did not is said under it. */
  const [cardErrors, setCardErrors] = useState<ReadonlyMap<string, Said>>(new Map());
  const decideSession = useCallback(
    async (pid: string, decision: "start" | "dismiss", bypass: boolean) => {
      const id = cidRef.current;
      setDeciding((s) => new Set(s).add(pid));
      let error: Said | null = null;
      // The server's answer about THIS card — applied at once, so an accepted Start never stays
      // clickable (nor a changed default unseen) if the re-read below fails; the re-read and the
      // poll reconcile it.
      let decided: AskSessionDecision | null = null;
      try {
        decided = (await api.decideAskProposal(pid, decision, bypass)).proposal;
      } catch (e) {
        const carried =
          e instanceof ApiError
            ? ((e.record as { proposal?: AskSessionDecision } | undefined)?.proposal ?? null)
            : null;
        if (carried) decided = carried;
        else error = e instanceof Error && e.message ? e.message : keep("hqConsole.error.notThrough");
      } finally {
        if (decided && id && cidRef.current === id) {
          const view = decided;
          gen.current++; // a read already in flight must not land over this answer
          setTurns((prev) =>
            prev.map((t) => ({
              ...t,
              proposals: t.proposals.map((p) =>
                p.kind === "session" && p.action_id === pid ? { ...p, ...view } : p,
              ),
            })),
          );
        }
        setDeciding((s) => {
          const n = new Set(s);
          n.delete(pid);
          return n;
        });
        setCardErrors((m) => {
          const n = new Map(m);
          if (error) n.set(pid, error);
          else n.delete(pid);
          return n;
        });
        if (id && cidRef.current === id) {
          reconcile();
          void load(id);
        }
      }
    },
    [load, reconcile],
  );

  /** Undo of an action HQ ran itself (#2768): the server runs its exact inverse as this tap. A
   *  refusal (undone already, changed again since) is said under the line; the re-read shows the
   *  inverse's own line. */
  const undoOperation = useCallback(
    async (pid: string) => {
      const id = cidRef.current;
      setDeciding((s) => new Set(s).add(pid));
      let error: Said | null = null;
      try {
        await api.askUndo(pid);
      } catch (e) {
        error = e instanceof Error && e.message ? e.message : keep("hqConsole.error.notThrough");
      } finally {
        setDeciding((s) => {
          const n = new Set(s);
          n.delete(pid);
          return n;
        });
        setCardErrors((m) => {
          const n = new Map(m);
          if (error) n.set(pid, error);
          else n.delete(pid);
          return n;
        });
        if (id && cidRef.current === id) void load(id);
      }
    },
    [load],
  );

  /** An operation card's tap (#1559): the decision and what the card asked the operator for (a
   *  picked folder) — never what to run. 202 = running; the re-read and the poll follow it. A
   *  refusal that did not change the card (a 422 for a missing folder) is said under it. */
  const decideOperation = useCallback(
    async (
      pid: string,
      decision: "confirm" | "dismiss",
      inputs?: { folder?: string; value?: string; file?: File },
    ) => {
      const id = cidRef.current;
      setDeciding((s) => new Set(s).add(pid));
      let error: Said | null = null;
      let decided: AskOperationDecision | null = null;
      try {
        decided = (await api.decideAskOperation(pid, decision, inputs)).proposal;
      } catch (e) {
        const carried =
          e instanceof ApiError
            ? ((e.record as { proposal?: AskOperationDecision } | undefined)?.proposal ?? null)
            : null;
        if (carried) decided = carried;
        else error = e instanceof Error && e.message ? e.message : keep("hqConsole.error.notThrough");
      } finally {
        if (decided && id && cidRef.current === id) {
          const view = decided;
          gen.current++; // a read already in flight must not land over this answer
          setTurns((prev) =>
            prev.map((t) => ({
              ...t,
              proposals: t.proposals.map((p) =>
                p.kind === "operation" && p.action_id === pid ? { ...p, ...view } : p,
              ),
            })),
          );
        }
        setDeciding((s) => {
          const n = new Set(s);
          n.delete(pid);
          return n;
        });
        setCardErrors((m) => {
          const n = new Map(m);
          if (error) n.set(pid, error);
          else n.delete(pid);
          return n;
        });
        if (id && cidRef.current === id) void load(id);
      }
    },
    [load],
  );

  /** A message card (#1833): Send or Dismiss, exactly `{decision}`. The returned view is applied
   *  at once, then the conversation is read again (a 202 keeps polling while it sends). */
  const decideMessage = useCallback(
    async (pid: string, decision: "send" | "dismiss") => {
      const id = cidRef.current;
      setDeciding((s) => new Set(s).add(pid));
      let error: Said | null = null;
      let decided: AskMessageDecision | null = null;
      try {
        decided = (await api.decideAskMessage(pid, decision)).proposal;
      } catch (e) {
        const carried =
          e instanceof ApiError
            ? ((e.record as { proposal?: AskMessageDecision } | undefined)?.proposal ?? null)
            : null;
        if (carried) decided = carried;
        else error = e instanceof Error && e.message ? e.message : keep("hqConsole.error.notThrough");
      } finally {
        if (decided && id && cidRef.current === id) {
          const view = decided;
          gen.current++; // a read already in flight must not land over this answer
          setTurns((prev) =>
            prev.map((t) => ({
              ...t,
              proposals: t.proposals.map((p) =>
                p.kind === "message" && p.action_id === pid ? { ...p, ...view } : p,
              ),
            })),
          );
        }
        setDeciding((s) => {
          const n = new Set(s);
          n.delete(pid);
          return n;
        });
        setCardErrors((m) => {
          const n = new Map(m);
          if (error) n.set(pid, error);
          else n.delete(pid);
          return n;
        });
        if (id && cidRef.current === id) void load(id);
      }
    },
    [load],
  );

  /** HQ's command card (#2404): Run, Dismiss, or Stop while it runs, exactly `{decision}`. */
  const decideCommand = useCallback(
    async (pid: string, decision: "confirm" | "dismiss" | "stop") => {
      const id = cidRef.current;
      setDeciding((s) => new Set(s).add(pid));
      let error: Said | null = null;
      let decided: AskCommandDecision | null = null;
      try {
        decided = (await api.decideAskCommand(pid, decision)).proposal;
      } catch (e) {
        const carried =
          e instanceof ApiError
            ? ((e.record as { proposal?: AskCommandDecision } | undefined)?.proposal ?? null)
            : null;
        if (carried) decided = carried;
        else error = e instanceof Error && e.message ? e.message : keep("hqConsole.error.notThrough");
      } finally {
        if (decided && id && cidRef.current === id) {
          const view = decided;
          gen.current++;
          setTurns((prev) =>
            prev.map((t) => ({
              ...t,
              proposals: t.proposals.map((p) =>
                p.kind === "command" && p.action_id === pid ? { ...p, ...view } : p,
              ),
            })),
          );
        }
        setDeciding((s) => {
          const n = new Set(s);
          n.delete(pid);
          return n;
        });
        setCardErrors((m) => {
          const n = new Map(m);
          if (error) n.set(pid, error);
          else n.delete(pid);
          return n;
        });
        if (id && cidRef.current === id) void load(id);
      }
    },
    [load],
  );

  /** #1443 Phase 4: an update is SEEN once this conversation is on screen with it — the sidebar
   *  open and the tab visible. Everything else showing the unread state (the Ask icon's dot, the
   *  switcher) hears it at once. */
  // Only what is ON SCREEN is seen: the newest update this page has rendered, never "now" — an
  // update written after the last read stays unread until it is shown.
  // #2103: …and the newest turn SETTLEMENT it has rendered. A turn that is still queued or
  // running adds nothing, so seeing a question wait never acknowledges its later answer; the
  // server retracts a settled turn's notification once this mark passes it.
  const shownThrough = shownThroughOf(updates, turns);
  const owed = seenIsOwed(shownThrough, seenAt, unread);
  // Only the NEWEST mark's answer applies: an older one resolving late never restores "unread".
  const seenGen = useRef(0);
  useEffect(() => {
    if (!owed || !cid || !visible) return;
    const id = cid;
    const mark = () => {
      if (document.visibilityState !== "visible") return;
      const g = ++seenGen.current;
      void api
        .askSeen(id, shownThrough)
        .then((r) => {
          if (cidRef.current === id) setSeenAt((prev) => Math.max(prev, shownThrough));
          if (g !== seenGen.current) return;
          if (cidRef.current === id) setUnread(Boolean(r.unread));
          window.dispatchEvent(new CustomEvent(ASK_SEEN_EVENT));
        })
        .catch(() => {
          /* still unread; the next read or visibility change tries again */
        });
    };
    mark();
    document.addEventListener("visibilitychange", mark);
    return () => document.removeEventListener("visibilitychange", mark);
  }, [owed, cid, visible, shownThrough]);

  const [unfollowing, setUnfollowing] = useState<ReadonlySet<string>>(new Set());
  const unfollow = useCallback(
    async (key: string) => {
      const id = cidRef.current;
      if (!id) return;
      setUnfollowing((s) => new Set(s).add(key));
      try {
        await api.askUnfollow(id, key);
        if (cidRef.current === id) {
          setFollowing((f) => f.filter((k) => k !== key));
          setFollows((f) => f.filter((x) => x.key !== key));
          setUpdates((us) => us.map((u) => (u.key === key ? { ...u, following: false } : u)));
        }
      } catch {
        /* the re-read below shows whether it is still followed */
      } finally {
        setUnfollowing((s) => {
          const n = new Set(s);
          n.delete(key);
          return n;
        });
        if (cidRef.current === id) void load(id);
      }
    },
    [load],
  );

  // #1938: what a playbook card's list of specialists follows (every specialist card of the
  // conversation, with its state).
  const watch = useMemo(() => specialistWatch(turns.flatMap((t) => t.proposals)), [turns]);

  // #1755: one row per followed session, its newest update in place — never a row per change.
  const rows = useMemo(
    () => followRows(follows, updates, followSince),
    [follows, updates, followSince],
  );
  // #2727: each batch report card in time order between the turns (`reportPlaces`).
  const placedReports = useMemo(
    () => reportPlaces(turns.map((t) => ({ id: t.id, at: t.at })), reports),
    [turns, reports],
  );
  const reportsAt = (place: string) =>
    (placedReports.get(place) ?? []).map((r) => (
      /* One plain HQ message (#2494 N1/N2): framed as HQ's answers are, nothing to tap. */
      <article
        key={r.event_id}
        className={`${styles.event} ${a.answer}`}
        aria-label={t("hqConsole.report.label")}
        data-testid="ask-batch-report"
        data-reason={r.reason}
      >
        <AnswerHead contact="off" />
        <BatchReport
          report={r}
          textClass={`${styles.eventText} ${a.text}`}
          open={(key, title) => (
            <Link
              className={styles.openSession}
              to={matchRoute(key)}
              aria-label={t("hqConsole.open.named", { title })}
              data-testid="ask-batch-open"
            >
              {t("hqConsole.open.open")}
            </Link>
          )}
        />
      </article>
    ));

  /** The newest turn is where the operator is looking: keep the thread scrolled to it, as a chat
   *  does — when a turn is added, the conversation changes, or the operator was already at the
   *  bottom. A BACKGROUND re-read (cards, polling) never pulls someone reading earlier turns away. */
  // What a step's session key or mission id reads as (#2076): the titles this conversation
  // already holds — its answers' matches and its cards. Anything else shows as stored.
  const titles = useMemo(() => {
    const out = new Map<string, string>();
    for (const t of turns) {
      for (const m of [...t.matches, ...(t.lookedUp ?? [])]) if (m.title) out.set(m.id, m.title);
      for (const m of t.missions) if (m.title) out.set(m.id, m.title);
      for (const p of t.proposals) if (p.kind === "nudge" && p.title) out.set(p.key, p.title);
    }
    return out;
  }, [turns]);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const atBottom = useRef(true);
  const shown = useRef<{ cid: string | null; count: number }>({ cid: null, count: 0 });
  useLayoutEffect(() => {
    const el = paneRef.current;
    const moved = shown.current.cid !== cid || shown.current.count !== turns.length;
    shown.current = { cid, count: turns.length };
    if (el && turns.length && (moved || atBottom.current)) el.scrollTop = el.scrollHeight;
  }, [turns, cid]);

  // ESC STOPS — only from inside HQ (a terminal beside it keeps its own Esc), only when no dialog
  // or list is open over it (theirs first), and never an Esc that belongs to an IME composition.
  useEffect(() => {
    if (!canStop || !visible) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if (e.isComposing || e.keyCode === 229) return;
      const root = paneRef.current?.parentElement;
      if (!root) return;
      const target = e.target instanceof Node ? e.target : null;
      const inside = target !== null && root.contains(target);
      if (!inside && target !== document.body && target !== document.documentElement) return;
      if (surfaceOver(root)) return;
      e.preventDefault();
      e.stopPropagation(); // the panel's own Escape (close HQ) stands down while a turn runs
      void stopTurn();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [canStop, visible, stopTurn]);

  /** One card as the thread draws it — in its turn, or in a step list's slot (#2251). */
  const renderCard = (p: AskProposalCard, siblings: AskProposalCard[]) =>
    p.kind === "session" ? (
      <SessionCard
        // A new starting value (the card asks again) starts the control afresh.
        key={`${p.action_id}:${p.bypass_default}`}
        p={p}
        deciding={deciding.has(p.action_id)}
        error={said(t, cardErrors.get(p.action_id)) || null}
        onStart={(bypass) => void decideSession(p.action_id, "start", bypass)}
        onDismiss={() => void decideSession(p.action_id, "dismiss", false)}
        ways={
          p.session_key ? (
            <>
              <Link
                className={styles.openSession}
                to={matchRoute(p.session_key)}
                aria-label={t("hqConsole.session.open", { title: p.title })}
                data-testid="ask-session-open"
              >
                {t("hqConsole.open.open")}
              </Link>
              {canMap ? (
                <button
                  type="button"
                  className={styles.openSession}
                  aria-label={t("hqConsole.session.openInMap", { title: p.title })}
                  disabled={
                    !map?.openKeys.has(p.session_key) && (map?.room ?? 0) < 1
                  }
                  onClick={() =>
                    openInMap([{ id: p.session_key, title: p.title, why: "" }])
                  }
                  data-testid="ask-session-map"
                >
                  {t("hqConsole.open.inMap")}
                </button>
              ) : null}
            </>
          ) : null
        }
      />
    ) : p.kind === "message" ? (
      <MessageCard
        key={p.action_id}
        p={p}
        deciding={deciding.has(p.action_id)}
        error={said(t, cardErrors.get(p.action_id)) || null}
        onSend={() => void decideMessage(p.action_id, "send")}
        onDismiss={() => void decideMessage(p.action_id, "dismiss")}
      />
    ) : p.kind === "command" ? (
      <CommandCard
        key={p.action_id}
        p={p}
        deciding={deciding.has(p.action_id)}
        error={said(t, cardErrors.get(p.action_id)) || null}
        onRun={() => void decideCommand(p.action_id, "confirm")}
        onDismiss={() => void decideCommand(p.action_id, "dismiss")}
        onStop={() => void decideCommand(p.action_id, "stop")}
      />
    ) : p.kind === "operation" ? (
      <Fragment key={p.action_id}>
        {/* Several specialist cards drawn together (#1938: a turn's, or one step's batch, #2251)
            fold: a tally above the first, then one row each. */}
        {foldable(siblings).get(p.action_id) === 1 ? <FoldTally proposals={siblings} /> : null}
        <OperationCard
          p={p}
          deciding={deciding.has(p.action_id)}
          error={said(t, cardErrors.get(p.action_id)) || null}
          onConfirm={(inputs) => void decideOperation(p.action_id, "confirm", inputs)}
          onDismiss={() => void decideOperation(p.action_id, "dismiss")}
          onUndo={() => void undoOperation(p.action_id)}
          onAskAgain={configured ? () => void ask(askAgainText(p), []) : undefined}
          watch={p.op.startsWith("playbook.") ? watch : ""}
          fold={foldable(siblings).get(p.action_id)}
        />
      </Fragment>
    ) : (
      <NudgeCard
        key={p.action_id}
        p={p}
        deciding={deciding.has(p.action_id)}
        onApprove={() => void decide(p.action_id, true)}
        onDismiss={() => void decide(p.action_id, false)}
      />
    );
  // #2251: the cards a step list draws (its current step's, in its slot) and the cards HQ
  // replaced (the card that took a replaced one's place carries its Changed line) are not drawn
  // in their turn.
  const stepCards = new Set(stepLists.flatMap((l) => l.steps.flatMap((x) => x.cards)));
  const hiddenCard = (p: AskProposalCard) =>
    stepCards.has(p.action_id) ||
    ((p.kind === "session" ||
      p.kind === "operation" ||
      p.kind === "message" ||
      p.kind === "command") &&
      p.state === "dismissed" &&
      Boolean(p.replaced_by));
  const cardsById = new Map(turns.flatMap((t) => t.proposals.map((p) => [p.action_id, p] as const)));
  const discussStep = (n: number) => {
    setPrefill((cur) => ({ key: (cur?.key ?? 0) + 1, text: t("hqConsole.steps.discussPrefix", { n: String(n) }) }));
    window.setTimeout(() => inputRef.current?.focus(), 0);
  };
  /** Each time the console comes into view (the sidebar opening; the page is always in view), the
   *  hints get a new set (#2265): the sidebar stays MOUNTED while closed, so a remount alone would
   *  show the same three on every reopen. Adjusted while rendering, as React prescribes. */
  const [opens, setOpens] = useState(0);
  const [hintsInView, setHintsInView] = useState(visible);
  if (visible !== hintsInView) {
    setHintsInView(visible);
    if (visible) setOpens((n) => n + 1);
  }
  /** A hint (#2265) fills the EMPTY composer and focuses it, caret at the end. Never sends: the
   *  hints are disabled while a draft is in the box, so `prefill` only ever lands in an empty one. */
  const pickHint = (text: string) => {
    if (hasDraft) return;
    setPrefill((cur) => ({ key: (cur?.key ?? 0) + 1, text }));
    window.setTimeout(() => {
      const el = inputRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(el.value.length, el.value.length);
    }, 0);
  };
  const endSteps = async (listId: string) => {
    if (!cid || stepsEnding) return;
    setStepsEnding(true);
    setStepsError(null);
    try {
      await api.askEndSteps(cid, listId);
    } catch (e) {
      setStepsError(e instanceof Error ? e.message : keep("hqConsole.steps.endFailed"));
    } finally {
      setStepsEnding(false);
      void load(cid);
    }
  };
  /** Where a list is drawn: under the newest turn that changed it, or that asked for the card of
   *  one of its steps (#2475). Both are the server's records, so a reload draws the same. */
  const drawnAt = (l: AskStepList) => {
    const from = turns.findIndex((t) => t.id === l.drawn_at_turn);
    const asked = turns.findLastIndex(
      (t) => Boolean(t.createCard) && l.steps.some((x) => x.sid === t.createCard),
    );
    return asked > from ? turns[asked].id : l.drawn_at_turn;
  };
  const stepsDrawnAt = (turnId: string) => stepLists.some((l) => drawnAt(l) === turnId);
  /** "step 2's card", by the step's number as the list is now. */
  const askedStep = (sid: string) => {
    const step = stepLists.flatMap((l) => l.steps).find((x) => x.sid === sid);
    return step
      ? t("hqConsole.steps.askedFor", { n: String(step.n) })
      : t("hqConsole.steps.askedForAny");
  };
  const questionOf = (t: AskTurn) =>
    t.ask ? (
      <QuestionCard
        ask={t.ask}
        disabled={busy || !configured}
        onAnswer={(r) =>
          "option" in r
            ? void ask(t.ask!.options[r.option], [], {
                answers: t.ask!.question_id,
                option: r.option,
              })
            : void ask(r.text, [], { answers: t.ask!.question_id })
        }
      />
    ) : null;
  const stepListsAt = (turnId: string) =>
    stepLists.map((l) =>
      drawnAt(l) === turnId ? (
        <StepList
          key={l.id}
          list={l}
          renderCard={(id, slot) => {
            const p = cardsById.get(id);
            const siblings = slot.flatMap((x) => cardsById.get(x) ?? []);
            return p ? renderCard(p, siblings) : null;
          }}
          onDiscuss={(step) => discussStep(step.n)}
          emptyOf={(step) =>
            emptySlot(l, step, {
              writing: turns.some((t) => t.pending && !t.error && t.createCard === step.sid),
              attempt: creating,
              uncertain: uncertainCard,
            })
          }
          refusal={creating?.state === "refused" ? said(t, creating.detail) : ""}
          canCreate={configured && !busy}
          onCreate={(step) => void createCard(l, step.sid)}
          focusSid={stepFocus}
          onEnd={() => void endSteps(l.id)}
          ending={stepsEnding}
          error={said(t, stepsError) || null}
        />
      ) : l.created_turn === turnId ? (
        <StepsMoved key={`${l.id}:moved`} />
      ) : null,
    );

  // Home (#2850): the empty thread on HQ's page. A conversation being read is not empty yet, and
  // one that only holds a staged file still is.
  const atHome = home && turns.length === 0 && (cid === null || hydrated === cid) ? home : null;

  return (
    <div
      className={`${styles.threadCol} ${a.col} ${chrome === "page" ? a.colWide : ""} ${atHome ? a.colHome : ""}`}
      data-testid="ask-col"
      data-home={atHome ? "" : undefined}
    >
      {atHome ? null : (
      <header
        className={`${a.measure} ${a.head} ${contact ? a.headContact : ""}`}
        data-testid="ask-head"
        data-contact={contact ? contact.id : "off"}
      >
        {/* #1525: [portrait] [HQ + the contact's name / picker · + · ×]. Off keeps one row. */}
        {contact ? (
          // The scan frame (#1531): decorative, Full only, paused with the ambient pause.
          <span className={`${a.portraitFrame} nj-ambient`} aria-hidden="true">
            <HqPortrait
              contact={contact}
              playing={visible}
              className={a.headPortrait}
              testId="hq-head-portrait"
            />
          </span>
        ) : null}
        <div className={a.headMain}>
        <div className={a.who}>
          <h2 className={a.title}>{t("hqConsole.head.title")}</h2>
          {contact ? (
            <span className={a.whoName} data-testid="hq-head-name">
              {contact.name}
            </span>
          ) : null}
        </div>
        <div className={a.headTools}>
        {onBack ? (
          <button
            type="button"
            className={a.back}
            aria-label={t("hqConsole.head.back")}
            onClick={onBack}
            data-testid="ask-back"
          >
            <ChevronLeft size={18} aria-hidden="true" />
          </button>
        ) : null}
        {chrome === "sidebar" ? (
          <AskSwitcher
            conversations={conversations}
            currentId={cid}
            currentTitle={title || (turns[0]?.question ?? "")}
            onOpen={() => void refreshList()}
            onPick={(id) => {
              if (id !== cidRef.current) openConversation(id);
            }}
          />
        ) : (
          <span className={a.pageTitle} data-testid="ask-page-title">
            {title || turns[0]?.question || t("hqConsole.head.newConversation")}
          </span>
        )}
        {startedByHq && cid !== null ? (
          <Link
            className={a.startedTag}
            to={settingsPath("ai-hq", startedByHq === "proactive" ? "hq-proactive-h" : "hq-initiative-h")}
            title={
              startedByHq === "proactive"
                ? t("hqConsole.head.startedProactive")
                : t("hqConsole.head.startedInitiative")
            }
            data-testid="ask-started-tag"
          >
            {t("hqConsole.startedBy.tag")}
          </Link>
        ) : null}
        {/* Calling HQ (#1397): a call from here continues THIS conversation by voice. On HQ's page
            the composer carries it (#2850). */}
        {chrome === "sidebar" ? (
          <CallButton variant="icon" testId="ask-call" conversationId={cid} beforeStart={leaveDrawerForCall} />
        ) : null}
        <button
          type="button"
          className={a.newBtn}
          aria-label={t("hqConsole.head.delete")}
          disabled={cid === null}
          onClick={(e) => {
            setDeleteError(null);
            setConfirmDelete(e.currentTarget);
          }}
          data-testid="ask-delete"
          title={t("hqConsole.head.delete")}
        >
          <Trash2 size={17} aria-hidden="true" />
        </button>
        {chrome === "sidebar" ? (
          <button
            type="button"
            className={a.newBtn}
            aria-label={t("hqConsole.head.newConversation")}
            disabled={turns.length === 0}
            onClick={startNew}
            data-testid="ask-new"
            title={t("hqConsole.head.newConversation")}
          >
            <Plus size={18} aria-hidden="true" />
          </button>
        ) : null}
        {onOpenPage ? (
          <button
            type="button"
            className={a.newBtn}
            aria-label={t("hqConsole.head.openPage")}
            // A draft or a staged file is never carried across or lost (#1776).
            disabled={hasDraft}
            title={hasDraft ? t("hqConsole.head.openPageDraft") : t("hqConsole.head.openPage")}
            onClick={() => onOpenPage(cidRef.current)}
            data-testid="ask-open-page"
          >
            <Maximize2 size={16} aria-hidden="true" />
          </button>
        ) : null}
        {onClose ? (
          <button
            ref={closeRef}
            type="button"
            className={a.back}
            aria-label={t("hqConsole.head.close")}
            onClick={onClose}
            data-testid="ask-close"
          >
            <X size={18} aria-hidden="true" />
          </button>
        ) : null}
        </div>
        </div>
      </header>
      )}
      {/* HQ's tasks (#2103), directly under the sidebar's head: only while ANOTHER conversation
          has something to act on — this one's running turn, queue and question are already in
          the thread below. On HQ's page the strip heads the conversation list instead. */}
      {chrome === "sidebar" && visible ? <HqTasksStrip host="sidebar" exceptCid={cid} /> : null}
      {confirmDelete ? (
        <ConfirmDialog
          tag={t("hqConsole.delete.tag")}
          title={t("hqConsole.delete.title", {
            title: title || turns[0]?.question || t("hqConsole.delete.thisConversation"),
          })}
          confirmLabel={deleting ? t("hqConsole.delete.deleting") : t("hqConsole.delete.confirm")}
          danger
          busy={deleting}
          onCancel={() => setConfirmDelete(null)}
          onConfirm={() => void deleteCurrent()}
          returnFocusTo={confirmDelete}
        >
          <p>{t("hqConsole.delete.body")}</p>
          {deleteError ? (
            <p role="alert" data-testid="ask-delete-error">
              {said(t, deleteError)}
            </p>
          ) : null}
        </ConfirmDialog>
      ) : null}
      <div
        className={styles.pane}
        ref={paneRef}
        data-testid="ask-pane"
        onScroll={(e) => {
          const el = e.currentTarget;
          atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 40;
        }}
      >
        {atHome ? (
          <div className={a.measure} data-testid="ask-empty">
            {atHome.greeting}
            {atHome.setup}
          </div>
        ) : turns.length === 0 ? (
          <div className={`${a.measure} ${a.intro}`} data-testid="ask-empty">
            <p className={a.greeting}>{t("hqConsole.empty.greeting")}</p>
            {configured ? (
              /* Keyed by thread and by each time the console comes into view: New conversation
                 and every reopen of the sidebar remount it, so each open shows a new set. */
              <HqHints key={`${thread}:${opens}`} locked={hasDraft} onPick={pickHint} />
            ) : null}
            {!configured ? (
              <p className={a.needsEndpoint} data-testid="ask-needs-endpoint">
                {rich(t("hqConsole.empty.needsEndpoint"), [
                  (x) => <Link to={settingsPath("ai-endpoint")}>{x}</Link>,
                ])}
              </p>
            ) : null}
          </div>
        ) : (
          <div
            className={`${a.measure} ${styles.paneAtBottom}`}
            data-testid="ask-turns"
          >
            {turns.map((turn) => (
              <div key={turn.id} data-testid="ask-turn">
                {turn.startedBy !== undefined && turn.startedBy !== null ? (
                  /* A turn HQ started itself (#2726): the server's note, never the Commander's
                     words — the trigger in fixed copy, and the instruction it ran on. */
                  <div className={a.continuation} data-testid="ask-started-by-hq">
                    <span aria-hidden="true">↻</span>
                    <b>{t("hqConsole.startedBy.tag")}</b>
                    <span>
                      {"proactive" in turn.startedBy
                        ? ` ${t("hqConsole.startedBy.proactive", {
                            why: STARTED_BY[turn.startedBy.trigger] ? t(STARTED_BY[turn.startedBy.trigger]) : "",
                          })}`
                        : ` ${t("hqConsole.startedBy.initiative", {
                            why: STARTED_BY[turn.startedBy.trigger]
                              ? t(STARTED_BY[turn.startedBy.trigger])
                              : t("hqConsole.startedBy.instruction"),
                            revision: String(turn.startedBy.revision),
                          })}`}
                    </span>
                  </div>
                ) : turn.continuation ? (
                  /* HQ continuing after a confirmed card (#1950): the server's note, never the
                     Commander's words — a slim line in fixed copy, never a "You" bubble. */
                  <div className={a.continuation} data-testid="ask-continuation">
                    <span aria-hidden="true">↳</span>
                    <b>{turn.createCard ? askedStep(turn.createCard) : t("hqConsole.continuation.afterConfirm")}</b>
                    <span>
                      {turn.createCard ? t("hqConsole.continuation.creates") : t("hqConsole.continuation.continues")}
                    </span>
                  </div>
                ) : (
                  <article
                    className={`${styles.event} ${a.you} ${turn.queue ? a.youQueued : ""}`}
                    aria-label={
                      turn.queue ? t("hqConsole.you.queued", { state: queueLabel(turn.queue) }) : t("hqConsole.you.label")
                    }
                    data-queue={turn.queue ?? undefined}
                  >
                    <div className={`${styles.eventHead} ${a.label}`}>
                      {t("hqConsole.you.label")}
                      {turn.from ? (
                        <span data-testid="ask-from"> {t("hqConsole.you.from", { via: MESSENGER[turn.from] })}</span>
                      ) : null}
                    </div>
                    <div className={`${styles.eventText} ${a.text}`}>{turn.question}</div>
                    <AttachmentList
                      cid={cid ?? null}
                      attachments={turn.attachments}
                      expanded={turn.pending || turn.live === true}
                    />
                  </article>
                )}
                {turn.queue ? (
                  /* A question that waits, or never ran (#2103): the Commander's bubble with its
                     state beneath it, and no answer of HQ's. */
                  <div
                    className={`${a.queueLine} ${turn.queue === "not_started" ? a.queueWarn : ""}`}
                    data-testid="ask-queue-line"
                  >
                    <span role="status">{queueLabel(turn.queue)}</span>
                    {turn.queue === "queued" ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <button
                          type="button"
                          className={a.queueAct}
                          disabled={withdrawing.has(turn.id)}
                          onClick={() => void withdrawTurn(turn.id)}
                          aria-label={t("hqConsole.queue.withdrawLabel", { question: turn.question.slice(0, 80) })}
                          data-testid="ask-withdraw"
                        >
                          {t("hqConsole.queue.withdraw")}
                        </button>
                      </>
                    ) : null}
                    {turn.queue === "not_started" ? (
                      <>
                        <span aria-hidden="true">·</span>
                        <button
                          type="button"
                          className={a.queueAct}
                          disabled={!configured || offer === "full" || (busy && offer === "idle")}
                          onClick={() => void sendFromBox(turn.question, [])}
                          aria-label={t("hqConsole.queue.resendLabel", { question: turn.question.slice(0, 80) })}
                          data-testid="ask-resend"
                        >
                          {t("hqConsole.queue.resend")}
                        </button>
                      </>
                    ) : null}
                  </div>
                ) : (
                <article
                  className={`${styles.event} ${a.answer}`}
                  aria-label={t("hqConsole.answer.label", { name: speakerName(hqRoster, turn.contact, t) })}
                  aria-busy={turn.pending}
                  data-speaker={turn.contact}
                >
                  <AnswerHead contact={turn.contact} />
                  {/* Persona line → process row → answer (#2076). The row shows while the turn
                      runs and stays above the answer once it did anything. */}
                  {turn.pending || turn.stopped || turn.process.count > 0 || turn.process.steps.length > 0 ? (
                    <AskProcess
                      process={turn.process}
                      running={turn.pending && !turn.error}
                      stopped={turn.stopped}
                      stopping={turn.stopping === true}
                      step={turn.step}
                      titles={titles}
                    />
                  ) : null}
                  {turn.answer !== null ? (
                    <>
                      <RevealText
                        className={`${styles.eventText} ${a.text} ${a.md}`}
                        text={turn.answer}
                        testId="ask-answer"
                        instant={!turn.live}
                        streaming={turn.pending}
                        markup={blockMarkup}
                      />
                      {/* What HQ put on screen (#2102): directly under the answer. */}
                      <AskShown shows={turn.shows} />
                      {/* Missions first, then sessions — each group labelled only when there
                          are missions, so a sessions-only answer reads as it did before #1069. */}
                      {turn.missions.length > 0 ? (
                        <>
                          <div className={`${styles.eventHead} ${a.label} ${a.group}`}>
                            {t("hqConsole.answer.missions")}
                          </div>
                          {turn.missions.map((m) => (
                            <div
                              key={m.id}
                              className={`${styles.matchRow} ${a.arrive}`}
                              data-testid="ask-mission-match"
                            >
                              <div className={styles.matchBody}>
                                <div className={`${styles.eventText} ${a.text}`}>{m.title}</div>
                                {m.why ? (
                                  <div className={`${styles.objReason} ${a.reason}`}>{m.why}</div>
                                ) : null}
                              </div>
                              <Link
                                className={styles.openSession}
                                to={missionLink(m.id)}
                                aria-label={t("hqConsole.answer.openMissionNamed", { title: m.title })}
                              >
                                {t("hqConsole.answer.openMission")}
                              </Link>
                            </div>
                          ))}
                          {turn.matches.length > 0 ? (
                            <div className={`${styles.eventHead} ${a.label} ${a.group}`}>
                              {t("hqConsole.answer.sessions")}
                            </div>
                          ) : null}
                        </>
                      ) : null}
                      {/* The matched sessions, each with why it matched and a way in. An answer
                          that names a session the operator cannot reach is half an answer. */}
                      {turn.matches.map((m) => (
                        <div
                          key={m.id}
                          className={`${styles.matchRow} ${a.arrive}`}
                          data-testid="ask-match"
                        >
                          <div
                            className={`${styles.matchBody}${canMap ? ` ${a.matchBody}` : ""}`}
                          >
                            <div className={`${styles.eventText} ${a.text}`}>
                              {m.title}
                              {needsYou?.has(m.id) ? (
                                <span className={a.needsTag} data-testid="ask-match-needs-you">
                                  <span className={a.needsDot} aria-hidden="true" />
                                  {t("hqConsole.answer.needsYou")}
                                </span>
                              ) : null}
                            </div>
                            {m.why ? (
                              <div className={`${styles.objReason} ${a.reason}`}>{m.why}</div>
                            ) : null}
                          </div>
                          {needsYou?.has(m.id) && onDetails ? (
                            <button
                              type="button"
                              className={a.detailsBtn}
                              aria-label={t("hqConsole.answer.details", { title: m.title })}
                              onClick={() => onDetails(m.id)}
                            >
                              <Info size={16} aria-hidden="true" />
                            </button>
                          ) : null}
                          <span className={a.opens} data-testid="ask-match-opens">
                            <Link
                              className={styles.openSession}
                              to={matchRoute(m.id)}
                              aria-label={t("hqConsole.open.named", { title: m.title })}
                              data-testid="ask-match-open"
                            >
                              {t("hqConsole.open.open")}
                            </Link>
                            {canMap ? (
                              <button
                                type="button"
                                className={styles.openSession}
                                aria-label={t("hqConsole.map.openNamed", { title: m.title })}
                                title={
                                  map?.openKeys.has(m.id)
                                    ? t("hqConsole.map.alreadyOpen")
                                    : map && map.room < 1
                                      ? t("hqConsole.map.full")
                                      : t("hqConsole.map.openWindow")
                                }
                                disabled={
                                  !map?.openKeys.has(m.id) && (map?.room ?? 0) < 1
                                }
                                onClick={() => openInMap([m])}
                                data-testid="ask-match-map"
                              >
                                {t("hqConsole.open.inMap")}
                              </button>
                            ) : null}
                          </span>
                        </div>
                      ))}
                      {canMap && map && map.hostable === true && turn.matches.length > 1
                        ? (() => {
                            const { take, left } = mapBatch(
                              turn.matches,
                              map.openKeys,
                              map.room,
                            );
                            return (
                              <div className={a.batch}>
                                <button
                                  type="button"
                                  className={styles.openSession}
                                  disabled={take.length === 0}
                                  onClick={() => openInMap(take)}
                                  title={
                                    left > 0
                                      ? t("hqConsole.map.roomFor", {
                                          n: String(take.length),
                                          total: String(turn.matches.length),
                                        })
                                      : t("hqConsole.map.allWindows", { total: String(turn.matches.length) })
                                  }
                                  data-testid="ask-match-map-all"
                                >
                                  {left > 0
                                    ? t("hqConsole.map.openSome", {
                                        n: String(take.length),
                                        total: String(turn.matches.length),
                                      })
                                    : t("hqConsole.map.openAll", { total: String(turn.matches.length) })}
                                </button>
                              </div>
                            );
                          })()
                        : null}
                    </>
                  ) : null}
                  {/* …and under a turn with no answer (running, stopped, failed) just the same. */}
                  {turn.answer === null ? <AskShown shows={turn.shows} /> : null}
                  {turn.error ? (
                    <div className={`${styles.objStale} ${a.errorRow}`} data-testid="ask-error">
                      {said(t, turn.error)}
                    </div>
                  ) : null}
                  {/* Cards are the server's records, not part of the answer text: a turn that
                      staged a proposal and then failed still shows the live decision. */}
                  {stepsDrawnAt(turn.id) ? null : questionOf(turn)}
                  {(() => {
                    const shownCards = turn.proposals.filter((p) => !hiddenCard(p));
                    return shownCards.map((p) => renderCard(p, shownCards));
                  })()}
                  {cid && liveSubagents.rows.some((r) => r.turn_id === turn.id) ? (
                    <SubagentGroup
                      cid={cid}
                      turnId={turn.id}
                      rows={liveSubagents.rows}
                      taskN={liveSubagents.rows.find((r) => r.turn_id === turn.id)?.task_n}
                      onChanged={liveSubagents.refresh}
                    />
                  ) : null}
                </article>
                )}
                {stepListsAt(turn.id)}
                {/* A turn that drew the steps asks its question AFTER them: the plan first, then
                    what HQ needs from the Commander, last, right above the composer. */}
                {stepsDrawnAt(turn.id) ? questionOf(turn) : null}
                {reportsAt(turn.id)}
              </div>
            ))}
            {reportsAt("")}
            <FollowingBlock
              rows={rows}
              busy={(key) => unfollowing.has(key)}
              onUnfollow={(key) => void unfollow(key)}
              open={(r) => (
                <Link
                  className={styles.openSession}
                  to={matchRoute(r.key)}
                  aria-label={t("hqConsole.open.named", { title: r.title || t("hqConsole.open.theSession") })}
                  data-testid="ask-follow-open"
                >
                  {t("hqConsole.open.open")}
                </Link>
              )}
            />
            {followsExhausted ? (
              <p className={a.followNotice} role="note" data-testid="ask-follow-exhausted">
                {t("hqConsole.follow.exhausted")}
              </p>
            ) : null}
          </div>
        )}
      </div>
      {/* THE COMPOSER, DOCKED — the mission thread's #942 dock, on the bottom edge at every
          height, under the same centred measure as the thread. */}
      <div className={styles.composerDock} hidden={Boolean(atHome?.setup)}>
        <div className={a.measure}>
          <AskComposer
            model={model}
            placeholder={atHome ? t("hqConsole.composer.placeholderHome") : undefined}
            call={
              chrome === "page" ? (
                <CallButton
                  variant="composer"
                  testId="ask-call"
                  conversationId={cid}
                  beforeStart={leaveDrawerForCall}
                />
              ) : null
            }
            configured={configured}
            // While a turn runs Send QUEUES (#2103): it is busy only when it can do neither.
            busy={offer === "open" ? false : busy}
            queueFull={offer === "full"}
            queueLine={line}
            onStop={canStop ? () => void stopTurn() : undefined}
            stopping={runningTurn?.stopping === true}
            onAsk={sendFromBox} // the outcome drives the composer's draft restore
            prefill={prefill}
        convKey={cid}
        uploadFile={async (file, secret) => {
          // The conversation is created by what the operator does in it — the first question or
          // the first file (#1707), never by New conversation. SINGLE-FLIGHT: several files
          // picked at once must not each create one (the last id would win and the rest would be
          // claimed against the wrong conversation).
          const gen = convGen.current;
          if (!ensureCid.current) {
            ensureCid.current = (async () => {
              let id = cidRef.current;
              if (id === null) {
                const c = await api.askNewConversation();
                if (!c?.id) throw new SaidError(keep("hqConsole.error.startRetry"));
                id = c.id;
                // A creation that settles after a switch/New must not install its id into the
                // new screen (#1720 round 3): it returns its id to ITS uploader and stays gone.
                if (gen === convGen.current) {
                  cidRef.current = id;
                  markLoaded(id);
                  setCid(id);
                  notify(id, "created");
                }
              }
              return id;
            })().catch((e) => {
              // A failed creation is never cached (#1720 review): the next file retries.
              if (gen === convGen.current) ensureCid.current = null;
              throw e;
            });
          }
          const id = await ensureCid.current;
          const { attachment } = await api.askUploadAttachment(id, file, secret);
          return { attachment, cid: id };
        }}
        discardFile={(cid, attachment) => {
          // Discarded against the CID the file was UPLOADED to, never whatever is on screen now
          // (#1720 round 3): after A→B the id means nothing in B, and after New there is no B.
          // Retried until it lands, with a visible pending count while it has not (#1720 round 5).
          return discardWithRetry(cid, attachment.id, (d) =>
            setCleanupPending((n) => Math.max(0, n + d)),
          );
        }}
        cleanupPending={cleanupPending}
            inputRef={inputRef}
            onDraftChange={setHasDraft}
            threadKey={thread}
          />
        </div>
      </div>
      {atHome ? (
        <div className={`${a.measure} ${a.homeBelow}`} data-testid="hq-home-below">
          {/* Mounted only in view: their polls stop behind Notifications and a thread. */}
          {visible ? atHome.needs : null}
          {atHome.setup ? null : (
            <HqHints key={`${thread}:${opens}`} locked={hasDraft} onPick={pickHint} plain />
          )}
          {visible ? atHome.foot : null}
        </div>
      ) : null}
    </div>
  );
}
