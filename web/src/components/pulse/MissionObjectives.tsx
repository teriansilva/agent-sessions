/** The objective list, with its probe states (#878) and the operator's edits (#889).
 *
 * The rule that shapes this component: **nothing is marked met or failed on data the server
 * could not fetch.** When a probe could not run, the row renders its LAST OBSERVED state with
 * the time it was observed, visibly stale, and names the reason. A degraded probe that silently
 * reports the previous answer as current is the same lie as a stale 200, one layer up.
 *
 * **An edit is never a claim that an objective holds (#889).** `PATCH /objectives` refuses
 * `state` / `met_at` / `observed` at the route, so the only settlement an operator can write is
 * `waived` — a decision that the objective was not *required*, which is a different claim from
 * having observed it hold. The control is labelled for that meaning ("Mark not required"), never
 * "met", and the supervisor's completion proposal repeats the distinction when it quotes the
 * list back.
 *
 * **THE SUPERVISOR'S READING LIVES ON THE ROW (#942).** FOLLOW-THROUGH used to be a second panel
 * printing a second list of these same objectives — `assess()` iterates the mission's own
 * objective rows, so they were always the same rows — which meant "why has nothing happened to
 * objective 3" was a cross-reference between two lists. The badge, the budget and the server's
 * refusal sentence render on the objective they describe. What is about the MISSION rather than an
 * objective appears in the Follow-through disclosure in the console; standalone callers can
 * retain the notices above the list. See `MissionSupervisorBoard.tsx`.
 *
 * **ONE ROW, ONE MENU, ORDER BY DRAGGING (#967 P3).** A row is a drag handle, the state dot, the
 * title and ⋯, with one meta line under the title. Every action on the row — Rename, Mark not
 * required, Stand down, Move up, Move down, Remove — is in ⋯, so a row is never a strip of
 * wrapping buttons. Reordering is a drag from the handle (pointer, touch or keyboard, through
 * `ui/SortableList`), and Move up / Move down stay in the menu so it never depends on dragging.
 * Every one of those sends ONE `reorder` op with the full key list, which is what the route
 * requires. The new order shows at once and is dropped again if the server refuses it.
 *
 * **An empty list is not the same as no objectives.** `POST /api/missions` returns before the
 * producer has run, so a mission legitimately has nothing here for a moment. `objectives_state`
 * says which case this is, and the empty state renders it — "working out what done means" while
 * pending, the named reason on `failed` / `skipped`. Rendering an unanswered question as an
 * answer is the same family of lie as the stale probe above.
 */
import {
  ArrowDown,
  ArrowUp,
  CircleMinus,
  CirclePause,
  GripVertical,
  MoreHorizontal,
  Pencil,
  Plus,
  RotateCcw,
  Signpost,
  Trash2,
} from "lucide-react";
import { Link } from "react-router-dom";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import { protect, rich } from "../../lib/i18n/rich";
import { keep, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type {
  MissionObjective,
  MissionSupervisor,
  SupervisorObjective,
} from "../../types/api";

import {
  RowMenu,
  type RowMenuEntry,
  type RowMenuItem,
} from "../sidebar/RowMenu";
import action from "../ui/actionButton.module.css";
import {
  SortableItem,
  SortableList,
  type SortableRow,
} from "../ui/SortableList";
import {
  MissionSupervisorNotices,
  SupervisorCell,
} from "./MissionSupervisorBoard";
import styles from "./mission.module.css";
import {
  clampOverflows,
  inOrder,
  moveKey,
  sharedReason,
} from "./objectiveOrder";
// The classifier itself, from the module that owns it — the row stamps the board it is on so a
// test can classify a row without reading its prose.
import { boardFor } from "./supervisorBoard";
import d from "./direction.module.css";
import { ObjectiveDirectionDialog } from "./ObjectiveDirectionDialog";
import { type DirectionOp, hasDirection } from "./objectiveDirection";
import { useConfig } from "../../app/config";
import { settingsPath } from "../../routes/settingsTabs";
import {
  isJudged,
  type Judged,
  judgedStateWord,
  judgmentOf,
  NO_ENDPOINT_REASON,
  sourceLabel,
  type Verdict,
} from "./judgment";

/** One `PATCH /objectives` op. The shapes the route accepts; `state` is not among them. */
export type ObjectiveOp =
  | { op: "add"; key: string; title: string; gate?: boolean }
  | { op: "drop"; key: string }
  | { op: "retitle"; key: string; title: string }
  | { op: "waive"; key: string }
  | { op: "reorder"; keys: string[] }
  /** #1088: overrule a judgment — "Not met — judge again", for the episode the row was drawn at. */
  | { op: "reject_judgment"; key: string; episode: number }
  /** #983: write, re-copy or remove this mission's direction for one objective. */
  | DirectionOp;

function when(ts: number | null | undefined): string {
  if (!ts) return "";
  return new Date(ts * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Semantic state colour. `met` is the only "good" state; everything else is neutral or amber. */
function dotFor(o: MissionObjective): string {
  // A JUDGED row is green only while its judgment still counts (#1088): a met row whose latest
  // judgment is stale, below the threshold or rejected is not a gate that holds.
  if (o.state === "met" && isJudged(o)) {
    const j = judgmentOf(o);
    return j?.kind === "verdict" && j.counts ? styles.dotRunning : styles.dot;
  }
  if (o.state === "met") return styles.dotRunning;
  if (o.state === "failed") return styles.dotFailed;
  if (o.state === "waived") return styles.dotDone;
  return styles.dot;
}

/** The states whose dot carries a colour or a shape of its own. Those print their state word on
 *  the meta line, because a status colour is never the only signal (design §8). An open or pending
 *  objective's dot is the neutral one, and its word is for screen readers only. */
function stateIsDrawn(o: MissionObjective): boolean {
  return o.state === "met" || o.state === "waived" || o.state === "failed";
}

/** What the probe last actually saw, if it is not current. `observed` is a free-form record from
 *  the server; only the two fields this surface promises are read, and each is checked rather
 *  than assumed, so a shape change degrades to "no staleness shown" instead of throwing. */
function staleness(
  o: MissionObjective,
): { seen: string; reason: string } | null {
  const obs = o.observed;
  if (!obs || typeof obs !== "object") return null;
  const stale = (obs as Record<string, unknown>).stale;
  if (stale !== true) return null;
  const at = (obs as Record<string, unknown>).at;
  const reason = (obs as Record<string, unknown>).reason;
  return {
    seen: typeof at === "number" ? when(at) : "",
    reason: typeof reason === "string" ? reason : "",
  };
}

/** The empty state, which has FIVE different meanings and must not flatten them into one.
 *
 *  The fifth is `failed` (#942 review 1): the read itself did not land. That is not "there are
 *  none" and not "we have not been told yet" — it is "we could not look", the same three-way
 *  answer the probe runner and the supervisor board already insist on, and the operator acts
 *  differently on each. Saying "No objectives yet" over a failed request is the console asserting
 *  a fact about the mission from an I/O failure. */
function EmptyObjectives({
  objectivesState,
  failed,
}: {
  objectivesState?: string | null;
  failed?: boolean;
}) {
  const t = useT();
  if (failed) {
    return (
      <div className={styles.empty} data-testid="objectives-unreadable">
        <div className={styles.emptyLead}>
          {t("missionPlan.objectives.unreadable")}
        </div>
        <div>{t("missionPlan.objectives.unreadableWhy")}</div>
      </div>
    );
  }
  if (objectivesState === "pending") {
    return (
      <div className={styles.empty} data-testid="objectives-pending">
        {t("missionPlan.objectives.pending")}
      </div>
    );
  }
  if (objectivesState === "failed" || objectivesState === "skipped") {
    return (
      <div className={styles.empty} data-testid="objectives-unavailable">
        <div className={styles.emptyLead}>
          {objectivesState === "skipped"
            ? t("missionPlan.objectives.skipped")
            : t("missionPlan.objectives.failed")}
        </div>
        <div>{t("missionPlan.objectives.unavailableWhy")}</div>
      </div>
    );
  }
  return (
    <div className={styles.empty} data-testid="objectives-empty">
      {t("missionPlan.objectives.empty")}
    </div>
  );
}

/** THE TITLE: TWO LINES, AND THE REST ON REQUEST (#967 P3, Hermes on #985).
 *
 *  The row clamps its title to two lines so a list of long requirements stays scannable. A clamp
 *  with no way past it hides the end of a requirement, often the clause that matters ("…only after
 *  the report is signed off"), and on a phone, or on a finished mission with no ⋯ and no editor,
 *  nothing else can show it; a native `title` tooltip needs a hover a finger does not have.
 *
 *  So a title that is ACTUALLY clipped becomes its own disclosure: a focusable button that opens
 *  and closes the full text, on every row, read-only or not. "Actually clipped" is measured, never
 *  guessed from a character count: the observer compares the rendered text's `scrollHeight` with its
 *  clamped `clientHeight` whenever the text box changes size (a narrower column, a longer title), so
 *  a title that fits keeps plain text and gains no control.
 *
 *  It never takes part in a drag. The drag listeners and `touch-action: none` live on the handle
 *  alone (`ui/SortableList`), so a tap here toggles the text and a swipe that starts here scrolls. */
function ObjectiveTitle({
  text,
  label,
}: {
  text: string | null;
  /** The full title, for the hover tooltip. */
  label: string;
}) {
  const t = useT();
  const textRef = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const el = textRef.current;
    // Not while it is open: the full text never overflows, and re-measuring then would take away
    // the control that closes it again.
    if (!el || open || typeof ResizeObserver === "undefined") return;
    // An observer calls back once as it starts observing, and again whenever the box changes size.
    const ro = new ResizeObserver(() =>
      setClipped(clampOverflows(el.scrollHeight, el.clientHeight)),
    );
    ro.observe(el);
    return () => ro.disconnect();
  }, [open, text]);

  const toggle = () => setOpen((v) => !v);
  const control = clipped
    ? {
        role: "button",
        tabIndex: 0,
        "aria-expanded": open,
        "data-testid": "objective-title-toggle",
        onClick: toggle,
        onKeyDown: (e: React.KeyboardEvent) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            toggle();
          }
        },
      }
    : {};
  return (
    <span
      className={
        clipped ? `${styles.objTitleBox} ${styles.objTitleToggle}` : styles.objTitleBox
      }
      {...control}
    >
      <span
        ref={textRef}
        className={
          open ? `${styles.objTitle} ${styles.objTitleOpen}` : styles.objTitle
        }
        title={label}
        data-testid="objective-title"
      >
        {text}
      </span>
      {/* The affordance, so a clipped title reads as something to open. Hidden from the accessible
          name: the button is named by the title, and `aria-expanded` says which way it is. */}
      {clipped ? (
        <span className={styles.objTitleMore} aria-hidden="true">
          {open ? t("missionPlan.objectives.less") : t("missionPlan.objectives.more")}
        </span>
      ) : null}
    </span>
  );
}

/** THE JUDGMENT, under a judged row's meta line (#1088): why it holds or does not, and the evidence
 *  the supervisor quoted one tap away. Quotes are plain React text — never markdown, never HTML. */
function JudgedDetail({
  o,
  j,
  episode,
  onReject,
  busy,
}: {
  o: MissionObjective;
  j: Judged;
  /** The episode the row was rendered at — what a reject tap is fenced on. */
  episode: number | null;
  onReject?: (key: string, episode: number) => void;
  busy: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const configured = useConfig()?.ai_review?.configured;
  const panelId = `judged-evidence-${o.key}`;
  // WAIVED TAKES PRECEDENCE HERE TOO (Hermes 5104): a waived gate is satisfied, so an earlier
  // failed attempt's warning — "this mission cannot propose itself finished" — no longer applies.
  if (j.kind === "unknown" && o.state === "waived") return null;
  if (j.kind === "unknown") {
    const noEndpoint = j.reason === NO_ENDPOINT_REASON;
    return (
      <span className={styles.objReason} data-testid="objective-judged-unknown">
        {noEndpoint ? (
          <>
            {/* Only a REQUIRED row blocks the proposal; an optional goal's unknown does not
                (#1097 review 5159). */}
            {o.gate
              ? t("missionPlan.objectives.noEndpointGate")
              : t("missionPlan.objectives.noEndpoint")}{" "}
            {configured === false || configured === undefined ? (
              <Link
                className={styles.judgedLink}
                to={settingsPath("ai-endpoint")}
              >
                {t("missionPlan.objectives.aiSettings")}
              </Link>
            ) : null}
          </>
        ) : (
          <>
            {t("missionPlan.objectives.notJudgedYet", {
              reason: j.reason || t("missionPlan.objectives.couldNotJudge"),
            })}
          </>
        )}
      </span>
    );
  }
  if (j.kind !== "verdict") return null;
  const v: Verdict = j;
  const checked = when(v.checkedAt);
  // WAIVED: the operator's decision is the current state; the judgment is history only — no stale
  // or rejected notice, no overrule, and the panel says it is the earlier judgment.
  const waived = o.state === "waived";
  const canReject =
    !waived &&
    !!onReject &&
    episode !== null &&
    !v.rejected &&
    (o.state === "met" || v.counts);
  // Switched on the server's structured `stale_kind`, never on its wording (#1097 review 5).
  const changedCriterion = v.staleKind === "criterion";
  return (
    <>
      {v.stale && !waived ? (
        <>
          <span
            className={styles.objStale}
            data-testid="objective-judged-stale"
          >
            {checked
              ? t("missionPlan.objectives.judgedStaleAt", { when: checked })
              : t("missionPlan.objectives.judgedStaleEarlier")}
          </span>
          <span className={styles.objReason}>
            {changedCriterion
              ? t("missionPlan.objectives.staleCriterion")
              : t("missionPlan.objectives.staleOutput")}
          </span>
        </>
      ) : null}
      {v.rejected && !waived ? (
        <span
          className={styles.objReason}
          data-testid="objective-judged-rejected"
        >
          {t("missionPlan.objectives.rejected")}
        </span>
      ) : null}
      <button
        type="button"
        className={styles.judgedToggle}
        aria-expanded={open}
        // Only while the panel exists: an `aria-controls` naming an absent id is a broken reference.
        aria-controls={open ? panelId : undefined}
        onClick={() => setOpen((x) => !x)}
        data-testid="objective-evidence-toggle"
      >
        {open
          ? t("missionPlan.objectives.hideEvidence")
          : waived
            ? t("missionPlan.objectives.showEarlier")
            : v.stale && checked
              ? t("missionPlan.objectives.showEvidenceFrom", { when: checked })
              : t("missionPlan.objectives.showEvidence")}
      </button>
      {open ? (
        <div
          className={styles.judgedPanel}
          id={panelId}
          data-testid="objective-evidence"
          // The edge says what the judgment amounts to NOW (#1573): it holds, it is a current "not
          // met", or it does not count (stale, below the threshold, rejected) or is history only
          // (waived: the operator's decision is the current state) — never painted as a failure.
          data-verdict={
            waived
              ? "uncertain"
              : v.counts
                ? "holds"
                : !v.met && !v.stale && !v.rejected
                  ? "not-met"
                  : "uncertain"
          }
        >
          <div className={styles.judgedHead}>
            {[
              waived ? t("missionPlan.objectives.earlierWaived") : "",
              t("missionPlan.objectives.evidenceQuoted"),
              checked ? t("missionPlan.objectives.checkedAt", { when: checked }) : "",
              // WHY IT DOES NOT COUNT, said accurately: a verdict of "not met" is not the same as
              // a "met" below the threshold (#1097 review 5040, note).
              waived || v.counts || v.stale || v.rejected
                ? ""
                : !v.met
                  ? t("missionPlan.objectives.judgedNotMet")
                  : v.confidence < v.threshold
                    ? t("missionPlan.objectives.belowYour", { threshold: v.threshold.toFixed(2) })
                    : "",
            ]
              .filter(Boolean)
              .join(" · ")}
          </div>
          {v.evidence.length ? (
            v.evidence.map((q, i) => (
              <div key={i} className={styles.judgedQuoteBox}>
                <div className={styles.judgedSource}>
                  {sourceLabel(q.source)}
                </div>
                <div
                  className={styles.judgedQuote}
                  data-testid="objective-evidence-quote"
                >
                  {q.quote}
                </div>
              </div>
            ))
          ) : (
            <div className={styles.judgedSource}>
              {t("missionPlan.objectives.quotedNothing")}
            </div>
          )}
          {v.reason ? (
            <p className={styles.judgedWhy}>
              {rich(t("missionPlan.objectives.why", protect({ reason: v.reason })), [
                (x) => <b>{x}</b>,
              ])}
            </p>
          ) : null}
          {v.counts && checked && !waived ? (
            <p className={styles.judgedHolds}>
              {t("missionPlan.objectives.holds", { when: checked })}
            </p>
          ) : null}
          {canReject ? (
            <button
              type="button"
              className={styles.judgedReject}
              disabled={busy}
              onClick={() => onReject!(o.key, episode!)}
              data-testid="objective-reject-judgment"
            >
              {t("missionPlan.objectives.rejectJudgment")}
            </button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/** How a row takes part in the order: dragged by its handle, holding the handle's column open
 *  (a row built from the assessment alone, inside a list that can be reordered), or neither. */
type RowHandle = "drag" | "space" | "none";

interface ObjectiveRowProps {
  o: MissionObjective;
  sup: SupervisorObjective | undefined;
  budget: number;
  menu: RowMenuEntry[];
  /** The refusal sentence already said once above the list, if any. */
  shared: string | null;
  /** The inline rename form, while this row is being renamed. */
  editor: ReactNode;
  /** Overrule this row's judgment (#1088). Absent ⇒ read-only. */
  onReject?: (key: string, episode: number) => void;
  busy?: boolean;
}

function ObjectiveRow({
  o,
  sup,
  budget,
  menu,
  shared,
  editor,
  onReject,
  busy = false,
  handle,
  // The drag wiring arrives as separate props, not one object: a node setter passed to `ref` makes
  // whatever holds it a ref to the React compiler, and reading the handle's props off that same
  // object during render is then a ref read.
  setRow,
  rowStyle,
  setHandle,
  handleProps,
  isDragging = false,
}: ObjectiveRowProps & { handle: RowHandle } & Partial<SortableRow>) {
  const t = useT();
  const j = judgmentOf(o);
  // A judged row's staleness is the JUDGMENT's, and says so itself (#1088) — never the generic
  // "last seen … · stale" a probe row reads.
  const st = j ? null : staleness(o);
  const title = o.title ?? o.key;
  const plain = `${o.state}${o.met_at ? ` ${when(o.met_at)}` : ""}`;
  const stateText = j ? judgedStateWord(j, plain, o.state) : plain;
  // HOW IT HOLDS, beside the state word (#1088): `judged` for the supervisor's reading, `observed`
  // for a probe's. A judgment must never be mistaken for a fetch.
  const tag = j ? (
    <span
      className={`${styles.objTag} ${styles.objTagJudged}`}
      data-testid="objective-tag"
    >
      {t("missionPlan.objectives.tagJudged")}
    </span>
  ) : o.state === "met" && o.probe && o.probe !== "none" ? (
    <span className={styles.objTag} data-testid="objective-tag">
      {t("missionPlan.objectives.tagObserved")}
    </span>
  ) : null;
  // The state is announced in text too — the dot alone is not readable by a screen reader, and
  // status colour is load-bearing here.
  const drawn = stateIsDrawn(o) || j?.kind === "verdict";
  const lead = drawn ? (
    <>
      <span className={styles.objState} data-testid="objective-state">
        {stateText}
      </span>
      {tag}
    </>
  ) : (
    <>
      <span className={styles.objSr}>{stateText}</span>
      {tag}
    </>
  );
  // A row that carries a direction says so on its meta line (#983 P2): a nudge for it types that
  // direction rather than the default nudge.
  const directed = hasDirection(o);
  const meta = directed ? (
    <>
      {lead}
      <span
        className={d.objDirection}
        data-testid="objective-direction-mark"
        title={
          o.direction_source === "operator"
            ? t("missionPlan.objectives.directionOperator")
            : t("missionPlan.objectives.directionCopied")
        }
      >
        <Signpost size={11} aria-hidden="true" />
        {t("missionPlan.objectives.directionMark")}
      </span>
    </>
  ) : (
    lead
  );
  return (
    <li
      ref={setRow}
      style={rowStyle}
      className={
        isDragging ? `${styles.objRow} ${styles.objRowDragging}` : styles.objRow
      }
      data-testid="objective"
      data-key={o.key}
      // The board the supervisor put this objective on. Stamped on the row rather than only on the
      // badge so a test can classify a row without reading its prose — which is what the
      // follow-through specs already assert against.
      {...(sup ? { "data-board": boardFor(sup) } : {})}
    >
      {handle === "drag" ? (
        <button
          type="button"
          ref={setHandle}
          className={styles.objHandle}
          data-testid="objective-handle"
          {...handleProps}
          aria-label={t("missionPlan.objectives.reorderAria", { title })}
        >
          <GripVertical size={16} aria-hidden="true" />
        </button>
      ) : handle === "space" ? (
        <span className={styles.objHandleSpace} aria-hidden="true" />
      ) : null}
      <span
        className={`${styles.dot} ${dotFor(o)} ${styles.objDot}`}
        aria-hidden="true"
      />
      <span className={styles.objBody}>
        <ObjectiveTitle text={o.title} label={title} />
        {/* THE META LINE: the state word where the dot draws one, then the supervisor's reading of
            this objective (#942) — badge, GATE, the counter, and its sentence unless the section
            already said it once. */}
        {sup ? (
          <SupervisorCell
            o={sup}
            budget={budget}
            lead={meta}
            hideWhy={shared !== null && sup.why_not === shared}
          />
        ) : drawn || directed || tag ? (
          <span className={styles.supCell}>{meta}</span>
        ) : (
          lead
        )}
        {j ? (
          <JudgedDetail
            o={o}
            j={j}
            episode={sup ? sup.episode : null}
            onReject={onReject}
            busy={busy}
          />
        ) : null}
        {st ? (
          <>
            <span className={styles.objStale} data-testid="objective-stale">
              {st.seen
                ? t("missionPlan.objectives.seenStaleAt", { when: st.seen })
                : t("missionPlan.objectives.seenStaleEarlier")}
            </span>
            {st.reason ? (
              <span className={styles.objReason}>{st.reason}</span>
            ) : null}
          </>
        ) : null}
        {editor}
      </span>
      {menu.length > 0 ? (
        <RowMenu
          items={menu}
          title={title}
          sheetTitle={t("missionPlan.objectives.actionsSheet")}
          triggerLabel={t("missionPlan.objectives.actionsAria", { title })}
          triggerClassName={styles.objMenuBtn}
          triggerTestId="objective-menu"
          triggerIcon={<MoreHorizontal size={18} aria-hidden="true" />}
        />
      ) : null}
    </li>
  );
}

/** A list row that can be dragged. Only these rows take part in the sort: a row outside the
 *  sortable context — read-only, or built from the assessment alone — is drawn without it. */
function SortableObjectiveRow({
  locked,
  ...props
}: ObjectiveRowProps & { locked: boolean }) {
  return (
    <SortableItem id={props.o.key} disabled={locked}>
      {(row) => <ObjectiveRow {...props} handle="drag" {...row} />}
    </SortableItem>
  );
}

/** An order the operator chose and the server has not settled. `base` is the list it was made on;
 *  once the server has ACCEPTED the order it is shown only until that list is re-read, so the
 *  re-read — not this guess — is what the operator ends up looking at. */
interface PendingOrder {
  keys: string[];
  base: MissionObjective[];
  accepted: boolean;
}

export function MissionObjectives({
  objectives,
  objectivesState,
  objectivesFailed,
  showNotices = true,
  onOps,
  supervisor,
  budget = 3,
  onStandDown,
  busy = false,
  onDirection,
}: {
  objectives: MissionObjective[];
  /** The console renders these once in the Follow-through disclosure. */
  showNotices?: boolean;
  /** `pending` / `done` / `failed` / `skipped` from the mission row — see the module note. */
  objectivesState?: string | null;
  /** Apply operator edits. Absent ⇒ the list is read-only (an archived or closed mission).
   *  Ops are handed over as an ARRAY and posted as one batch, because the route applies them in
   *  a single transaction — a reorder that half-applied would leave an order nobody chose. */
  /** Returns whether the SERVER accepted the ops. A caller holding the operator's typing needs
   *  that answer: clearing a draft the server rejected turns the retry into a retype. */
  onOps?: (ops: ObjectiveOp[]) => Promise<boolean>;
  /** The objectives READ failed — distinct from "there are none". See `EmptyObjectives`. */
  objectivesFailed?: boolean;
  /** The supervisor's reading, folded onto the rows (#942). Absent ⇒ `assess()` could not run,
   *  which the notices say out loud rather than rendering a clean list. */
  supervisor?: MissionSupervisor;
  /** Nudges allowed per episode — the denominator of the row's counter. */
  budget?: number;
  /** Silence one objective for the episode its row was RENDERED at. Absent ⇒ read-only, which is
   *  what an archived or closed mission gets. */
  onStandDown?: (key: string, episode: number) => void;
  /** A mission-level mutation is in flight; the row actions disable with it. */
  busy?: boolean;
  /** Send one direction op (#983 P2). Resolves to null when the server accepted it, or to its
   *  refusal in its own words, which the dialog shows. Absent ⇒ the ops go through `onOps`. */
  onDirection?: (op: DirectionOp) => Promise<string | null>;
}) {
  const t = useT();
  const [busyKey, setBusyKey] = useState<string | null>(null);
  /** Which objective's direction is being edited, by key. */
  const [directing, setDirecting] = useState<string | null>(null);
  const [adding, setAdding] = useState("");
  /** Which row is being retitled, and its draft. One at a time: a list where several rows are
   *  simultaneously mid-rename is a list whose order is hard to reason about while it moves. */
  const [renaming, setRenaming] = useState<string | null>(null);
  const [rename, setRename] = useState("");
  const [pending, setPending] = useState<PendingOrder | null>(null);
  /** The last reorder was refused. Said beside the list, because the rows snapping back is
   *  otherwise indistinguishable from a drop that did not register. */
  const [reorderRefused, setReorderRefused] = useState(false);

  const showPending =
    pending && (!pending.accepted || pending.base === objectives)
      ? pending.keys
      : null;
  const listed = inOrder(objectives, showPending);
  const keys = listed.map((o) => o.key);

  /** The supervisor's reading, by objective key.
   *
   *  Keyed rather than zipped by position: the two lists come from one store but through two
   *  reads, so a reorder landing between them would pair every row with the wrong assessment —
   *  and a wrong `why_not` is worse than none, because it is a sentence the operator will believe.
   *  A key with no reading renders no cell, which is the honest answer for "we have not been told
   *  about this one". */
  const reading = new Map<string, SupervisorObjective>(
    (supervisor?.objectives ?? []).map((o) => [o.key, o]),
  );

  /** THE ROWS, WHICH ARE THE UNION OF THE TWO READS — not the objective list alone (#942 review 1).
   *
   *  These are two independent client reads and either can fail on its own. When `/objectives`
   *  fails while the detail succeeds, an inner join renders NOTHING: no rows, so no badges, no
   *  refusal sentences and no STAND DOWN — under a mission-level notice still saying "1 unmet
   *  gate". Before follow-through folded in, the supervisor's own board rendered from its own
   *  list and was untouched by that failure, so this is a regression the fold introduced and the
   *  union is what undoes it.
   *
   *  An assessment carries everything a row needs to exist — key, title, gate, state — so a
   *  reading with no matching objective renders as a row in its own right, after the list. It is
   *  offered no EDIT actions and cannot be dragged: reorder is meaningless without the list that
   *  defines the order, and a rename or a drop aimed at a list we could not read is a write on an
   *  unknown. Stand down is offered, because it is the one action that acts on the ASSESSMENT
   *  rather than on the list. */
  const extra: MissionObjective[] = (supervisor?.objectives ?? [])
    .filter((o) => !objectives.some((x) => x.key === o.key))
    .map(
      (s) =>
        ({
          mission_id: "",
          key: s.key,
          ord: 0,
          title: s.title ?? s.key,
          probe: "",
          probe_args: null,
          gate: s.gate,
          state: s.state,
          met_at: null,
          observed: null,
          source: "supervisor",
        }) as MissionObjective,
    );

  const run = useCallback(
    async (key: string, ops: ObjectiveOp[]): Promise<boolean> => {
      if (!onOps || busyKey) return false;
      setBusyKey(key);
      try {
        return await onOps(ops);
      } finally {
        setBusyKey(null);
      }
    },
    [onOps, busyKey],
  );

  const locked = busy || busyKey !== null;

  /** Post a new order: shown at once, sent as ONE `reorder` op with every key, and dropped again if
   *  the server refuses it. A refusal is usually the list changing underneath (409) or an order
   *  that no longer names the stored keys (422); the console re-reads the list either way, so the
   *  rows settle on the server's order rather than the one the operator dragged. */
  const reorder = useCallback(
    async (next: string[]) => {
      if (!onOps || locked) return;
      setReorderRefused(false);
      setPending({ keys: next, base: objectives, accepted: false });
      const ok = await run("reorder", [{ op: "reorder", keys: next }]);
      setPending((p) =>
        p && p.keys === next ? (ok ? { ...p, accepted: true } : null) : p,
      );
      if (!ok) setReorderRefused(true);
    },
    [onOps, locked, objectives, run],
  );

  const add = useCallback(
    async (e: React.FormEvent) => {
      e.preventDefault();
      const title = adding.trim();
      if (!title || !onOps || busyKey) return;
      // A client-minted key. The route validates the shape; uniqueness is the store's job and a
      // collision comes back as a refusal rather than overwriting an existing objective.
      const key = `op-${crypto.randomUUID().slice(0, 8)}`;
      // KEPT ON A REFUSAL. A duplicate key, a mission that has become read-only, a 409 from a
      // concurrent edit — every one of those is something the operator can act on, and every one
      // of them used to cost them their typing.
      if (await run(key, [{ op: "add", key, title }])) setAdding("");
    },
    [adding, onOps, busyKey, run],
  );

  /** Overrule a judgment, fenced on the episode the row was rendered at (#1088). */
  const rejectJudgment = useCallback(
    (key: string, episode: number) =>
      run(key, [{ op: "reject_judgment", key, episode }]),
    [run],
  );

  /** How the drag announcements name a row: its title, quoted. */
  const nameOf = useCallback(
    (key: string) => {
      const title =
        objectives.find((o) => o.key === key)?.title ??
        supervisor?.objectives?.find((o) => o.key === key)?.title;
      return t("missionPlan.objectives.dragName", { title: title ?? key });
    },
    [objectives, supervisor, t],
  );

  /** One direction op, answered with the server's refusal in its own words (or null). */
  const applyDirection = useCallback(
    async (op: DirectionOp): Promise<Said | null> => {
      if (onDirection) return onDirection(op);
      if (!onOps) return keep("missionPlan.objectives.readOnly");
      return (await onOps([op])) ? null : keep("missionPlan.objectives.directionNotSaved");
    },
    [onDirection, onOps],
  );

  if (listed.length + extra.length === 0 && !onOps) {
    return (
      <>
        {showNotices ? (
          <MissionSupervisorNotices supervisor={supervisor} />
        ) : null}
        <EmptyObjectives
          objectivesState={objectivesState}
          failed={objectivesFailed}
        />
      </>
    );
  }

  const shared = sharedReason(supervisor);
  const noSession = supervisor?.no_session === true;

  /** The row's ⋯ menu. Empty ⇒ no ⋯ at all, which is what a read-only row gets. */
  const menuFor = (
    o: MissionObjective,
    index: number | null,
  ): RowMenuEntry[] => {
    const title = o.title ?? o.key;
    const sup = reading.get(o.key);
    const editable = !!onOps && index !== null;
    const first: RowMenuItem[] = [];
    if (editable) {
      first.push({
        key: "rename",
        label: t("missionPlan.objectives.rename"),
        ariaLabel: t("missionPlan.objectives.renameAria", { title }),
        icon: <Pencil size={15} />,
        disabled: locked,
        data: { "data-testid": "objective-rename" },
        onSelect: () => {
          setRenaming(o.key);
          setRename(o.title ?? "");
        },
      });
      first.push({
        key: "direction",
        label: t("missionPlan.objectives.editDirection"),
        ariaLabel: t("missionPlan.objectives.editDirectionAria", { title }),
        icon: <Signpost size={15} />,
        disabled: locked,
        data: { "data-testid": "objective-edit-direction" },
        onSelect: () => setDirecting(o.key),
      });
      first.push({
        key: "waive",
        // Spelled out because "waive" reads as jargon and the distinction it carries is the whole
        // point: this says the objective was not required, NOT that it was observed to hold.
        label: t("missionPlan.objectives.waive"),
        ariaLabel: t("missionPlan.objectives.waiveAria", { title }),
        icon: <CircleMinus size={15} />,
        // Waiving something already observed to hold would replace a verified fact with a weaker
        // claim.
        disabled: locked || o.state === "met" || o.state === "waived",
        data: { "data-testid": "objective-waive" },
        onSelect: () => void run(o.key, [{ op: "waive", key: o.key }]),
      });
    }
    // "Stop telling me about this one" (#889). Hidden once the objective is already stood down —
    // HELD is the state this produces, so offering it again would suggest a second thing to do that
    // does not exist — and on a settled objective, where silencing it has no effect. DISABLED, with
    // its reason, while the mission holds no session: there is nothing to nudge, so nothing to
    // stand down from. It sends the episode the row was RENDERED at; a stale tap is a 409, never a
    // silenced report nobody has seen.
    if (onStandDown && sup && !sup.stood_down && !sup.met) {
      first.push({
        key: "stand-down",
        label: t("missionPlan.objectives.standDown"),
        ariaLabel: noSession
          ? t("missionPlan.objectives.standDownAriaNoSession", { title })
          : t("missionPlan.objectives.standDownAria", { title }),
        hint: noSession ? t("missionPlan.objectives.noSession") : undefined,
        icon: <CirclePause size={15} />,
        disabled: locked || noSession,
        data: {
          "data-testid": "objective-stand-down",
          "data-episode": sup.episode,
        },
        onSelect: () => onStandDown(o.key, sup.episode),
      });
    }
    // "Not met — judge again" (#1088), also on the row's evidence panel. Only for a judgment that
    // currently says met: the ONE op that may move a met row back to pending, and only a judged one.
    const jv = judgmentOf(o);
    if (
      editable &&
      sup &&
      jv?.kind === "verdict" &&
      o.state !== "waived" &&
      !jv.rejected &&
      (o.state === "met" || jv.counts)
    ) {
      first.push({
        key: "reject-judgment",
        label: t("missionPlan.objectives.rejectJudgment"),
        ariaLabel: t("missionPlan.objectives.rejectJudgmentAria", { title }),
        icon: <RotateCcw size={15} />,
        disabled: locked,
        data: { "data-testid": "objective-menu-reject-judgment" },
        onSelect: () => void rejectJudgment(o.key, sup.episode),
      });
    }
    if (!editable || index === null) return first;
    return [
      ...first,
      "separator",
      // Ends are disabled rather than wrapping: a control that silently moves a row to the far end
      // is worse than one that says it cannot move.
      {
        key: "up",
        label: t("missionPlan.objectives.moveUp"),
        ariaLabel: t("missionPlan.objectives.moveUpAria", { title }),
        icon: <ArrowUp size={15} />,
        disabled: locked || index === 0,
        data: { "data-testid": "objective-up" },
        onSelect: () => void reorder(moveKey(keys, index, index - 1)),
      },
      {
        key: "down",
        label: t("missionPlan.objectives.moveDown"),
        ariaLabel: t("missionPlan.objectives.moveDownAria", { title }),
        icon: <ArrowDown size={15} />,
        disabled: locked || index === keys.length - 1,
        data: { "data-testid": "objective-down" },
        onSelect: () => void reorder(moveKey(keys, index, index + 1)),
      },
      "separator",
      {
        key: "drop",
        label: t("missionPlan.objectives.remove"),
        ariaLabel: t("missionPlan.objectives.removeAria", { title }),
        icon: <Trash2 size={15} />,
        danger: true,
        disabled: locked,
        data: { "data-testid": "objective-drop" },
        onSelect: () => void run(o.key, [{ op: "drop", key: o.key }]),
      },
    ];
  };

  const editorFor = (o: MissionObjective): ReactNode =>
    onOps && renaming === o.key ? (
      <form
        className={styles.objAddRow}
        onSubmit={(e) => {
          e.preventDefault();
          const title = rename.trim();
          if (!title) return;
          void run(o.key, [{ op: "retitle", key: o.key, title }]).then(
            (ok) => ok && setRenaming(null),
          );
        }}
        aria-label={t("missionPlan.objectives.renameAria", { title: o.title ?? o.key })}
      >
        <input
          className={styles.objAddInput}
          value={rename}
          onChange={(e) => setRename(e.target.value)}
          aria-label={t("missionPlan.objectives.newTitle")}
          data-testid="objective-rename-input"
          // Opened from the menu, which returns focus to ⋯ as it closes; the field is where the
          // operator is about to type.
          autoFocus
        />
        <button
          type="submit"
          className={action.ghost}
          disabled={busyKey !== null || !rename.trim()}
          data-testid="objective-rename-save"
        >
          {t("missionPlan.objectives.save")}
        </button>
        <button
          type="button"
          className={action.ghost}
          onClick={() => setRenaming(null)}
          data-testid="objective-rename-cancel"
        >
          {t("missionPlan.objectives.cancel")}
        </button>
      </form>
    ) : null;

  const rowProps = (o: MissionObjective, index: number | null) => ({
    o,
    sup: reading.get(o.key),
    budget,
    menu: menuFor(o, index),
    shared,
    editor: editorFor(o),
    onReject:
      onOps && index !== null
        ? (k: string, ep: number) => void rejectJudgment(k, ep)
        : undefined,
    busy: locked,
  });

  const sortable = !!onOps && listed.length > 0;
  const list = (
    <ul
      className={styles.objList}
      aria-label={t("missionPlan.objectives.listAria")}
      data-testid="objectives"
    >
      {listed.map((o, i) =>
        sortable ? (
          <SortableObjectiveRow
            key={o.key}
            {...rowProps(o, i)}
            locked={locked}
          />
        ) : (
          <ObjectiveRow key={o.key} {...rowProps(o, null)} handle="none" />
        ),
      )}
      {extra.map((o) => (
        <ObjectiveRow
          key={o.key}
          {...rowProps(o, null)}
          handle={sortable ? "space" : "none"}
        />
      ))}
    </ul>
  );

  return (
    <>
      {/* THE MISSION-LEVEL HALF, above the rows — see the module note. It renders on the empty
          case too, which is the one notice whose entire meaning is that there are no rows. */}
      {showNotices ? (
        <MissionSupervisorNotices supervisor={supervisor} />
      ) : null}
      {/* SAID ONCE (#967 P3). With no session every row carried the same sentence; the section
          says it here and a row keeps only a reason that differs. Still the server's words. */}
      {shared && listed.length + extra.length > 0 ? (
        <div
          className={styles.objNotice}
          data-testid="objectives-shared-reason"
        >
          {shared}
        </div>
      ) : null}
      {reorderRefused ? (
        <div
          className={styles.objRefused}
          role="alert"
          data-testid="objectives-reorder-refused"
        >
          {t("missionPlan.objectives.reorderRefused")}
        </div>
      ) : null}
      {listed.length + extra.length === 0 ? (
        <EmptyObjectives
          objectivesState={objectivesState}
          failed={objectivesFailed}
        />
      ) : sortable ? (
        <SortableList
          ids={keys}
          label={nameOf}
          onMove={(from, to) => void reorder(moveKey(keys, from, to))}
        >
          {list}
        </SortableList>
      ) : (
        list
      )}
      {onOps ? (
        <form
          className={styles.objAddRow}
          onSubmit={add}
          aria-label={t("missionPlan.objectives.addAria")}
        >
          <input
            className={styles.objAddInput}
            value={adding}
            onChange={(e) => setAdding(e.target.value)}
            placeholder={t("missionPlan.objectives.addPlaceholder")}
            aria-label={t("missionPlan.objectives.newObjective")}
            data-testid="objective-add-input"
          />
          <button
            type="submit"
            className={action.ghost}
            disabled={busyKey !== null || !adding.trim()}
            data-testid="objective-add"
          >
            <Plus size={15} aria-hidden="true" />
            {t("missionPlan.objectives.add")}
          </button>
        </form>
      ) : null}
      {/* Only on a mission that can still be edited, and only while the objective still exists: a
          re-read that drops it closes the dialog rather than editing a row that is gone. */}
      {onOps && directing
        ? (() => {
            const target = objectives.find((o) => o.key === directing);
            return target ? (
              <ObjectiveDirectionDialog
                key={target.key}
                objective={target}
                onApply={applyDirection}
                onClose={() => setDirecting(null)}
              />
            ) : null;
          })()
        : null}
    </>
  );
}
