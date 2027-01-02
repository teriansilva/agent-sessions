/** The cards inside an Ask turn (#1443 Phase 2, the mockup's `.card`).
 *
 *  **Question** — Ask stopped to ask one thing. Each option is a reply the SERVER stored with the
 *  question; tapping one sends its index, never words of the client's own. Free text is offered
 *  only when the question allows it. An unanswered question never blocks the box.
 *
 *  **Nudge** — a message Ask proposed for a session no mission holds. The exact text sits in a mono
 *  well, verbatim. The one filled control names its effect ("Send to …"); it and Dismiss post to
 *  the SAME approve / reject routes every other decision uses, so the delivery fence (screen
 *  re-checked before the first byte) is the existing one. Once decided, the controls give way to
 *  an outcome row — an LED plus a WORD, never colour alone — and the words are honest: "Delivered"
 *  means the terminal accepted the text, not that the agent did anything with it.
 *
 *  **Session** (#1443 Phase 3a) — a session Ask proposed to start: the project, the agent and the
 *  brief, verbatim. Permission bypass is a control ON the card, starting from the project's
 *  default, else the global one (#2351); the tap carries what it shows. "Started" means the
 *  agent's own store has the session and it received the brief; anything less proved says so, and nothing is retried.
 */
import { ChevronRight, Eye, FolderOpen, Play, Send, Square, SquareTerminal, TriangleAlert } from "lucide-react";
import { openSessionLimit } from "../../lib/sessionLimit";
import { type ReactNode, useCallback, useId, useRef, useState } from "react";

import { commandFolds, commandOver } from "./commandFold";
import type { AskCanvasState, AskCardChange, AskCommandCard, AskMessageCard } from "../../types/api";
import type {
  AskHandoffFile,
  AskTeamRow,
  AskNudgeCard,
  AskOperationCard,
  AskQuestionCard,
  AskSessionCard,
  AskUpdate,
} from "../../types/api";

import { FolderPickerModal } from "../FolderPickerModal";
import { LearnLine, LearnQuote } from "./LearnCard";
import { CanvasNote, LibraryContent, OpenInLibrary, OpenWorkflow } from "./LibraryContent";
import { FoldRow } from "./SpecialistContent";
import { Link } from "react-router-dom";
import { settingsPath } from "../../routes/settingsTabs";
import { PLAYBOOK_NEW_PATH, playbookEditPath, projectPath } from "../../lib/routes";
import { MISSION_ID_RE, missionLink } from "../../lib/missionLink";
import { Led, type LedTone, Stamp } from "../hud/Meters";
import c from "./AskCards.module.css";
import type { FollowRow } from "./askUpdates";
import { relTime } from "../../lib/format";
import { useBrand } from "../../app/brand";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { t as tr } from "../../lib/i18n/runtime";
import { useT } from "../../lib/i18n/useT";
import { opWord } from "./opWords";

type Translate = ReturnType<typeof useT>;

/** A forge warning's cause, without the "mission checks can't read <host>:" its heading says, and
 *  capitalised (#2534). The server's sentence otherwise reads as one. */
function forgeCause(reason: string): string {
  const cause = reason.replace(/^mission checks can't read [^:]+: /, "");
  return cause.charAt(0).toUpperCase() + cause.slice(1);
}

export function QuestionCard({
  ask,
  disabled,
  onAnswer,
}: {
  ask: AskQuestionCard;
  disabled: boolean;
  onAnswer: (reply: { option: number } | { text: string }) => void;
}) {
  const t = useT();
  const [text, setText] = useState("");
  const off = disabled || ask.answered;
  if (ask.route) return <RouteQuestion ask={ask} />;
  // The draft is never cleared on send: a failed answer keeps it to retry, and once the question
  // is ANSWERED (settled) the box is not rendered at all.
  return (
    <div className={c.card} data-testid="ask-question">
      <div className={c.head}>
        <span className={c.k}>{t("hqCards.question.kicker")}</span>
        <span className={c.st}>{ask.answered ? t("hqCards.question.answered") : t("hqCards.state.waiting")}</span>
      </div>
      <div className={c.body}>
        <p className={c.lead}>{ask.question}</p>
        {ask.options.length > 0 ? (
          <div className={c.opts} role="group" aria-label={t("hqCards.question.answers")}>
            {ask.options.map((o, i) => (
              <button
                key={i}
                type="button"
                className={c.opt}
                disabled={off}
                onClick={() => onAnswer({ option: i })}
                data-testid="ask-question-option"
              >
                {o}
              </button>
            ))}
          </div>
        ) : null}
        {ask.allow_text && !ask.answered ? (
          <form
            className={c.freeRow}
            onSubmit={(e) => {
              e.preventDefault();
              const v = text.trim();
              if (!v || off) return;
              onAnswer({ text: v });
            }}
          >
            <input
              aria-label={t("hqCards.question.own")}
              placeholder={t("hqCards.question.ownPlaceholder")}
              value={text}
              disabled={off}
              onChange={(e) => setText(e.target.value)}
              data-testid="ask-question-text"
            />
            <button type="submit" className={c.ghost} disabled={off || !text.trim()}>
              {t("hqCards.question.answer")}
            </button>
          </form>
        ) : null}
        {!ask.answered ? (
          <div className={c.note}>{t("hqCards.question.noBlock")}</div>
        ) : null}
      </div>
    </div>
  );
}

/** HQ's routing question (#2728): which project an item goes to, asked in plain words in the
 *  conversation (no card, no buttons). The question itself is HQ's answer text above, so it is not
 *  repeated here; this is only the quiet line under it: the files that go with the answer while it
 *  is open, then what the answer did. The Commander answers by writing back; the server matches
 *  the answer to one of the projects HQ named and remembers it, which the Commander can forget in
 *  the project's settings. */
function RouteQuestion({ ask }: { ask: AskQuestionCard }) {
  const t = useT();
  const route = ask.route!;
  const outcome = ask.answered ? route.outcome : undefined;
  const picked = outcome?.project_id
    ? route.projects.find((p) => p.id === outcome.project_id)
    : undefined;
  const files = !ask.answered && route.files.length > 0;
  if (!files && !outcome) return null;
  return (
    <div className={c.routeAsk} data-testid="ask-question" data-route="">
      {files ? (
        <p className={c.routeNote} data-testid="ask-route-files">
          {t("hqCards.route.files", { files: route.files.join(", ") })}
        </p>
      ) : null}
      {outcome ? (
        <div className={c.routeDone} role="status" data-testid="ask-route-outcome">
          {picked && outcome.remembered ? (
            <>
              <span>{t("hqCards.route.remembered", { about: route.about, project: picked.name })}</span>
              <Link className={c.inlineLink} to={projectPath(picked.id)}>
                {t("hqCards.route.change")}
              </Link>
            </>
          ) : picked ? (
            <span>{t("hqCards.route.notRemembered", { project: picked.name })}</span>
          ) : (
            <span>{t("hqCards.route.noneNamed")}</span>
          )}
          {outcome.dropped.length > 0 ? (
            <span className={c.routeDropped}>
              {t("hqCards.route.dropped", { files: outcome.dropped.join(", ") })}
            </span>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

type Tone = "ok" | "warn" | "bad" | "neutral";
/** An outcome's LED (#1531): the status tone it carries; it flashes once when the tone changes. */
const LED: Record<Tone, LedTone> = { ok: "up", warn: "att", bad: "down", neutral: "idle" };

/** The outcome words for a settled or in-flight proposal — from the ledger's own state. */
function outcome(p: AskNudgeCard, t: Translate): { word: string; tone: Tone; detail: string } | null {
  if (p.projection === "actionable") return null;
  if (p.projection === "unknown")
    return {
      word: t("hqCards.word.statusUnavailable"),
      tone: "warn",
      detail: t("hqCards.nudge.unknown"),
    };
  if (p.projection === "historical")
    return { word: t("hqCards.word.noLongerTracked"), tone: "neutral", detail: t("hqCards.nudge.historical") };
  if (p.projection === "in_flight_revocable")
    return {
      word: t("hqCards.word.queued"),
      tone: "neutral",
      detail: t("hqCards.nudge.queued"),
    };
  if (p.projection === "in_flight_locked")
    return { word: t("hqCards.word.sending"), tone: "neutral", detail: t("hqCards.nudge.sending") };
  switch (p.state) {
    case "delivered":
      return {
        word: t("hqCards.word.delivered"),
        tone: "ok",
        detail: t("hqCards.nudge.delivered"),
      };
    case "stale":
      return {
        word: t("hqCards.word.outOfDate"),
        tone: "warn",
        detail: t("hqCards.nudge.stale"),
      };
    case "expired":
      return { word: t("hqCards.word.expired"), tone: "warn", detail: t("hqCards.nudge.expired") };
    case "rejected":
      return { word: t("hqCards.word.dismissed"), tone: "neutral", detail: t("hqCards.detail.nothingSent") };
    case "indeterminate":
      return {
        word: t("hqCards.word.uncertain"),
        tone: "bad",
        detail: t("hqCards.nudge.indeterminate"),
      };
    default:
      return {
        word: t("hqCards.word.failed"),
        tone: "bad",
        detail: p.detail || t("hqCards.nudge.failed"),
      };
  }
}

export function NudgeCard({
  p,
  deciding,
  error = null,
  onApprove,
  onDismiss,
}: {
  p: AskNudgeCard;
  deciding: boolean;
  /** Why the last Send/Dismiss was refused (shown on the card, as the other cards do). */
  error?: string | null;
  onApprove: () => void;
  onDismiss: () => void;
}) {
  const t = useT();
  const out = outcome(p, t);
  const edge =
    out?.tone === "warn" ? c.edgeWarn : out?.tone === "bad" ? c.edgeBad : "";
  return (
    <div className={`${c.card} ${edge}`} data-testid="ask-nudge" data-state={p.state ?? p.projection}>
      <div className={c.head}>
        <span className={c.k}>{t("hqCards.kicker.proposal")}</span>
        {t("hqCards.nudge.title")}
        <span className={c.st}>{out ? out.word : t("hqCards.state.waiting")}</span>
      </div>
      <div className={`${c.body} ${out ? c.muted : ""}`}>
        <dl className={c.kv}>
          <dt>{t("hqCards.field.session")}</dt>
          <dd>{p.title || p.key}</dd>
          {p.interrupt ? (
            <>
              <dt>{t("hqCards.nudge.interrupt")}</dt>
              <dd data-testid="ask-nudge-interrupt">
                {p.text ? t("hqCards.nudge.interruptFirst") : t("hqCards.nudge.interruptOnly")}
              </dd>
            </>
          ) : null}
        </dl>
        {p.text ? (
          <>
            <div className={c.blockLabel}>{t("hqCards.block.textToSend")}</div>
            <div className={c.verbatim} data-testid="ask-nudge-text">
              {p.text}
            </div>
          </>
        ) : null}
        {error ? (
          <div className={c.note} role="alert" data-testid="ask-nudge-error">
            <span>{error}</span>
          </div>
        ) : null}
        {!out ? (
          <div className={c.note}>
            <Eye size={14} aria-hidden="true" />
            <span>{t("hqCards.nudge.note")}</span>
          </div>
        ) : null}
      </div>
      {!out ? (
        <div className={c.actions}>
          <button
            type="button"
            className={c.cta}
            disabled={deciding || !p.can_approve}
            onClick={onApprove}
            data-testid="ask-nudge-send"
          >
            <Send size={15} aria-hidden="true" />
            {t("hqCards.nudge.send", { title: p.title || t("hqCards.nudge.thisSession") })}
          </button>
          <button
            type="button"
            className={c.ghost}
            disabled={deciding || !p.can_reject}
            onClick={onDismiss}
            data-testid="ask-nudge-dismiss"
          >
            {t("hqCards.action.dismiss")}
          </button>
        </div>
      ) : (
        <>
          <div className={c.outcome} role="status" data-testid="ask-nudge-outcome">
            <Led tone={LED[out.tone]} />
            <span className={`${c.ow} ${c[`ow_${out.tone}`]}`}>{out.word}</span>
            <span className={c.od}>{out.detail}</span>
          </div>
          {p.can_reject ? (
            // Whatever the server projection permits stays on offer — an approved message that
            // has not been claimed yet can still be revoked.
            <div className={c.actions}>
              <button
                type="button"
                className={c.ghost}
                disabled={deciding}
                onClick={onDismiss}
                data-testid="ask-nudge-dismiss"
              >
                {t("hqCards.action.dismiss")}
              </button>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

/** The names the Changed line uses for a card's fields (#2251), read at use time; anything else as
 *  the server says. */
const CHANGE_FIELD: Record<string, string> = {
  get name() {
    return tr("hqCards.changed.field.name");
  },
  get project() {
    return tr("hqCards.changed.field.project");
  },
  get folder() {
    return tr("hqCards.changed.field.folder");
  },
  get agent() {
    return tr("hqCards.changed.field.agent");
  },
  get model() {
    return tr("hqCards.changed.field.model");
  },
  get effort() {
    return tr("hqCards.changed.field.effort");
  },
  get brief() {
    return tr("hqCards.changed.field.brief");
  },
  get recipient() {
    return tr("hqCards.changed.field.recipient");
  },
  get text() {
    return tr("hqCards.changed.field.text");
  },
  get action() {
    return tr("hqCards.changed.field.action");
  },
  get target() {
    return tr("hqCards.changed.field.target");
  },
  get content() {
    return tr("hqCards.changed.field.content");
  },
};

/** What changed against the card HQ replaced (#2251 G5): that card is no longer drawn, so this line
 *  is its trace on the one that took its place. The values are the server's stored text, drawn as
 *  text. A long text (a brief, a message) is named, not quoted. */
export function Changed({ changes, replaces }: { changes?: AskCardChange[]; replaces?: string }) {
  const t = useT();
  if (!replaces) return null;
  const rows = changes ?? [];
  const fieldName = (field: string) =>
    Object.hasOwn(CHANGE_FIELD, field) ? CHANGE_FIELD[field] : field;
  return (
    <div className={c.changed} data-testid="ask-card-changed">
      <b>{t("hqCards.changed.label")}</b>
      <span>
        {rows.length === 0
          ? t("hqCards.changed.corrected")
          : rows.map((x, i) => (
              <span key={x.field}>
                {i ? ", " : ""}
                {x.from || x.to
                  ? rich(
                      t(
                        "hqCards.changed.row",
                        protect({
                          field: fieldName(x.field),
                          from: x.from || t("hqCards.changed.none"),
                          to: x.to || t("hqCards.changed.none"),
                        }),
                      ),
                      [(v) => <s>{v}</s>],
                    )
                  : t("hqCards.changed.rowChanged", { field: fieldName(x.field) })}
              </span>
            ))}
      </span>
    </div>
  );
}

/** The outcome words for a session proposal — from the server's own state. */
/** A card HQ replaced with a corrected one (#2120): dismissed when the new card was staged, and
 *  said so — never on a card something else decided first. */
const replaced = (t: Translate) => ({
  word: t("hqCards.word.replaced"),
  tone: "neutral" as Tone,
  detail: t("hqCards.detail.replaced"),
});
const isReplaced = (p: { state: string; replaced_by?: string }) =>
  p.state === "dismissed" && Boolean(p.replaced_by);

function sessionOutcome(p: AskSessionCard, t: Translate): { word: string; tone: Tone; detail: string } | null {
  switch (p.state) {
    case "pending":
      return null;
    case "deciding":
      return {
        word: t("hqCards.word.starting"),
        tone: "neutral",
        detail: t("hqCards.session.deciding"),
      };
    case "started":
      return {
        word: t("hqCards.word.started"),
        tone: "ok",
        detail: t("hqCards.session.started"),
      };
    case "unconfirmed":
      return { word: t("hqCards.word.notConfirmed"), tone: "bad", detail: p.reason || t("hqCards.session.check") };
    case "failed":
      return { word: t("hqCards.word.failed"), tone: "bad", detail: p.reason || t("hqCards.session.nothingStarted") };
    case "stale":
      return {
        word: t("hqCards.word.outOfDate"),
        tone: "warn",
        detail: p.reason
          ? t("hqCards.session.staleReason", { reason: p.reason })
          : t("hqCards.session.nothingStarted"),
      };
    case "dismissed":
      return { word: t("hqCards.word.dismissed"), tone: "neutral", detail: t("hqCards.session.nothingStarted") };
    case "interrupted":
      return { word: t("hqCards.word.interrupted"), tone: "bad", detail: p.reason || t("hqCards.session.check") };
    case "unknown":
      return {
        word: t("hqCards.word.statusUnavailable"),
        tone: "warn",
        detail: t("hqCards.session.unknown"),
      };
    default:
      return {
        word: t("hqCards.word.noLongerTracked"),
        tone: "neutral",
        detail: t("hqCards.session.gone"),
      };
  }
}

export function SessionCard({
  p,
  deciding,
  error,
  onStart,
  onDismiss,
  ways,
}: {
  p: AskSessionCard;
  deciding: boolean;
  /** Why the last tap was refused, when the card itself did not change. */
  error: string | null;
  onStart: (bypass: boolean) => void;
  onDismiss: () => void;
  /** Open / Open in map, for a started session. */
  ways?: ReactNode;
}) {
  // The control starts from the card's starting value. A NEW starting value (the default changed
  // and the card asks again) remounts the card — its parent keys it on that value.
  const t = useT();
  const [bypass, setBypass] = useState(p.bypass_default);
  const out = isReplaced(p) ? replaced(t) : sessionOutcome(p, t);
  const edge = out?.tone === "warn" ? c.edgeWarn : out?.tone === "bad" ? c.edgeBad : "";
  const name = p.title || t("hqCards.session.thisProject");
  const api = p.runtime === "api";
  // #2351: the switch is offered wherever the agent can skip prompts — every terminal agent, and
  // an API client whose adapter maps it. One that can't always asks, so its card has no switch.
  const switchable = p.can_bypass ?? !api;
  const start = api
    ? t("hqCards.session.startApi", { name })
    : p.runtime === "pty"
      ? t("hqCards.session.startPty", { name })
      : t("hqCards.session.start", { name });
  // HQ started it itself under the Commander's Authority setting (#2391).
  const byHq = p.decided_by === "hq";
  // A subagent's start (#2398): HQ spawned it for a task.
  const sub = Boolean(p.subagent);
  const kicker = byHq
    ? p.state === "started"
      ? sub
        ? t("hqCards.session.startedByHqSub")
        : t("hqCards.session.startedByHq")
      : t("hqCards.kicker.byHq")
    : p.state === "pending" && p.reason
      ? t("hqCards.kicker.asksFirst")
      : sub
        ? t("hqCards.session.startSub")
        : t("hqCards.kicker.proposal");
  return (
    <div
      className={`${c.card} ${edge}`}
      data-testid="ask-session"
      data-state={p.state}
      data-subagent={p.subagent ?? undefined}
    >
      <div className={c.head}>
        <span className={c.k} data-testid="ask-session-kicker">
          {kicker}
        </span>
        {sub ? t("hqCards.session.subagent") : t("hqCards.field.session")}
        <span className={c.st}>{out ? out.word : t("hqCards.state.waiting")}</span>
      </div>
      <Changed changes={p.changes} replaces={p.replaces} />
      <div className={`${c.body} ${out && p.state !== "deciding" ? c.muted : ""}`}>
        <dl className={c.kv}>
          <dt>{t("hqCards.field.project")}</dt>
          <dd>{p.title}</dd>
          <dt>{t("hqCards.field.agent")}</dt>
          <dd>{p.agent}</dd>
          <StartsWith model={p.model} effort={p.effort} skills={p.skills} />
          {p.runtime ? (
            <>
              <dt>{t("hqCards.field.session")}</dt>
              <dd data-testid="ask-session-kind" data-runtime={p.runtime}>
                {api
                  ? switchable
                    ? t("hqCards.session.api")
                    : t("hqCards.session.apiAsks")
                  : t("hqCards.session.terminal")}
              </dd>
            </>
          ) : null}
          {out && p.bypass !== null ? (
            <>
              <dt>{t("hqCards.session.bypass")}</dt>
              <dd data-testid="ask-session-bypass-used">
                {p.bypass ? t("hqCards.session.bypassUsedOn") : t("hqCards.session.bypassUsedOff")}
              </dd>
            </>
          ) : null}
          <FilesRow files={p.files} />
        </dl>
        <div className={c.blockLabel}>{t("hqCards.session.brief")}</div>
        <div className={c.verbatim} data-testid="ask-session-brief">
          {p.text}
        </div>
        {byHq ? <ByHqNote testId="ask-session-by-hq" /> : null}
        {p.state === "pending" ? (
          <FilesNote files={p.files} note={t("hqCards.files.noteFirst")} />
        ) : null}
        {p.state === "pending" ? (
          <AsksFirst reason={p.reason} testId="ask-session-asks-first" />
        ) : null}
        {!out ? (
          <>
            {!switchable ? (
              <div className={c.note} data-testid="ask-session-asks">
                <span>{t("hqCards.session.alwaysAsks")}</span>
              </div>
            ) : (
              <label className={c.switchRow} data-testid="ask-session-bypass">
                <input
                  type="checkbox"
                  role="switch"
                  checked={bypass}
                  disabled={deciding || !p.can_start}
                  onChange={(e) => setBypass(e.target.checked)}
                  aria-describedby={`bypass-${p.action_id}`}
                />
                <span className={c.switchText}>
                  <span className={c.switchName}>
                    {bypass ? t("hqCards.session.bypassOn") : t("hqCards.session.bypassOff")}
                  </span>
                  <span id={`bypass-${p.action_id}`} className={c.switchRisk}>
                    {bypass ? t("hqCards.session.bypassOnRisk") : t("hqCards.session.bypassOffRisk")}
                  </span>
                </span>
              </label>
            )}
            {p.notice === "busy" ? (
              <div className={c.note} role="status" data-testid="ask-session-notice">
                <span>{t("hqCards.session.busy")}</span>
              </div>
            ) : null}
            {p.notice === "capacity" ? (
              <div className={c.note} role="status" data-testid="ask-session-notice">
                <span>
                  {t("hqCards.session.capacity", { reason: p.reason || t("hqCards.session.poolFull") })}
                </span>
              </div>
            ) : null}
            {p.notice === "session_limit" ? (
              <div className={c.note} role="status" data-testid="ask-session-notice">
                {rich(t("hqCards.session.limit"), [
                  (v) => <span>{v}</span>,
                  (v) => (
                    <button type="button" onClick={() => openSessionLimit()}>
                      {v}
                    </button>
                  ),
                  (v) => <span>{v}</span>,
                ])}
              </div>
            ) : null}
            {p.notice === "default_changed" ? (
              <div className={c.note} role="status" data-testid="ask-session-notice">
                <span>{t("hqCards.session.defaultChanged")}</span>
              </div>
            ) : null}
            {error ? (
              <div className={c.note} role="alert" data-testid="ask-session-error">
                <span>{error}</span>
              </div>
            ) : null}
          </>
        ) : null}
      </div>
      {!out ? (
        <div className={c.actions}>
          <button
            type="button"
            className={c.cta}
            disabled={deciding || !p.can_start}
            onClick={() => onStart(switchable ? bypass : false)}
            data-testid="ask-session-start"
          >
            <Play size={15} aria-hidden="true" />
            {start}
          </button>
          <button
            type="button"
            className={c.ghost}
            disabled={deciding || !p.can_dismiss}
            onClick={onDismiss}
            data-testid="ask-session-dismiss"
          >
            {t("hqCards.action.dismiss")}
          </button>
        </div>
      ) : (
        <div className={c.outcome} role="status" data-testid="ask-session-outcome">
          <Led tone={LED[out.tone]} />
          <span className={`${c.ow} ${c[`ow_${out.tone}`]}`}>{out.word}</span>
          <span className={c.od}>{out.detail}</span>
          {p.state === "started" && ways ? <span className={c.ways}>{ways}</span> : null}
        </div>
      )}
    </div>
  );
}

/** A followed session's latest state (#1443 Phase 4, #1755): an LED plus a WORD and a short
 *  detail, authored here from the update's kind, never model text. */
const UPDATE_WORDS: Record<AskUpdate["kind"], { word: string; tone: Tone; detail: string }> = {
  finished: {
    get word() {
      return tr("hqCards.follow.finished");
    },
    tone: "neutral",
    get detail() {
      return tr("hqCards.follow.finishedDetail");
    },
  },
  needs_you: {
    get word() {
      return tr("hqCards.follow.needsYou");
    },
    tone: "warn",
    get detail() {
      return tr("hqCards.follow.needsYouDetail");
    },
  },
  ended: {
    get word() {
      return tr("hqCards.follow.ended");
    },
    tone: "neutral",
    get detail() {
      return tr("hqCards.follow.endedDetail");
    },
  },
  // #1517: a nudge reached it, but this conversation already follows its limit.
  not_followed: {
    get word() {
      return tr("hqCards.follow.notFollowed");
    },
    tone: "neutral",
    get detail() {
      return tr("hqCards.follow.notFollowedDetail");
    },
  },
  // #2397: the Commander typed in a session HQ drove from this conversation.
  taken_over: {
    get word() {
      return tr("hqCards.follow.takenOver");
    },
    tone: "warn",
    get detail() {
      return tr("hqCards.follow.takenOverDetail");
    },
  },
};

/** Every session the conversation follows, as ONE block at the thread's end (#1755): a row per
 *  session that changes in place, never a row per change between turns. A row is its title, then
 *  its newest state — a WORD, the detail, when it changed and how many changes there were — with
 *  Open and Unfollow. A follow with no change yet is no state, so no LED: the flat accent square
 *  is the non-status bullet (design.md §3); Unfollow never waits for the first change (Hermes on
 *  #1500). Rows re-sort, so the block is no live region: one hidden status line says the newest
 *  change by arrival, with its session's change count, so every update — even a repeat of the
 *  same word at the same time — changes the text once, and a re-sort changes nothing. */
export function FollowingBlock({
  rows,
  busy,
  onUnfollow,
  open,
}: {
  rows: FollowRow[];
  busy: (key: string) => boolean;
  onUnfollow: (key: string) => void;
  /** The session's way in (Open). */
  open: (row: FollowRow) => ReactNode;
}) {
  const t = useT();
  if (!rows.length) return null;
  const n = rows.filter((r) => r.followed).length;
  const newest = rows.reduce<FollowRow | null>(
    (m, r) => (r.latest && r.order > (m?.order ?? -1) ? r : m),
    null,
  );
  return (
    <section
      className={`${c.card} ${c.follows}`}
      aria-label={t("hqCards.follow.label")}
      data-testid="ask-following"
    >
      <div className={c.head}>
        <span className={c.k}>{t("hqCards.follow.kicker")}</span>
        {t("hqCards.follow.count", { count: n, n: String(n) })}
      </div>
      {rows.map((r) => {
        const w = r.latest ? UPDATE_WORDS[r.latest.kind] : null;
        return (
          <div
            key={r.key}
            className={c.follow}
            data-testid="ask-follow-row"
            data-kind={r.latest?.kind ?? "following"}
          >
            {w ? <Led tone={LED[w.tone]} /> : <span className={c.bullet} aria-hidden="true" />}
            <span className={c.followBody}>
              <span className={c.followTitle}>{r.title || t("hqCards.follow.aSession")}</span>
              <span className={c.followMeta}>
                {w && r.latest ? (
                  <>
                    <span className={`${c.ow} ${c[`ow_${w.tone}`]}`}>{w.word}</span>
                    {` · ${w.detail} · ${relTime(r.latest.ts)}`}
                    {r.changes > 1 ? ` · ${t("hqCards.follow.changes", { count: r.changes, n: String(r.changes) })}` : ""}
                  </>
                ) : (
                  <>
                    <span className={`${c.ow} ${c.ow_hud}`}>{t("hqCards.follow.kicker")}</span>
                    {` · ${t("hqCards.follow.noChange")}`}
                  </>
                )}
              </span>
            </span>
            <span className={c.ways}>
              {r.latest?.kind !== "ended" ? open(r) : null}
              {r.followed ? (
                <button
                  type="button"
                  className={c.ghost}
                  disabled={busy(r.key)}
                  onClick={() => onUnfollow(r.key)}
                  aria-label={t("hqCards.follow.unfollowLabel", { title: r.title || t("hqCards.nudge.thisSession") })}
                  data-testid="ask-follow-unfollow"
                >
                  {t("hqCards.follow.unfollow")}
                </button>
              ) : null}
            </span>
          </div>
        );
      })}
      <span className="sr-only" role="status" data-testid="ask-follow-status">
        {newest?.latest
          ? newest.changes > 1
            ? t("hqCards.follow.statusChanges", {
                title: newest.title || t("hqCards.follow.aSession"),
                word: UPDATE_WORDS[newest.latest.kind].word,
                count: newest.changes,
                n: String(newest.changes),
              })
            : t("hqCards.follow.status", {
                title: newest.title || t("hqCards.follow.aSession"),
                word: UPDATE_WORDS[newest.latest.kind].word,
              })
          : ""}
      </span>
    </section>
  );
}

/** A change HQ proposed to a session or project (#1559). The wording is the server's: the Action
 *  row, the Target, and the sentence for what the tap does. The risk is a stamp; a destructive one
 *  gets the danger CTA and a note naming the loss. A folder is the OPERATOR's pick, made here with
 *  the shared folder picker — the model never names one — and "New folder" in it creates the
 *  folder at once, which the card says plainly. Once decided, the controls give way to an LED and
 *  a WORD; the detail is the route's own sentence. */
const operationOutcomes = (
  t: Translate,
): Record<string, { word: string; tone: Tone; detail: (p: AskOperationCard) => string }> => ({
  deciding: { word: t("hqCards.word.running"), tone: "neutral", detail: () => t("hqCards.operation.running") },
  done: { word: t("hqCards.word.done"), tone: "ok", detail: (p) => p.summary },
  partly_done: { word: t("hqCards.word.partlyDone"), tone: "warn", detail: (p) => p.summary },
  failed: { word: t("hqCards.word.failed"), tone: "bad", detail: (p) => p.summary || t("hqCards.operation.failed") },
  stale: {
    word: t("hqCards.word.outOfDate"),
    tone: "warn",
    detail: (p) => (p.reason ? `${p.reason}.`.replace(/\.\.$/, ".") : t("hqCards.detail.nothingRan")),
  },
  dismissed: { word: t("hqCards.word.dismissed"), tone: "neutral", detail: () => t("hqCards.detail.nothingRan") },
  interrupted: { word: t("hqCards.word.interrupted"), tone: "warn", detail: (p) => p.reason },
  unconfirmed: { word: t("hqCards.word.ranUnconfirmed"), tone: "warn", detail: (p) => p.summary },
  // A move that committed but did not finish (#1786): Finish runs it again from where it stopped.
  unsettled: { word: t("hqCards.word.notFinished"), tone: "warn", detail: (p) => p.summary },
  // Nothing changed: the store refused it (#1938), or a skill import the Library can't store was
  // staged settled (#2145). A warning, never the red of a failure.
  refused: { word: t("hqCards.word.refused"), tone: "warn", detail: (p) => p.summary || t("hqCards.operation.refused") },
  unknown: {
    word: t("hqCards.word.statusUnavailable"),
    tone: "neutral",
    detail: () => t("hqCards.operation.unknown"),
  },
  gone: { word: t("hqCards.word.noLongerTracked"), tone: "neutral", detail: () => t("hqCards.operation.gone") },
});

/** The card head's noun, by catalog group (`sessions.archive_older` reads Session), read at use
 *  time. */
const OPERATION_GROUP: Record<string, string> = {
  get project() {
    return tr("hqCards.group.project");
  },
  get playbook() {
    return tr("hqCards.group.playbook");
  },
  get skill() {
    return tr("hqCards.group.skill");
  },
  get automation() {
    return tr("hqCards.group.automation");
  },
  get specialist() {
    return tr("hqCards.group.specialist");
  },
  get secret() {
    return tr("hqCards.group.secret");
  },
  get mission() {
    return tr("hqCards.group.mission");
  },
  get mcp() {
    return tr("hqCards.group.mcp");
  },
  // Keeping the Commander's correction as a standing rule or a note (#2729).
  get learn() {
    return tr("hqCards.group.learn");
  },
  get workflow() {
    return tr("hqCards.group.workflow");
  },
  get forge() {
    return tr("hqCards.group.forge"); // #2998
  },
};

/** What a card HQ ran itself is called (#2390, #2391, #2396): the verb once it went through,
 *  "By HQ" for any other outcome (the outcome line says what happened). */
const BY_HQ_VERB: Record<string, string> = {
  get "automation.run_now"() {
    return tr("hqCards.byHq.ran");
  },
  get "mission.relay"() {
    return tr("hqCards.byHq.sent");
  },
  // Driving an API session (#2397).
  get "session.send"() {
    return tr("hqCards.byHq.sent");
  },
  get "session.interrupt"() {
    return tr("hqCards.byHq.interrupted");
  },
  get "session.withdraw"() {
    return tr("hqCards.byHq.withdrawn");
  },
  get "session.adopt"() {
    return tr("hqCards.byHq.driven");
  },
  // A correction kept (#2729).
  get "learn.rule"() {
    return tr("hqCards.byHq.saved");
  },
  get "learn.note"() {
    return tr("hqCards.byHq.saved");
  },
  // The destructive class (#2396): said by what it did.
  get "session.archive"() {
    return tr("hqCards.byHq.archived");
  },
  get "session.close"() {
    return tr("hqCards.byHq.closed");
  },
  get "sessions.archive_older"() {
    return tr("hqCards.byHq.archived");
  },
  get "project.archive"() {
    return tr("hqCards.byHq.archived");
  },
  get "project.delete"() {
    return tr("hqCards.byHq.deleted");
  },
  get "playbook.edit"() {
    return tr("hqCards.byHq.saved");
  },
  get "memory.delete"() {
    return tr("hqCards.byHq.forgotten");
  },
};
function operationByHq(p: AskOperationCard, t: Translate): string {
  if (p.state !== "done" && p.state !== "partly_done") return t("hqCards.kicker.byHq");
  return Object.hasOwn(BY_HQ_VERB, p.op) ? BY_HQ_VERB[p.op] : t("hqCards.byHq.done");
}

/** HQ did it itself: the one line under the content, with the way to the setting that let it. */
function ByHqNote({ testId }: { testId: string }) {
  const t = useT();
  return (
    <p className={c.quiet} data-testid={testId}>
      {rich(t("hqCards.byHq.note"), [(v) => <Link to={settingsPath("ai-hq", "hq-authority-h")}>{v}</Link>])}
    </p>
  );
}

/** Why a card HQ could have run itself waits for you (#2391, D4): the server's own reason. */
function AsksFirst({ reason, testId }: { reason?: string; testId: string }) {
  if (!reason) return null;
  return (
    <p className={c.asksFirst} role="note" data-testid={testId}>
      {reason}.
    </p>
  );
}

/** An automation the tap lets run unattended reads as such, not as a bare "External". */
const UNATTENDED = new Set([
  "automation.enable",
  "automation.widen",
  // Setting a gallery item up is consent to what its automation runs (#2731).
  "workflow.install",
]);
/** The largest secret file the Library takes (`vault_files.MAX_BYTES`). */
const SECRET_FILE_MAX = 256 * 1024;
const formatBytes = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);
const fileSize = (n: number) =>
  n >= 1024 * 1024 ? `${(n / (1024 * 1024)).toFixed(1)} MB` : formatBytes(n);
const FILE_KIND: Record<AskHandoffFile["kind"], string> = {
  get image() {
    return tr("hqCards.files.kind.image");
  },
  get text() {
    return tr("hqCards.files.kind.text");
  },
  get other() {
    return tr("hqCards.files.kind.other");
  },
};

/** What a session card starts with beyond its agent: the model and level HQ picked, and the
 *  Library skills it gives (#2849). Each absent when it has none. */
function StartsWith({ model, effort, skills }: { model?: string; effort?: string; skills?: string[] }) {
  const t = useT();
  return (
    <>
      {model ? (
        <>
          <dt>{t("newSession.form.model")}</dt>
          <dd data-testid="ask-session-model">
            {effort ? t("hqCards.session.modelEffort", { model, effort }) : model}
          </dd>
        </>
      ) : null}
      {skills?.length ? (
        <>
          <dt>{t("newSession.skills.head")}</dt>
          <dd data-testid="ask-session-skills">{skills.join(", ")}</dd>
        </>
      ) : null}
    </>
  );
}

/** The files a card hands to the session (#2572): one row in the card's facts, each file's whole
 *  name (wrapped, never cut), its kind and size, shown before anything starts or is sent. */
function FilesRow({ files }: { files?: AskHandoffFile[] }) {
  const t = useT();
  if (!files?.length) return null;
  return (
    <>
      <dt>{t("newSession.form.files")}</dt>
      <dd>
        <ul className={c.files} data-testid="ask-card-files">
          {files.map((f, i) => (
            <li key={i}>
              <span className={c.fileName}>{f.name}</span>
              <span className={c.fileMeta}>
                {Object.hasOwn(FILE_KIND, f.kind) ? FILE_KIND[f.kind] : FILE_KIND.other} · {fileSize(f.size)}
              </span>
            </li>
          ))}
        </ul>
      </dd>
    </>
  );
}

/** What a pending card with files says once (#2572): copies go along, the chat keeps its own. */
function FilesNote({ files, note }: { files?: AskHandoffFile[]; note: string }) {
  if (!files?.length) return null;
  return (
    <div className={c.note} data-testid="ask-card-files-note">
      {note}
    </div>
  );
}

/** Turning a secret's agent access on (#1786) widens what agents can read: said on the stamp. So
 * do letting projects use a shared secret and turning an MCP server on for projects (#2163). */
const WIDENS = new Set(["secret.access_on", "secret.bind", "mcp.enable"]);
/** Installing an MCP server package (#2163) puts third-party code in every session that gets it. */
const THIRD_PARTY = new Set(["mcp.install"]);
/** Storing a shared file as a secret (#1786) deletes the chat copy once the Library holds it. */
const MOVES = new Set(["secret.store_attachment"]);

/** What a specialist card adds under its sentence (#1938), while it waits: what the tap does not
 *  do. Archiving deletes nothing; unarchiving changes nothing about it. */
const SPECIALIST_NOTE: Record<string, string> = {
  get "specialist.archive"() {
    return tr("hqCards.specialist.archiveNote");
  },
  get "specialist.unarchive"() {
    return tr("hqCards.specialist.unarchiveNote");
  },
};

/** A risk's stamp; the label is read at use time. */
const RISK_STAMP: Record<AskOperationCard["risk"], { label: string; tone?: "down" | "hud" }> = {
  reversible: {
    get label() {
      return tr("hqCards.risk.reversible");
    },
  },
  destructive: {
    get label() {
      return tr("hqCards.risk.destructive");
    },
    tone: "down",
  },
  external: {
    get label() {
      return tr("hqCards.risk.external");
    },
    tone: "hud",
  },
};

/** The states an action's one line draws (#2768): settled. Running, waiting and a move that can
 *  be finished keep the card. */
const LINE_STATES = new Set([
  "done",
  "partly_done",
  "failed",
  "stale",
  "interrupted",
  "unconfirmed",
  "refused",
]);

/** An action HQ ran itself in console mode, or an Undo of one, as ONE line (#2768, #2494 N1): a
 *  mark, what it did, its outcome, and Undo where the action has an exact inverse. The words are
 *  the server's (the label, the target, the route's own outcome). */
function ActLine({
  p,
  word,
  tone,
  deciding,
  error,
  onUndo,
}: {
  p: AskOperationCard;
  word: string;
  tone: Tone;
  deciding: boolean;
  error: string | null;
  onUndo?: () => void;
}) {
  const t = useT();
  const undone = Boolean(p.undone);
  const ok = tone === "ok";
  const mark = undone ? "↺" : ok ? "✓" : "!";
  // What HQ filed (#2875) says where, in every state: another account's files land out of sight.
  const whole = !ok || /^(storage|calendar|forge)\./.test(p.op);
  const told = undone ? t("hqCards.act.undone") : p.summary && whole ? p.summary : word;
  return (
    <div data-testid="ask-act-line-wrap">
      <div
        className={c.actLine}
        data-testid="ask-act-line"
        data-state={p.state}
        data-tone={tone}
        data-undone={undone ? "true" : undefined}
      >
        <span className={c.actMark} aria-hidden>
          {mark}
        </span>
        <span className={c.actText}>
          {p.undo_of ? t("hqCards.act.undoOf", { label: opWord(t, p.op, "label", p.label) }) : opWord(t, p.op, "label", p.label)}
          {p.title ? ` · ${p.title}` : ""}
          <span className={c.actMeta} data-testid="ask-act-line-outcome">
            {told}
          </span>
        </span>
        <OpenOnForge card={p} />
        {p.can_undo && onUndo ? (
          <button
            type="button"
            className={c.actUndo}
            disabled={deciding}
            onClick={onUndo}
            data-testid="ask-act-undo"
          >
            {t("hqCards.act.undo")}
          </button>
        ) : null}
      </div>
      {error ? (
        <p className={c.actError} role="alert" data-testid="ask-act-line-error">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** The page of what a forge card wrote (#2998), in a new tab. */
function OpenOnForge({ card }: { card: AskOperationCard }) {
  const t = useT();
  if (!card.forge_url || !/^https?:\/\//.test(card.forge_url)) return null;
  return (
    <a
      className={c.libraryLink}
      href={card.forge_url}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="ask-open-forge"
    >
      {t("hqCards.act.openForge")}
    </a>
  );
}

export function OperationCard({
  p,
  deciding,
  error,
  onConfirm,
  onDismiss,
  onAskAgain,
  onUndo,
  watch = "",
  fold,
}: {
  p: AskOperationCard;
  deciding: boolean;
  /** Why the last tap was refused, when the card itself did not change. */
  error: string | null;
  onConfirm: (inputs?: { folder?: string; value?: string; file?: File }) => void;
  onDismiss: () => void;
  /** An out-of-date specialist card (#1938) offers "Ask HQ again": an ordinary follow-up message
   *  in this conversation. Absent where the card has no conversation to send it in. */
  onAskAgain?: () => void;
  /** Undo of an action HQ ran itself (#2768): offered on its one line where it has an inverse. */
  onUndo?: () => void;
  /** What a Library card's derived content depends on besides its draft (`LibraryContent`). */
  watch?: string;
  /** One of several specialist cards of a turn (#1938): it folds to one row, with this ordinal.
   *  A folded card shows no Confirm; it opens to the whole card. */
  fold?: number;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const bodyId = useId();
  const folded = fold !== undefined && !open;
  const isSpecialist = p.op.startsWith("specialist.");
  const [picked, setFolder] = useState("");
  // A secret's value (#1786): typed here, sent with the confirm and cleared at once. The field is
  // uncontrolled — the value lives in the DOM node only, never in React state or a `value`
  // attribute — and nothing else (a store, a draft, the card the server returns) ever holds it.
  const valueRef = useRef<HTMLInputElement>(null);
  const [typed, setTyped] = useState(false);
  const needsValue = p.needs.includes("value");
  const valueId = useId();
  // A secret FILE chosen here (#1786): held by this card until the confirm sends it, never read.
  const needsFile = p.needs.includes("file");
  const fileInput = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<File | null>(null);
  const [fileWhy, setFileWhy] = useState<Said>("");
  // A Library card (#1611) offers Confirm only once its content is on screen.
  const [shown, setShown] = useState(false);
  const [canvas, setCanvas] = useState<AskCanvasState | undefined>();
  const onShown = useCallback((v: boolean, at?: AskCanvasState) => {
    setShown(v);
    setCanvas(at);
  }, []);
  const [picking, setPicking] = useState<HTMLElement | null>(null);
  const out =
    p.state === "pending"
      ? null
      : isReplaced(p)
        ? { ...replaced(t), detail: () => replaced(t).detail }
        : operationOutcomes(t)[p.state];
  const needsFolder = p.needs.includes("folder");
  const choices = p.choices?.folder;
  const fromProject = Array.isArray(choices);
  // A pick from the project's own folders holds only while the server still offers it: a refresh
  // that drops the folder clears the pick, never confirms a folder the project no longer has.
  const folder = fromProject && !choices.includes(picked) ? "" : picked;
  const stamp = p.per_run_approval
    ? // A mission item (#2731): its automation prepares missions; no agent starts unapproved.
      { label: t("hqCards.stamp.perRun"), tone: "hud" as const }
    : UNATTENDED.has(p.op)
      ? { label: t("hqCards.stamp.unattended"), tone: "hud" as const }
    : WIDENS.has(p.op)
      ? { label: t("hqCards.stamp.widens"), tone: "hud" as const }
      : THIRD_PARTY.has(p.op)
        ? { label: t("hqCards.stamp.thirdParty"), tone: "hud" as const }
        : MOVES.has(p.op)
          ? { label: t("hqCards.stamp.moves"), tone: "hud" as const }
          : RISK_STAMP[p.risk];
  const danger = p.risk === "destructive";
  const ready =
    (!needsFolder || folder !== "") &&
    (!needsValue || typed) &&
    (!needsFile || chosen !== null) &&
    (!p.content || shown);
  const off = deciding || !p.can_confirm;
  // HQ ran it itself under the Commander's Authority setting (#2390): no tap was asked for.
  const byHq = p.decided_by === "hq";
  const edge = out?.tone === "warn" ? c.edgeWarn : out?.tone === "bad" ? c.edgeBad : "";
  if (out && p.op.startsWith("learn.")) {
    // What HQ kept of the Commander's words (#2729, N1–N7 on #2494): one line with Undo, never a
    // card. Only an entry still waiting is drawn as a card.
    return <LearnLine p={p} word={out.word} detail={out.detail(p)} led={LED[out.tone]} />;
  }
  if (
    p.line &&
    out &&
    fold === undefined &&
    LINE_STATES.has(p.state) &&
    // A forge card's text (#2998) is on the forge by then, one tap away.
    (!p.content || p.op.startsWith("forge.")) &&
    !p.team &&
    !p.library &&
    !p.mission &&
    !p.workflow
  ) {
    // Console mode (#2768): no card. A save, a mission, a team or a workflow keeps its card for
    // what it links to.
    return (
      <ActLine
        p={p}
        word={out.word}
        tone={out.tone}
        deciding={deciding}
        error={error}
        onUndo={onUndo}
      />
    );
  }
  return (
    <div
      className={`${c.card} ${edge} ${fold !== undefined ? c.fold : ""}`}
      data-testid="ask-operation"
      data-state={p.state}
      data-folded={fold === undefined ? undefined : String(folded)}
    >
      {fold !== undefined ? (
        <FoldRow
          id={p.action_id}
          ordinal={fold}
          title={p.title}
          open={open}
          onToggle={() => setOpen((v) => !v)}
          outcome={out ? { word: out.word, led: LED[out.tone], tone: out.tone } : null}
          controls={bodyId}
        />
      ) : (
        <div className={c.head}>
          <span className={c.k} data-testid="ask-operation-kicker">
            {byHq
              ? operationByHq(p, t)
              : p.state === "pending" && p.reason
                ? t("hqCards.kicker.asksFirst")
                : t("hqCards.kicker.proposal")}
          </span>
          {Object.hasOwn(OPERATION_GROUP, p.op.split(".")[0])
            ? OPERATION_GROUP[p.op.split(".")[0]]
            : t("hqCards.field.session")}
          <span className={c.st}>
            {out ? out.word : <Stamp tone={stamp.tone}>{stamp.label}</Stamp>}
          </span>
        </div>
      )}
      {folded ? null : (
      <>
      <Changed changes={p.changes} replaces={p.replaces} />
      <div
        id={bodyId}
        className={`${c.body} ${out && p.state !== "deciding" ? c.muted : ""}`}
      >
        <dl className={c.kv}>
          <dt>{t("hqCards.operation.action")}</dt>
          <dd>{opWord(t, p.op, "label", p.label)}</dd>
          {p.title ? (
            <>
              <dt>{t("hqCards.operation.target")}</dt>
              <dd>{p.title}</dd>
            </>
          ) : null}
          {needsFolder && !out ? (
            <>
              <dt>{t("hqCards.field.folder")}</dt>
              <dd data-testid="ask-operation-folder">{folder || t("hqCards.operation.chooseBelow")}</dd>
            </>
          ) : null}
          <FilesRow files={p.files} />
        </dl>
        <p className={c.lead} data-testid="ask-operation-text">
          {p.text}
        </p>
        <LearnQuote quote={p.quote} />
        {byHq ? <ByHqNote testId="ask-operation-by-hq" /> : null}
        {p.state === "pending" ? (
          <FilesNote files={p.files} note={t("hqCards.files.noteMessage")} />
        ) : null}
        {p.state === "pending" && p.op !== "playbook.draw" ? (
          <AsksFirst reason={p.reason} testId="ask-operation-asks-first" />
        ) : null}
        {p.team ? (
          <TeamRows rows={p.team} stale={p.state === "stale"} revision={p.team_revision ?? null} />
        ) : null}
        {p.forge_warning ? (
          // #2534: the mission's forge checks would read nothing — said BEFORE the tap.
          <div className={c.caution} role="note" data-testid="ask-forge-warning">
            <TriangleAlert size={14} aria-hidden />
            <div>
              {rich(
                t(
                  "hqCards.forge.warning",
                  protect({
                    host: p.forge_warning.host || t("hqCards.forge.thisForge"),
                    cause: forgeCause(p.forge_warning.reason),
                  }),
                ),
                [
                  (v) => <strong>{v}</strong>,
                  (v) => <Link to={settingsPath("ai-hq", "hq-forge")}>{v}</Link>,
                ],
              )}
            </div>
          </div>
        ) : null}
        {p.content ? (
          <LibraryContent
            id={p.action_id}
            onShown={onShown}
            // A specialist card marks a pin that moved once it is out of date; a playbook card's
            // list of specialists follows the conversation's other cards.
            watch={isSpecialist ? p.state : watch}
            stale={p.state === "stale"}
          />
        ) : null}
        {canvas && p.state === "pending" ? <CanvasNote canvas={canvas} drawn={p.op === "playbook.draw"} /> : null}
        {Object.hasOwn(SPECIALIST_NOTE, p.op) && (p.state === "pending" || p.state === "deciding") ? (
          <div className={c.quiet} role="note" data-testid="ask-specialist-note">
            {SPECIALIST_NOTE[p.op]}
          </div>
        ) : null}
        {needsFile && !out ? (
          <div className={c.secretField}>
            <span>{t("hqCards.field.file")}</span>
            <div className={c.secretFile}>
              <span data-testid="ask-operation-file">
                {chosen ? `${chosen.name} · ${formatBytes(chosen.size)}` : t("hqCards.secret.noFile")}
              </span>
              <button
                type="button"
                className={c.ghost}
                disabled={off}
                onClick={() => fileInput.current?.click()}
                data-testid="ask-operation-choose"
              >
                {chosen ? t("hqCards.secret.chooseAnother") : t("hqCards.secret.choose")}
              </button>
              <input
                ref={fileInput}
                type="file"
                hidden
                aria-label={t("hqCards.secret.fileLabel")}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  setFileWhy("");
                  if (!f) return;
                  if (f.size === 0 || f.size > SECRET_FILE_MAX) {
                    setChosen(null);
                    setFileWhy(
                      f.size === 0
                        ? keep("hqCards.secret.empty")
                        : keep("hqCards.secret.tooBig", { max: formatBytes(SECRET_FILE_MAX) }),
                    );
                    return;
                  }
                  setChosen(f);
                }}
              />
            </div>
            {fileWhy ? (
              <span role="alert" data-testid="ask-operation-file-why">
                {said(t, fileWhy)}
              </span>
            ) : null}
            <small>{t("hqCards.secret.fileNote")}</small>
          </div>
        ) : null}
        {needsValue && !out ? (
          <div className={c.secretField}>
            <label htmlFor={valueId}>{t("hqCards.secret.value")}</label>
            <input
              ref={valueRef}
              id={valueId}
              type="password"
              // Not the operator's login: a browser must never fill or offer a saved password here.
              autoComplete="new-password"
              spellCheck={false}
              maxLength={2000}
              disabled={off}
              onChange={(e) => setTyped(e.target.value !== "")}
              data-testid="ask-operation-value"
            />
            <small>{t("hqCards.secret.valueNote")}</small>
          </div>
        ) : null}
        {danger && !out ? (
          <div className={c.note} role="note" data-testid="ask-operation-danger">
            <span>{t("hqCards.operation.danger")}</span>
          </div>
        ) : null}
        {needsFolder && !out ? (
          fromProject ? (
            <div
              className={c.opts}
              role="radiogroup"
              aria-label={t("hqCards.field.folder")}
              onKeyDown={(e) => {
                // WAI-ARIA radio group, as `Seg`: one Tab stop, arrow keys move AND select.
                const delta =
                  e.key === "ArrowDown" || e.key === "ArrowRight"
                    ? 1
                    : e.key === "ArrowUp" || e.key === "ArrowLeft"
                      ? -1
                      : 0;
                if (!delta || off || choices.length === 0) return;
                e.preventDefault();
                const at = choices.indexOf(folder);
                const next =
                  choices[
                    at < 0
                      ? delta > 0
                        ? 0
                        : choices.length - 1
                      : (at + delta + choices.length) % choices.length
                  ];
                setFolder(next);
                e.currentTarget
                  .querySelector<HTMLElement>(`[data-value="${CSS.escape(next)}"]`)
                  ?.focus();
              }}
            >
              {choices.map((f, i) => (
                <button
                  key={f}
                  type="button"
                  role="radio"
                  aria-checked={folder === f}
                  tabIndex={folder === f || (folder === "" && i === 0) ? 0 : -1}
                  className={c.opt}
                  disabled={off}
                  onClick={() => setFolder(f)}
                  data-value={f}
                  data-testid="ask-operation-choice"
                >
                  {f}
                </button>
              ))}
            </div>
          ) : (
            <>
              <div className={c.opts}>
                <button
                  type="button"
                  className={c.ghost}
                  disabled={off}
                  onClick={(e) => setPicking(e.currentTarget)}
                  data-testid="ask-operation-pick"
                >
                  <FolderOpen size={15} aria-hidden="true" />
                  {folder ? t("hqCards.operation.chooseAnotherFolder") : t("hqCards.operation.chooseFolder")}
                </button>
              </div>
              <div className={c.note} role="note" data-testid="ask-operation-mkdir-note">
                <span>{t("hqCards.operation.mkdirNote")}</span>
              </div>
            </>
          )
        ) : null}
        {error ? (
          <div className={c.note} role="alert" data-testid="ask-operation-error">
            <span>{error}</span>
          </div>
        ) : null}
      </div>
      {!out ? (
        <div className={c.actions}>
          {canvas && canvas.state !== "saved" ? (
            <Link
              className={c.cta}
              to={`${canvas.new ? PLAYBOOK_NEW_PATH : playbookEditPath(canvas.id)}?from=${encodeURIComponent(p.action_id)}`}
              data-testid="ask-operation-canvas"
            >
              {t("hqLibrary.canvas.show")}
            </Link>
          ) : null}
          {p.op === "playbook.draw" || (canvas && canvas.state !== "open") ? null : (
          <button
            type="button"
            className={canvas ? c.ghost : danger ? c.ctaDanger : c.cta}
            disabled={off || !ready}
            onClick={() => {
              if (needsFile && chosen) {
                onConfirm({ file: chosen });
                setChosen(null);
              } else if (needsValue) {
                const field = valueRef.current;
                onConfirm({ value: field?.value ?? "" });
                if (field) field.value = "";
                setTyped(false);
              } else onConfirm(needsFolder ? { folder } : undefined);
            }}
            data-testid="ask-operation-confirm"
          >
            {canvas ? t("hqLibrary.canvas.asItIs") : opWord(t, p.op, "verb", p.verb)}
          </button>
          )}
          <button
            type="button"
            className={c.ghost}
            disabled={deciding || !p.can_dismiss}
            onClick={onDismiss}
            data-testid="ask-operation-dismiss"
          >
            {t("hqCards.action.dismiss")}
          </button>
          <OpenMission card={p} />
        </div>
      ) : (
        <div className={c.outcome} role="status" data-testid="ask-operation-outcome">
          <Led tone={LED[out.tone]} />
          <span className={`${c.ow} ${c[`ow_${out.tone}`]}`}>{out.word}</span>
          <span className={c.od}>{out.detail(p)}</span>
          {(p.state === "done" || p.state === "unconfirmed") && p.library ? (
            <OpenInLibrary saved={p.library} />
          ) : null}
          <OpenWorkflow card={p} />
          <OpenOnForge card={p} />
          <OpenMission card={p} />
          {p.undone ? (
            <span className={c.od} data-testid="ask-operation-undone">
              {t("hqCards.act.undone")}
            </span>
          ) : null}
          {p.can_undo && onUndo ? (
            // A card kept for what it links to (a setup, #2792) offers HQ's Undo here, as the
            // one line does (#2768).
            <button
              type="button"
              className={`${c.ghost} ${c.askAgain}`}
              disabled={deciding}
              onClick={onUndo}
              data-testid="ask-operation-undo"
            >
              {t("hqCards.act.undo")}
            </button>
          ) : null}
          {p.state === "stale" && isSpecialist && onAskAgain ? (
            <button
              type="button"
              className={`${c.ghost} ${c.askAgain}`}
              onClick={onAskAgain}
              data-testid="ask-operation-again"
            >
              {t("hqCards.operation.askAgain")}
            </button>
          ) : null}
          {p.state === "unsettled" && p.can_confirm ? (
            <button
              type="button"
              className={c.cta}
              disabled={deciding}
              onClick={() => onConfirm(undefined)}
              data-testid="ask-operation-finish"
            >
              {t("hqCards.operation.finish")}
            </button>
          ) : null}
        </div>
      )}
      </>
      )}
      {picking ? (
        <FolderPickerModal
          title={t("hqCards.operation.pickerTitle")}
          onPick={(path) => {
            setFolder(path);
            setPicking(null);
          }}
          onCancel={() => setPicking(null)}
          returnFocusTo={picking}
        />
      ) : null}
    </div>
  );
}


function messageOutcome(p: AskMessageCard, t: Translate): { word: string; tone: Tone; detail: string } | null {
  switch (p.state) {
    case "pending":
      return null;
    case "deciding":
      return { word: t("hqCards.word.sending"), tone: "neutral", detail: t("hqCards.message.sending") };
    case "sent":
      return { word: t("hqCards.word.sent"), tone: "ok", detail: t("hqCards.message.sent", { connector: p.connector }) };
    case "failed":
      return { word: t("hqCards.word.notSent"), tone: "bad", detail: p.reason || t("hqCards.detail.nothingSent") };
    case "unconfirmed":
    case "interrupted":
      return {
        word: t("hqCards.word.mayHaveBeenSent"),
        tone: "bad",
        detail:
          p.reason ||
          (p.sender !== undefined ? t("hqCards.message.unconfirmedMail") : t("hqCards.message.unconfirmedChat")),
      };
    case "stale":
      return {
        word: t("hqCards.word.outOfDate"),
        tone: "warn",
        detail: p.reason || t("hqCards.message.stale"),
      };
    case "dismissed":
      return { word: t("hqCards.word.dismissed"), tone: "neutral", detail: t("hqCards.detail.nothingSent") };
    case "unknown":
      return {
        word: t("hqCards.word.statusUnavailable"),
        tone: "warn",
        detail: t("hqCards.detail.unknown"),
      };
    default:
      return { word: t("hqCards.word.noLongerHere"), tone: "neutral", detail: t("hqCards.detail.noLongerHere") };
  }
}

/** A message HQ proposed through a messenger connector (#1833). The text block is the EXACT text a
 *  tap sends — shown as typed, never re-rendered as Markdown. Send and Dismiss carry nothing but
 *  the decision; the server sends its own stored entry. */
export function MessageCard({
  p,
  deciding,
  error = null,
  onSend,
  onDismiss,
}: {
  p: AskMessageCard;
  deciding: boolean;
  error?: string | null;
  onSend: () => void;
  onDismiss: () => void;
}) {
  const t = useT();
  const brand = useBrand();
  const out = isReplaced(p) ? replaced(t) : messageOutcome(p, t);
  const edge = out?.tone === "warn" ? c.edgeWarn : out?.tone === "bad" ? c.edgeBad : "";
  // An email (#1836): the server's From, To, subject and body, exactly as the transport sends them.
  const mail = p.sender !== undefined;
  // HQ sent it itself under the Commander's Authority setting (#2391).
  const byHq = p.decided_by === "hq";
  const kicker = byHq
    ? p.state === "sent"
      ? t("hqCards.byHq.sent")
      : t("hqCards.kicker.byHq")
    : p.state === "pending" && p.reason
      ? t("hqCards.kicker.asksFirst")
      : t("hqCards.kicker.proposal");
  return (
    <div className={`${c.card} ${edge}`} data-testid="ask-message" data-state={p.state}>
      <div className={c.head}>
        <span className={c.k} data-testid="ask-message-kicker">
          {kicker}
        </span>
        {mail ? t("hqCards.message.email") : t("hqCards.message.message")}
        <span className={c.st}>{out ? out.word : t("hqCards.state.waiting")}</span>
      </div>
      <Changed changes={p.changes} replaces={p.replaces} />
      <div className={`${c.body} ${out ? c.muted : ""}`}>
        <dl className={c.kv}>
          <dt>{t("hqCards.message.through")}</dt>
          <dd>{p.connector}</dd>
          {mail ? (
            <>
              <dt>{t("hqCards.message.from")}</dt>
              <dd data-testid="ask-message-from">{p.sender}</dd>
              <dt>{t("hqCards.message.to")}</dt>
              <dd data-testid="ask-message-to">
                {p.recipient !== p.address ? (
                  <>
                    {p.recipient} <span className={c.muted}>· {p.address}</span>
                  </>
                ) : (
                  p.address
                )}
              </dd>
              <dt>{t("hqCards.message.subject")}</dt>
              <dd data-testid="ask-message-subject">{p.subject}</dd>
            </>
          ) : (
            <>
              <dt>{t("hqCards.message.to")}</dt>
              <dd>
                {p.recipient}{" "}
                <span className={c.muted}>
                  · {p.recipient_kind}
                  {typeof p.recipient_members === "number"
                    ? ` · ${t("hqCards.message.members", { count: p.recipient_members, n: String(p.recipient_members) })}`
                    : ""}
                </span>
              </dd>
            </>
          )}
        </dl>
        <div className={c.blockLabel}>
          {mail ? t("hqCards.message.verbatim") : t("hqCards.block.textToSend")}
        </div>
        <div className={c.verbatim} data-testid="ask-message-text">
          {mail ? p.body : p.text}
        </div>
        {byHq ? <ByHqNote testId="ask-message-by-hq" /> : null}
        {p.state === "pending" ? (
          <AsksFirst reason={p.reason} testId="ask-message-asks-first" />
        ) : null}
        {error ? (
          <div className={c.note} role="alert" data-testid="ask-message-error">
            <span>{error}</span>
          </div>
        ) : null}
        {!out ? (
          <div className={c.note}>
            <Eye size={14} aria-hidden="true" />
            <span>
              {mail
                ? t("hqCards.message.noteMail", { product: brand.name, connector: p.connector })
                : t("hqCards.message.note", { product: brand.name, connector: p.connector })}
            </span>
          </div>
        ) : null}
      </div>
      {!out ? (
        <div className={c.actions}>
          <button
            type="button"
            className={c.cta}
            disabled={deciding || p.can_send === false}
            onClick={onSend}
            data-testid="ask-message-send"
          >
            <Send size={15} aria-hidden="true" />
            {t("hqCards.message.send", { recipient: p.recipient })}
          </button>
          <button
            type="button"
            className={c.ghost}
            disabled={deciding || p.can_dismiss === false}
            onClick={onDismiss}
            data-testid="ask-message-dismiss"
          >
            {t("hqCards.action.dismiss")}
          </button>
        </div>
      ) : (
        <div className={c.outcome} role="status" data-testid="ask-message-outcome">
          <Led tone={LED[out.tone]} />
          <span className={`${c.ow} ${c[`ow_${out.tone}`]}`}>{out.word}</span>
          <span className={c.od}>{out.detail}</span>
        </div>
      )}
    </div>
  );
}

function commandOutcome(
  p: AskCommandCard,
  t: Translate,
  product: string,
): { word: string; tone: Tone; detail: string } | null {
  const write = p.action === "write";
  const exitCode = (code: string) =>
    typeof p.ms === "number"
      ? t("hqCards.command.exitCodeTook", { code, s: (p.ms / 1000).toFixed(1) })
      : t("hqCards.command.exitCode", { code });
  switch (p.state) {
    case "pending":
      return null;
    case "deciding":
      return write
        ? { word: t("hqCards.word.writing"), tone: "neutral", detail: t("hqCards.command.writing") }
        : { word: t("hqCards.word.running"), tone: "neutral", detail: t("hqCards.command.running") };
    case "done":
      return write
        ? { word: t("hqCards.word.written"), tone: "ok", detail: t("hqCards.command.written") }
        : { word: t("hqCards.word.done"), tone: "ok", detail: exitCode("0") };
    case "failed":
      return {
        word: write ? t("hqCards.word.notWritten") : t("hqCards.word.failed"),
        tone: "bad",
        detail: write ? p.reason || t("hqCards.command.nothingWritten") : exitCode(String(p.exit_code ?? "?")),
      };
    case "timed_out":
      return { word: t("hqCards.word.timedOut"), tone: "bad", detail: p.reason || t("hqCards.command.timedOut") };
    case "stopped":
      return { word: t("hqCards.word.stopped"), tone: "warn", detail: p.reason || t("hqCards.command.stopped") };
    case "interrupted":
      return {
        word: write ? t("hqCards.word.mayHaveBeenWritten") : t("hqCards.word.mayHaveRun"),
        tone: "bad",
        detail: p.reason || t("hqCards.command.interrupted", { product }),
      };
    case "stale":
      return {
        word: t("hqCards.word.outOfDate"),
        tone: "warn",
        detail: p.reason || t("hqCards.command.stale"),
      };
    case "dismissed":
      return { word: t("hqCards.word.dismissed"), tone: "neutral", detail: t("hqCards.detail.nothingRan") };
    case "unknown":
      return {
        word: t("hqCards.word.statusUnavailable"),
        tone: "warn",
        detail: t("hqCards.detail.unknown"),
      };
    default:
      return { word: t("hqCards.word.noLongerHere"), tone: "neutral", detail: t("hqCards.detail.noLongerHere") };
  }
}

/** A turn's folded commands: the finished ones behind ONE closed line once there are several, so a
 *  long run never pushes the answer away; what still runs stays under it, with its Stop. */
export function CommandRows({
  cards,
  render,
}: {
  cards: AskCommandCard[];
  render: (p: AskCommandCard) => ReactNode;
}) {
  const t = useT();
  const over = cards.filter(commandOver);
  const running = cards.filter((p) => !commandOver(p));
  const bad = over.filter((p) => ["failed", "timed_out", "interrupted"].includes(p.state)).length;
  return (
    <div className={c.cmdRows}>
      {over.length > 1 ? (
        <details className={c.cmdGroup} data-testid="ask-commands">
          <summary className={c.cmdRow} data-testid="ask-commands-row">
            <ChevronRight size={15} aria-hidden="true" className={c.cmdChev} />
            <span className={c.cmdWhat}>
              {t("hqCards.command.group", { count: over.length, n: String(over.length) })}
            </span>
            {bad > 0 ? (
              <span className={`${c.cmdEnd} ${c.ow_bad}`}>
                {t("hqCards.command.groupBad", { n: String(bad) })}
              </span>
            ) : null}
          </summary>
          <div className={c.cmdGroupList}>{over.map(render)}</div>
        </details>
      ) : (
        over.map(render)
      )}
      {running.map(render)}
    </div>
  );
}

/** HQ's own command or file write (#2404). The command (or the file and the start of its new
 *  text) is shown verbatim, with its folder and timeout; Run and Dismiss carry nothing but the
 *  decision, and the server runs its own stored entry in a contained unit. Once it ran, the exit
 *  code and the output the server kept (stored secrets redacted).
 *
 *  A command that is over, and any command HQ runs itself, is ONE closed row: the command, who ran
 *  it, how it ended. The row opens to the rest. Only what waits for the operator is drawn open; a
 *  running command's Stop and a refused tap's reason stay outside the fold, always in view. */
export function CommandCard({
  p,
  deciding,
  error = null,
  onRun,
  onDismiss,
  onStop,
}: {
  p: AskCommandCard;
  deciding: boolean;
  error?: string | null;
  onRun: () => void;
  onDismiss: () => void;
  onStop: () => void;
}) {
  const t = useT();
  const brand = useBrand();
  const out = isReplaced(p) ? replaced(t) : commandOutcome(p, t, brand.name);
  const edge = out?.tone === "warn" ? c.edgeWarn : out?.tone === "bad" ? c.edgeBad : "";
  const write = p.action === "write";
  const byHq = p.decided_by === "hq";
  const what = write ? t("hqCards.command.writeFile") : t("hqCards.command.command");
  const kicker = byHq
    ? write
      ? t("hqCards.byHq.written")
      : t("hqCards.byHq.ran")
    : p.state === "pending" && p.reason
      ? t("hqCards.kicker.asksFirst")
      : t("hqCards.kicker.proposal");
  const exit =
    !write && typeof p.exit_code === "number" ? t("hqCards.command.exit", { code: String(p.exit_code) }) : null;
  const details = (
    <>
      <dl className={c.kv}>
        {write ? (
          <>
            <dt>{t("hqCards.field.file")}</dt>
            <dd data-testid="ask-command-path">{p.path}</dd>
            <dt>{t("hqCards.command.change")}</dt>
            <dd>
              {p.new ? t("hqCards.command.newFile") : t("hqCards.command.replaces")} ·{" "}
              {t("hqCards.command.lines", { count: p.lines ?? 0, n: String(p.lines ?? 0) })} ·{" "}
              {t("hqCards.command.bytes", { n: String(p.size ?? 0) })}
              {p.workspace ? ` · ${t("hqCards.command.inWorkspace")}` : ""}
            </dd>
          </>
        ) : (
          <>
            <dt>{t("hqCards.field.folder")}</dt>
            <dd data-testid="ask-command-cwd">{p.cwd}</dd>
            <dt>{t("hqCards.command.timeout")}</dt>
            <dd>
              {t("hqCards.command.seconds", { n: String(p.timeout) })}
              {typeof p.ms === "number" ? ` · ${t("hqCards.command.took", { s: (p.ms / 1000).toFixed(1) })}` : ""}
            </dd>
          </>
        )}
      </dl>
      <div className={c.blockLabel}>
        {write ? t("hqCards.command.newTextVerbatim") : t("hqCards.command.commandVerbatim")}
      </div>
      <div className={c.verbatim} data-testid="ask-command-text">
        {write ? p.preview : p.command}
        {write && p.preview_cut ? "\n…" : ""}
      </div>
      {!write && p.output !== undefined && p.output !== "" ? (
        <>
          <div className={c.blockLabel}>
            {p.truncated ? t("hqCards.command.outputTrimmed") : t("hqCards.command.output")}
          </div>
          <pre
            className={c.commandOut}
            tabIndex={0}
            aria-label={t("hqCards.command.outputLabel")}
            data-testid="ask-command-output"
          >
            {p.output}
          </pre>
        </>
      ) : null}
      {byHq ? <ByHqNote testId="ask-command-by-hq" /> : null}
      {p.state === "pending" ? (
        <AsksFirst reason={p.reason} testId="ask-command-asks-first" />
      ) : null}
    </>
  );
  const refusal = error ? (
    <div className={c.note} role="alert" data-testid="ask-command-error">
      <span>{error}</span>
    </div>
  ) : null;
  const outcome = out ? (
    <div className={c.outcome} role="status" data-testid="ask-command-outcome">
      <Led tone={LED[out.tone]} />
      <span className={`${c.ow} ${c[`ow_${out.tone}`]}`}>{out.word}</span>
      <span className={c.od}>{out.detail}</span>
      {p.can_stop ? (
        <button
          type="button"
          className={c.ghost}
          disabled={deciding}
          onClick={onStop}
          data-testid="ask-command-stop"
        >
          <Square size={13} aria-hidden="true" />
          {t("hqCards.command.stop")}
        </button>
      ) : null}
    </div>
  ) : null;
  const over = commandOver(p);
  if (out && commandFolds(p)) {
    return (
      <div className={`${c.card} ${edge}`} data-testid="ask-command" data-state={p.state}>
        <details className={c.cmdFold} data-testid="ask-command-fold">
          <summary className={c.cmdRow} data-testid="ask-command-row">
            <ChevronRight size={15} aria-hidden="true" className={c.cmdChev} />
            <span className={c.cmdWhat}>
              <span className={c.cmdText}>{write ? p.path : p.command}</span>
              <span className={c.cmdBy} data-testid="ask-command-kicker">
                {byHq ? kicker : what}
              </span>
            </span>
            <span className={`${c.cmdEnd} ${c[`ow_${out.tone}`]}`}>{exit ?? out.word}</span>
          </summary>
          <Changed changes={p.changes} replaces={p.replaces} />
          <div className={c.body}>{details}</div>
          {over ? outcome : null}
        </details>
        {refusal ? <div className={c.body}>{refusal}</div> : null}
        {over ? null : outcome}
      </div>
    );
  }
  return (
    <div className={`${c.card} ${edge}`} data-testid="ask-command" data-state={p.state}>
      <div className={c.head}>
        <span className={c.k} data-testid="ask-command-kicker">
          {kicker}
        </span>
        {what}
        <span className={c.st}>{exit ?? (out ? out.word : t("hqCards.state.waiting"))}</span>
      </div>
      <Changed changes={p.changes} replaces={p.replaces} />
      <div className={c.body}>
        {details}
        {refusal}
        {!out ? (
          <div className={c.note}>
            <SquareTerminal size={14} aria-hidden="true" />
            <span>
              {write
                ? t("hqCards.command.writeNote")
                : t("hqCards.command.runNote", { product: brand.name })}
            </span>
          </div>
        ) : null}
      </div>
      {!out ? (
        <div className={c.actions}>
          <button
            type="button"
            className={write && p.workspace ? c.cta : c.ctaDanger}
            disabled={deciding || p.can_run === false}
            onClick={onRun}
            data-testid="ask-command-run"
          >
            <Play size={15} aria-hidden="true" />
            {write ? t("hqCards.command.write") : t("hqCards.command.run")}
          </button>
          <button
            type="button"
            className={c.ghost}
            disabled={deciding || p.can_dismiss === false}
            onClick={onDismiss}
            data-testid="ask-command-dismiss"
          >
            {t("hqCards.action.dismiss")}
          </button>
        </div>
      ) : (
        outcome
      )}
    </div>
  );
}

const TEAM_WORD: Record<AskTeamRow["state"], string> = {
  get assembled() {
    return tr("hqCards.team.picked");
  },
  get kept() {
    return tr("hqCards.team.kept");
  },
  get unassigned() {
    return tr("hqCards.team.unassigned");
  },
};
/** A count's number in bold, as `<0>3</0> picked`. */
const BOLD = [(v: string) => <b>{v}</b>];
/** Past this many rows the list scrolls inside the card, so its actions never move down. */
const TEAM_SCROLL_AT = 8;

/** An `assemble` card's team (#2130): a count line, then one row per eligible step in plan order,
 *  as the card was STAGED — never today's team. The state is a marker plus a word, never colour
 *  alone. Rows are text, not controls; a long list scrolls inside one focusable region that wraps
 *  the list (the list keeps its own semantics). A STALE card says whose rows these are: the team
 *  it would write changed, so nothing ran and these are the staged picks, not today's. */
function TeamRows({
  rows,
  stale,
  revision,
}: {
  rows: AskTeamRow[];
  stale: boolean;
  revision: number | null;
}) {
  const t = useT();
  const count = (s: AskTeamRow["state"]) => rows.filter((r) => r.state === s).length;
  const scroll = rows.length > TEAM_SCROLL_AT;
  const label = stale ? t("hqCards.team.staged") : t("hqCards.team.team");
  const list = (
    <ol className={c.team} data-testid="ask-team-rows">
      {rows.map((r, i) => (
        <li key={r.step} className={c.teamRow} data-testid="ask-team-row" data-state={r.state}>
          <span className={c.teamN}>{String(i + 1).padStart(2, "0")}</span>
          <span className={`${c.teamState} ${c[`teamS_${r.state}`] ?? ""}`}>
            {r.state === "unassigned" ? (
              <Led tone="att" />
            ) : (
              <span className={c.teamMk} aria-hidden="true" />
            )}
            {TEAM_WORD[r.state]}
          </span>
          <span className={c.teamStep}>{r.step}</span>
          <span className={c.teamPick}>
            {r.state === "unassigned" ? (
              <>
                <span className={c.teamNone}>{t("hqCards.team.noSpecialist")}</span>
                <span className={c.teamWhy}>{r.reason}</span>
              </>
            ) : (
              <>
                <span className={c.teamSpec}>
                  {r.specialist}
                  <span className={c.teamVer}>v{r.version}</span>
                </span>
                <span className={c.teamModel}>
                  {r.engine || t("hqCards.team.unknownEngine")} · {r.model}
                </span>
              </>
            )}
          </span>
        </li>
      ))}
    </ol>
  );
  return (
    <div data-testid="ask-team">
      {stale ? (
        <p className={c.staged} data-testid="ask-team-staged">
          <b>
            {revision
              ? t("hqCards.team.stagedAt", { revision: String(revision) })
              : t("hqCards.team.stagedPlain")}
          </b>
          {t("hqCards.team.stagedBody")}
        </p>
      ) : null}
      <div className={c.teamHead} data-testid="ask-team-counts">
        <span className={c.teamLbl}>{label}</span>
        <span className={c.teamCnt}>
          {rich(t("hqCards.team.steps", protect({ count: rows.length, n: String(rows.length) })), BOLD)}
        </span>
        <span className={c.teamCnt}>
          {rich(t("hqCards.team.pickedCount", protect({ n: String(count("assembled")) })), BOLD)}
        </span>
        <span className={c.teamCnt}>
          {rich(t("hqCards.team.keptCount", protect({ n: String(count("kept")) })), BOLD)}
        </span>
        <span className={c.teamCnt}>
          {rich(t("hqCards.team.unassignedCount", protect({ n: String(count("unassigned")) })), BOLD)}
        </span>
      </div>
      {scroll ? (
        <div
          className={c.teamScroll}
          tabIndex={0}
          role="region"
          aria-label={
            stale
              ? t("hqCards.team.scrollStaged", { n: String(rows.length) })
              : t("hqCards.team.scroll", { n: String(rows.length) })
          }
          data-testid="ask-team-scroll"
        >
          {list}
        </div>
      ) : (
        list
      )}
    </div>
  );
}

/** The way into the mission a card names (#1950): a team card's mission, or the draft a mission
 *  card created. Built from the SERVER's id (`card.mission`), shape-checked as the console's deep
 *  link is — never from the card's text. Nothing to open (no id yet, or a malformed one): nothing. */
function OpenMission({ card }: { card: AskOperationCard }) {
  const t = useT();
  const id = card.mission?.id;
  if (!id || !MISSION_ID_RE.test(id)) return null;
  return (
    <Link
      className={`${c.libraryLink} ${c.missionLink}`}
      to={missionLink(id)}
      aria-label={t("hqCards.mission.openLabel", { title: card.title })}
      data-testid="ask-operation-mission"
    >
      {t("hqCards.mission.open")}
    </Link>
  );
}
