/** The mission thread's rows, drawn from `threadRow` (#967 P4, #966 P2).
 *
 *  - **Conversation stays a message**: an `article` named for its speaker, in the boxed style it had.
 *  - **A state change is a centred row**: the time, then the from and to chips between two hairlines.
 *    The chips are the header's own (`stateChip`, the rail's dot and label from `missionState.ts`), so
 *    `dispatching` reads "starting" in all three places.
 *  - **A plan is one compact row** with its brief behind Show brief; an edit names the fields it
 *    changed; a planning outcome is one quiet row with its reason.
 *  - **An `error` event is one compact row**: an alert icon and its own text in `--danger-text`, with
 *    the time. Its only writer is a mission question that could not be asked or delivered, so it has
 *    no chips and no actions, and it is a labelled group rather than a live alert.
 *  - **A start that failed is a block** with a 3px `--status-down` edge: the chips, the server's
 *    plain-language message, and the technical detail in mono under it. Only the newest failure of a
 *    mission that is still `failed` offers actions: Start again when the DETAIL allows it, Open
 *    session when the event names one, and Why no retry? otherwise. Older failures are the record.
 *
 *  Everything is rendered as text; nothing from `meta` is printed wholesale. */
import {
  ArrowRight,
  ChevronRight,
  CircleAlert,
  CirclePause,
  FileText,
  ListChecks,
  Pencil,
  RotateCw,
  Send,
  Terminal,
} from "lucide-react";
import { useId, useState } from "react";
import { Link } from "react-router-dom";

import type {
  Mission,
  MissionEvent,
  MissionObjective,
  PulseAskMatch,
} from "../../types/api";

import { said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import action from "../ui/actionButton.module.css";
import styles from "./mission.module.css";
import { missionDotClass, missionStateLabel } from "./missionState";
import {
  checklistSummary,
  latestFailedStartSeq,
  sessionRoute,
  threadRow,
  type ThreadRow,
} from "./missionThread";
import th from "./missionThread.module.css";
import d from "./direction.module.css";
import type { StartAgain } from "./useStartAgain";

function Time({ at }: { at: number }) {
  // A row without a usable time draws none rather than throwing (an Invalid Date's toISOString
  // throws, and one row must never take the console down).
  if (!Number.isFinite(at)) return null;
  const d = new Date(at * 1000);
  return (
    <time className={th.time} dateTime={d.toISOString()}>
      {d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
    </time>
  );
}

function StateChip({ state, testId }: { state: string; testId: string }) {
  return (
    <span
      className={`${styles.stateChip} ${state === "failed" ? styles.stateChipFailed : ""} ${th.chip}`}
      data-testid={testId}
    >
      <span
        className={`${styles.dot} ${missionDotClass(state)} ${styles.chipDot}`}
        aria-hidden="true"
        data-testid="state-chip-dot"
      />
      {missionStateLabel(state)}
    </span>
  );
}

function Transition({ from, to }: { from: string; to: string }) {
  return (
    <>
      <StateChip state={from} testId="state-chip-from" />
      <ArrowRight size={13} className={th.arrow} aria-hidden="true" />
      <StateChip state={to} testId="state-chip-to" />
    </>
  );
}

function transitionName(t: ReturnType<typeof useT>, from: string, to: string) {
  return t("missions.thread.transition", { from: missionStateLabel(from), to: missionStateLabel(to) });
}

function MessageRow({ event, who }: { event: MissionEvent; who: string }) {
  const t = useT();
  const speaker = who === "You" ? t("missions.thread.you") : who === "Answer" ? t("missions.thread.answer") : who;
  const meta = (event.meta ?? {}) as { matches?: PulseAskMatch[] };
  const matches = Array.isArray(meta.matches) ? meta.matches : [];
  const text = event.text?.trim() ? event.text : null;
  return (
    <article
      className={`${styles.event} ${who === "You" ? styles.eventOperator : ""}`}
      aria-label={speaker}
    >
      <div className={styles.eventHead}>
        <span>{speaker}</span>
        <Time at={event.at} />
      </div>
      {text ? <div className={styles.eventText}>{text}</div> : null}
      {matches.map((m) => (
        <div key={m.id} className={styles.matchRow} data-testid="ask-match">
          <div className={styles.matchBody}>
            <div className={styles.eventText}>{m.title}</div>
            {m.why ? <div className={styles.objReason}>{m.why}</div> : null}
          </div>
          <Link
            className={styles.openSession}
            to={sessionRoute(m.id)}
            aria-label={t("missions.thread.jumpIntoAria", { title: m.title })}
          >
            {t("missions.thread.jumpIn")}
          </Link>
        </div>
      ))}
    </article>
  );
}

function FailureBlock({
  event,
  row,
  actions,
}: {
  event: MissionEvent;
  row: Extract<ThreadRow, { type: "failure" }>;
  actions: StartAgain | null;
}) {
  const t = useT();
  const [whyOpen, setWhyOpen] = useState(false);
  const reasonId = useId();
  const eligible = actions?.eligible === true;
  return (
    <div
      className={th.failure}
      role="group"
      aria-label={t("missions.thread.failureAria", { transition: transitionName(t, row.from, row.to) })}
      data-testid="thread-failure"
    >
      <div className={th.failHead}>
        <Transition from={row.from} to={row.to} />
        <Time at={event.at} />
      </div>
      <p className={th.failMessage} data-testid="thread-failure-message">
        {row.message}
      </p>
      {row.detail ? (
        <p className={th.failDetail} data-testid="thread-failure-detail">
          {row.detail}
        </p>
      ) : null}
      {actions ? (
        <>
          <div className={th.failActions} data-testid="thread-failure-actions">
            {eligible ? (
              <button
                type="button"
                className={`${action.primary} ${th.failAction}`}
                disabled={actions.disabled}
                onClick={() => void actions.run()}
                data-testid="thread-start-again"
              >
                <RotateCw size={15} aria-hidden="true" />
                {t("missions.thread.startAgain")}
              </button>
            ) : null}
            {row.sessionKey ? (
              <Link
                className={`${action.ghost} ${th.failAction}`}
                to={sessionRoute(row.sessionKey)}
                data-testid="thread-open-session"
              >
                <Terminal size={15} aria-hidden="true" />
                {eligible ? t("missions.thread.openSessionLog") : t("missions.thread.openSession")}
              </Link>
            ) : null}
            {!eligible ? (
              <button
                type="button"
                className={th.why}
                aria-expanded={whyOpen}
                aria-controls={whyOpen ? reasonId : undefined}
                onClick={() => setWhyOpen((o) => !o)}
                data-testid="thread-why-no-retry"
              >
                {t("missions.thread.whyNoRetry")}
              </button>
            ) : null}
          </div>
          {!eligible && whyOpen ? (
            <p
              id={reasonId}
              className={th.reason}
              data-testid="thread-retry-reason"
            >
              {actions.reason ?? t("missions.thread.noRetryReason")}
            </p>
          ) : null}
          {actions.error ? (
            <p
              className={th.error}
              role="alert"
              data-testid="thread-start-again-error"
            >
              {said(t, actions.error)}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

function PlanRow({
  event,
  row,
  projectName,
  objectiveCount,
}: {
  event: MissionEvent;
  row: Extract<ThreadRow, { type: "plan" }>;
  projectName: (id: string) => string;
  objectiveCount: number | null;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const briefId = useId();
  return (
    <div
      className={th.box}
      role="group"
      aria-label={t("missions.thread.planReady")}
      data-testid="thread-plan"
    >
      <div className={th.line}>
        <FileText size={14} className={th.icon} aria-hidden="true" />
        <span className={th.lineText}>
          {t("missions.thread.planReady")}
          {row.projectId ? (
            <>
              <span className={th.sep}>·</span>
              <span className={th.mono}>{projectName(row.projectId)}</span>
            </>
          ) : null}
          {row.engine ? (
            <>
              <span className={th.sep}>·</span>
              <span className={th.mono}>{row.engine}</span>
            </>
          ) : null}
          {objectiveCount !== null ? (
            <>
              <span className={th.sep}>·</span>
              {t("missions.thread.objectiveCount", { count: objectiveCount, n: String(objectiveCount) })}
            </>
          ) : null}
        </span>
        <Time at={event.at} />
        {row.brief ? (
          <button
            type="button"
            className={th.disclosure}
            aria-expanded={open}
            aria-controls={open ? briefId : undefined}
            onClick={() => setOpen((o) => !o)}
          >
            {t("missions.thread.showBrief")}
            <ChevronRight
              size={13}
              aria-hidden="true"
              className={open ? th.chevronOpen : th.chevron}
            />
          </button>
        ) : null}
      </div>
      {open ? (
        <p id={briefId} className={th.brief} data-testid="thread-plan-brief">
          {row.brief}
        </p>
      ) : null}
    </div>
  );
}

/** A supervisor nudge that was typed (#983 P2, D4): one compact row naming the objective and whose
 *  words it was, with Show text revealing the delivered snapshot verbatim. */
/** The one-tap withdrawal of autonomous AI directions (#983 P4), with enough state to tell a save
 *  that FAILED from one still in flight. This is the control that stops unreviewed sending, so a
 *  silent failure would leave the operator believing they had turned it off when they had not. */
export interface AutoOff {
  turnOff: () => void;
  busy: boolean;
  error: Said | null;
}

function NudgedRow({
  event,
  row,
  objective,
  autoOff = null,
}: {
  event: MissionEvent;
  row: Extract<ThreadRow, { type: "nudged" }>;
  objective: string;
  /** Set only while the opt-in is on, so the turn-off sits on the row that proves why you might
   *  want it (#983 P4). */
  autoOff?: AutoOff | null;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const textId = useId();
  const auto = row.source === "ai_auto";
  const whose =
    row.source === "direction"
      ? t("missions.thread.whose.direction")
      : row.source === "default_nudge"
        ? t("missions.thread.whose.defaultNudge")
        : row.source === "ai_draft"
          ? t("missions.thread.whose.aiDraft")
          : auto
            ? t("missions.thread.whose.aiAuto")
            : null;
  return (
    <div
      className={th.box}
      role="group"
      aria-label={
        auto
          ? t("missions.thread.aiAutoAria", { objective })
          : t("missions.thread.nudgedAria", { objective })
      }
      data-testid="thread-nudged"
      data-source={row.source ?? ""}
    >
      <div className={th.line}>
        <Send size={14} className={th.icon} aria-hidden="true" />
        <span className={th.lineText}>
          {t("missions.thread.nudged")}
          <span className={th.sep}>·</span>
          <b className={d.threadStrong}>{objective}</b>
          {whose ? (
            <>
              <span className={th.sep}>·</span>
              {whose}
            </>
          ) : null}
          {auto && row.confidence !== undefined ? (
            <>
              <span className={th.sep}>·</span>
              <span data-testid="thread-nudged-confidence">
                {t("missions.thread.confidence", { conf: row.confidence.toFixed(2) })}
              </span>
            </>
          ) : null}
        </span>
        <Time at={event.at} />
        <button
          type="button"
          className={th.disclosure}
          aria-expanded={open}
          aria-controls={open ? textId : undefined}
          onClick={() => setOpen((o) => !o)}
          data-testid="thread-nudged-toggle"
        >
          {open ? t("missions.thread.hideText") : t("missions.thread.showText")}
          <ChevronRight
            size={13}
            aria-hidden="true"
            className={open ? th.chevronOpen : th.chevron}
          />
        </button>
        {/* ONE TAP OUT, on the row that proves why you might want it (#983 P4). Offered only on an
            autonomously sent row and only while the mode is still on — a historical row from a mode
            already switched off would offer to turn off something that is already off. */}
        {auto && autoOff ? (
          <button
            type="button"
            className={th.disclosure}
            onClick={autoOff.turnOff}
            disabled={autoOff.busy}
            data-testid="thread-turn-off-auto"
          >
            {autoOff.busy ? t("missions.thread.turningOff") : t("missions.thread.turnOffAuto")}
          </button>
        ) : null}
      </div>
      {auto && autoOff?.error ? (
        <p
          className={`${th.lineText} ${th.note}`}
          role="alert"
          data-testid="thread-turn-off-error"
        >
          {said(t, autoOff.error)}
        </p>
      ) : null}
      {open ? (
        <pre
          id={textId}
          className={d.threadTyped}
          data-testid="thread-nudged-text"
        >
          {row.text}
        </pre>
      ) : null}
    </div>
  );
}

/** A supervisor nudge that was not typed (#983 P2, D4): one quiet row with the server's reason. */
function HeldRow({
  event,
  row,
  objective,
}: {
  event: MissionEvent;
  row: Extract<ThreadRow, { type: "held" }>;
  objective: string;
}) {
  const t = useT();
  return (
    <div
      className={`${th.quiet} ${th.line}`}
      role="group"
      aria-label={
        row.draft
          ? t("missions.thread.draftNotSentAria", { objective })
          : t("missions.thread.heldAria", { objective })
      }
      data-testid="thread-held"
      data-draft={row.draft ? "true" : undefined}
    >
      <CirclePause size={14} className={th.icon} aria-hidden="true" />
      <span className={`${th.lineText} ${th.note}`}>
        {row.draft ? t("missions.thread.draftNotSent") : t("missions.thread.held")}
        <span className={th.sep}>·</span>
        <b className={d.threadStrong}>{objective}</b>
        <span className={th.sep}>·</span>
        <span data-testid="thread-held-reason">{row.reason}</span>
      </span>
      <Time at={event.at} />
    </div>
  );
}

/** The supervisor's completion proposal (#1063), with HOW each gate holds (#1088): observed by a
 *  probe, judged by the supervisor (with its confidence), or waived by you. A judgment is never
 *  folded into "observed" — it is a different kind of claim. Nothing here has been closed. */
function CompletionRow({
  event,
  row,
}: {
  event: MissionEvent;
  row: Extract<ThreadRow, { type: "completion" }>;
}) {
  const t = useT();
  const holds = row.gates > 0 && row.unmet === 0;
  const lines: Array<[string, string, number, string]> = [
    ["observed", t("missions.thread.completion.observed"), row.observed.length, row.observed.join(" · ")],
    [
      "judged",
      t("missions.thread.completion.judged"),
      row.judged.length,
      row.judged
        .map((j) => t("missions.thread.completion.judgedItem", { title: j.title, conf: j.confidence.toFixed(2) }))
        .join(" · "),
    ],
    ["waived", t("missions.thread.completion.waived"), row.waived.length, row.waived.join(" · ")],
  ];
  const open = row.outstandingCount;
  return (
    <div
      className={th.completion}
      role="group"
      aria-label={t("missions.thread.completion.aria")}
      data-testid="thread-completion"
    >
      <div className={th.completionHead}>
        <b>{t("missions.thread.completion.head")}</b>{" "}
        {holds
          ? t("missions.thread.completion.holds", { count: row.gates, n: String(row.gates) })
          : t("missions.thread.completion.unmet", { unmet: row.unmet, gates: row.gates })}
        <Time at={event.at} />
      </div>
      <dl className={th.completionHeld}>
        {lines.map(([id, label, n, what]) => (
          <div key={id} className={th.completionLine} data-testid={`thread-completion-${id}`}>
            <dt>{label}</dt>
            <dd>
              {n}
              {what ? ` · ${what}` : ""}
            </dd>
          </div>
        ))}
      </dl>
      {/* NON-GATING GOALS STILL OPEN (#1097 review 5040, finding 6). They do not block the
          proposal, but the operator closing the mission should see what is still undone. */}
      {open > 0 ? (
        <p className={th.completionOpen} data-testid="thread-completion-open">
          {row.outstanding.length
            ? t("missions.thread.completion.openList", {
                count: open,
                n: String(open),
                list: row.outstanding.join(" · "),
              })
            : t("missions.thread.completion.open", { count: open, n: String(open) })}
        </p>
      ) : null}
    </div>
  );
}

/** One timeline event in the thread. */
export function MissionThreadEvent({
  event,
  actions = null,
  projectName = (id) => id,
  objectiveCount = null,
  objectiveTitle,
  autoOff = null,
  arrive = false,
}: {
  event: MissionEvent;
  /** Set only on the newest failed start of a mission that is still failed. */
  actions?: StartAgain | null;
  projectName?: (id: string) => string;
  /** Set only on the newest plan: an older plan's checklist is not the one on screen. */
  objectiveCount?: number | null;
  /** The title of the objective a supervisor nudge was about, from the checklist on screen. */
  objectiveTitle?: (key: string | null) => string;
  /** Set only while autonomous AI directions are on (#983 P4). */
  autoOff?: AutoOff | null;
  /** The event arrived while the thread was on screen: it slides in and flashes once (#1573). */
  arrive?: boolean;
}) {
  const t = useT();
  const titleOf = objectiveTitle ?? ((key: string | null) => key ?? t("missions.thread.anObjective"));
  const row = threadRow(event);
  let body;
  switch (row.type) {
    case "message":
      body = <MessageRow event={event} who={row.who} />;
      break;
    case "state":
      body = (
        <div
          className={th.state}
          role="group"
          aria-label={t("missions.thread.stateChangeAria", { transition: transitionName(t, row.from, row.to) })}
          data-testid="thread-state"
        >
          <div className={th.stateLine}>
            <Time at={event.at} />
            <Transition from={row.from} to={row.to} />
          </div>
          {row.note ? <p className={th.stateNote}>{row.note}</p> : null}
        </div>
      );
      break;
    case "failure":
      body = <FailureBlock event={event} row={row} actions={actions} />;
      break;
    case "error":
      body = (
        <div
          className={`${th.quiet} ${th.line}`}
          role="group"
          aria-label={t("missions.thread.errorAria")}
          data-testid="thread-error"
        >
          <CircleAlert size={14} className={th.errorIcon} aria-hidden="true" />
          <span className={th.errorText} data-testid="thread-error-text">
            {row.text}
          </span>
          <Time at={event.at} />
        </div>
      );
      break;
    case "plan":
      body = (
        <PlanRow
          event={event}
          row={row}
          projectName={projectName}
          objectiveCount={objectiveCount}
        />
      );
      break;
    case "plan_edit":
      body = (
        <div
          className={`${th.box} ${th.line}`}
          role="group"
          aria-label={t("missions.thread.planEdited")}
          data-testid="thread-plan-edit"
        >
          <Pencil size={14} className={th.icon} aria-hidden="true" />
          <span className={th.lineText}>
            {t("missions.thread.planEdited")}
            {row.changed.length ? (
              <>
                <span className={th.sep}>·</span>
                {row.changed.join(", ")}
              </>
            ) : null}
          </span>
          <Time at={event.at} />
        </div>
      );
      break;
    case "planning":
      body = (
        <div
          className={`${th.quiet} ${th.line}`}
          role="group"
          aria-label={row.label}
          data-testid="thread-planning"
          data-outcome={row.outcome}
        >
          <span className={th.tag}>{row.label}</span>
          {row.note ? (
            <span className={`${th.lineText} ${th.note}`}>{row.note}</span>
          ) : null}
          <Time at={event.at} />
        </div>
      );
      break;
    case "nudged":
      body = (
        <NudgedRow
          event={event}
          row={row}
          objective={titleOf(row.objectiveKey)}
          autoOff={autoOff}
        />
      );
      break;
    case "held":
      body = (
        <HeldRow
          event={event}
          row={row}
          objective={titleOf(row.objectiveKey)}
        />
      );
      break;
    case "checklist":
      body = (
        <div
          className={`${th.quiet} ${th.line}`}
          role="group"
          aria-label={t("missions.thread.checklistChanged")}
          data-testid="thread-checklist"
        >
          <ListChecks size={14} className={th.icon} aria-hidden="true" />
          <span className={th.lineText}>
            {t("missions.thread.checklist")}
            <span className={th.sep}>·</span>
            {checklistSummary(row.counts)}
            {row.by !== "other" ? (
              <>
                <span className={th.sep}>·</span>
                {row.by === "plan" ? t("missions.thread.fromPlan") : t("missions.thread.byYou")}
              </>
            ) : null}
            {row.reopened ? (
              <>
                <span className={th.sep}>·</span>
                {t("missions.thread.reopened")}
              </>
            ) : null}
          </span>
          <Time at={event.at} />
        </div>
      );
      break;
    case "completion":
      body = <CompletionRow event={event} row={row} />;
      break;
    case "session":
      body = (
        <div
          className={`${th.quiet} ${th.line}`}
          role="group"
          aria-label={row.change === "adopted" ? t("missions.thread.sessionAdopted") : t("missions.thread.sessionReleased")}
          data-testid="thread-session"
        >
          <Terminal size={14} className={th.icon} aria-hidden="true" />
          <span className={th.lineText}>
            {row.change === "adopted"
              ? row.role
                ? t("missions.thread.sessionAdoptedAs", { role: row.role })
                : t("missions.thread.sessionAdopted")
              : t("missions.thread.sessionReleased")}
            {row.sessionKey ? (
              <>
                <span className={th.sep}>·</span>
                <Link to={sessionRoute(row.sessionKey)} className={th.note}>
                  {row.sessionKey}
                </Link>
              </>
            ) : null}
          </span>
          <Time at={event.at} />
        </div>
      );
      break;
    default:
      // NEVER AN EMPTY BOX. A kind this file does not know, carrying no text, is one quiet line with
      // its name — the box it used to get held a label over nothing, which read as a rendering bug.
      body = row.text ? (
        <div className={styles.event}>
          <div className={styles.eventHead}>
            <span>{row.label}</span>
            <Time at={event.at} />
          </div>
          <div className={styles.eventText}>{row.text}</div>
        </div>
      ) : (
        <div className={`${th.quiet} ${th.line}`} data-testid="thread-system-bare">
          <span className={th.lineText}>{row.label}</span>
          <Time at={event.at} />
        </div>
      );
  }
  return (
    <div
      className={arrive ? th.arrive : undefined}
      data-testid="thread-event"
      data-kind={event.kind}
      data-seq={event.seq}
    >
      {body}
    </div>
  );
}

/** Every event on screen, in the order given, with the two "only the newest" rules applied here so
 *  the console maps nothing itself. */
export function MissionThreadEvents({
  events,
  mission,
  startAgain,
  objectives,
  projectNames,
  autoOff = null,
}: {
  events: MissionEvent[];
  mission: Mission | null;
  startAgain: StartAgain;
  /** The checklist on screen, or null when it could not be read. */
  objectives: MissionObjective[] | null;
  projectNames: Record<string, string>;
  /** Set only while autonomous AI directions are on (#983 P4). */
  autoOff?: AutoOff | null;
}) {
  const t = useT();
  const latestFailure = latestFailedStartSeq(events);
  /* ARRIVAL (#1573, the PR 3 sidebar rule): an event newer than the newest one already on screen
     arrives — slides in and flashes once — but never on the thread's first paint, never for older
     events a Load older brings in, and never for a burst (more than three at once is a re-read, not
     news). The marks persist for the element's life, so a re-render never replays the flash.
     Derived during render (React's "adjust state when a prop changes"), guarded so it only moves
     forward: a page of OLDER events never changes the newest seq. */
  const top = events.reduce((m, e) => Math.max(m, e.seq), Number.NEGATIVE_INFINITY);
  const [seen, setSeen] = useState<{ top: number | null; arrived: ReadonlySet<number> }>({
    top: null,
    arrived: new Set(),
  });
  if (Number.isFinite(top) && top > (seen.top ?? Number.NEGATIVE_INFINITY)) {
    let arrived = seen.arrived;
    if (seen.top !== null) {
      const fresh = events.filter((e) => e.seq > seen.top!);
      if (fresh.length > 0 && fresh.length <= 3) {
        const next = new Set(arrived);
        for (const e of fresh) next.add(e.seq);
        arrived = next;
      }
    }
    setSeen({ top, arrived });
  }
  let latestPlan: number | null = null;
  for (const e of events)
    if (e.kind === "plan" && (latestPlan === null || e.seq > latestPlan))
      latestPlan = e.seq;
  const actionable = mission?.state === "failed" && mission.archived_at == null;
  const count =
    objectives && mission?.objectives_state !== "pending"
      ? objectives.length
      : null;
  // A nudge row names its objective by the title on screen, falling back to the key the server
  // recorded; an objective since removed still reads as something rather than as nothing.
  const objectiveTitle = (key: string | null) =>
    (key ? objectives?.find((o) => o.key === key)?.title : null) ||
    key ||
    t("missions.thread.anObjective");
  const projectName = (id: string) =>
    projectNames[id] ??
    mission?.plan?.project_options?.find((p) => p.id === id)?.name ??
    id;
  return (
    <>
      {events.map((e) => (
        <MissionThreadEvent
          key={e.seq}
          event={e}
          actions={actionable && e.seq === latestFailure ? startAgain : null}
          projectName={projectName}
          objectiveCount={e.seq === latestPlan ? count : null}
          objectiveTitle={objectiveTitle}
          autoOff={autoOff}
          arrive={seen.arrived.has(e.seq)}
        />
      ))}
    </>
  );
}
