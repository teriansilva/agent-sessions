/** THE RUNNING BOARD (#1581 S4a; mockups `docs/mockups/mission-steps-1581/`).
 *
 * Each agent step of the plan runs in its own API session. The board lists every step with its
 * derived state and its runs, and offers the operator's own taps: **Start step** (the revision and
 * the folder the board showed are what is sent; the server re-checks both), **Stop step** (a
 * requested stop: the step is `stopped` only when the server proved its session gone), and
 * **Redirect** (one message into a running step's session, through the session's own route). The
 * budget meter shows turns and time; a `paused: budget` hold offers to raise the cap.
 *
 * **Under a plan approval** (#1951 slice B; mockups `docs/mockups/plan-approval-1951-b/`): HQ's
 * runner starts the ready steps (the head says so, each run says who started it), a launch the
 * approval refused shows as **refused** with old → new, and **Ask me before this step starts**
 * holds one step for the operator's own Start.
 *
 * **The client decides nothing.** Every state, reason and number is server text from
 * `GET …/steps`. Nothing here starts anything on its own: HQ never sees a Start.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router-dom";

import { useBrand } from "../../app/brand";
import { ApiError, api } from "../../lib/api";
import { sessionPathFromKey } from "../../lib/format";
import { rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type {
  MissionBudget,
  MissionStep,
  MissionSteps,
  StepRefusal,
  StepRun,
} from "../../types/missionSteps";
import action from "../ui/actionButton.module.css";
import { MissionFlow } from "./MissionFlow";
import { OPEN, shortKey, stateOf, whyText } from "./missionStepState";
import styles from "./missionSteps.module.css";

/** How often the board re-reads while a step runs (the supervisor settles done steps). */
const POLL_MS = 5000;
/** How often an idle board re-reads: a plan or a team written elsewhere (HQ, another tab) shows up,
 *  and a first read that failed is retried (Hermes on #2007). */
const IDLE_POLL_MS = 15000;

/** A refusal the board words itself (a step that did not start, with no reason given). */
class Refused extends Error {
  readonly said: Said;
  constructor(said: Said) {
    super(typeof said === "string" ? said : said.id);
    this.said = said;
  }
}

function errorText(e: unknown): Said {
  if (e instanceof Refused) return e.said;
  if (e instanceof ApiError) {
    const body = (e.record ?? {}) as { detail?: string };
    return body.detail || e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

function hours(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h ? `${h} h ${m} m` : `${m} m`;
}

function RunLine({ run }: { run: StepRun }) {
  const t = useT();
  const path = run.session_key ? sessionPathFromKey(run.session_key) : null;
  return (
    <p className={styles.why} data-testid="step-run">
      <b>
        {run.specialist.id} v{run.specialist.version}
      </b>
      {run.model ? ` · ${run.model}` : ""} · {t("missionPlan.steps.episode", { episode: run.episode })}
      {run.session_key ? " · " : ""}
      {run.session_key && path ? (
        <Link className={styles.sess} to={path}>
          {shortKey(run.session_key)}
        </Link>
      ) : run.session_key ? (
        <span className={styles.sess}>{shortKey(run.session_key)}</span>
      ) : null}
      {run.use_kind === "alternate" && run.use_reason
        ? ` · ${t("missionPlan.steps.alternate", { reason: run.use_reason })}`
        : ""}
      {run.started_by ? ` · ${run.started_by}` : ""}
      {run.detail ? ` · ${run.detail}` : ""}
    </p>
  );
}

function shown(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (Array.isArray(v)) return v.map(shown).join(", ");
  if (typeof v === "object") {
    const o = v as { model?: unknown };
    return o.model ? String(o.model) : JSON.stringify(v);
  }
  return String(v);
}

function clock(at: number): string {
  return new Date(at * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** A refused launch's one decision on its step (frame 7): what changed, old → new, its code. */
function RefusalLine({ refusal }: { refusal: StepRefusal }) {
  const t = useT();
  return (
    <div className={styles.why} data-testid="step-refusal">
      <p className={styles.rtext}>
        {t("missionPlan.steps.checkedAt", {
          boundary: refusal.boundary,
          time: clock(refusal.at),
          text: refusal.text,
        })}
      </p>
      <ul className={styles.changes}>
        {refusal.reasons.map((r, i) => (
          <li key={`${r.code}-${i}`}>
            {r.old !== undefined || r.new !== undefined ? (
              <>
                <span className={styles.sr}>{t("missionPlan.steps.changedFrom")} </span>
                <s>{shown(r.old)}</s>
                <span className={styles.arrow} aria-hidden="true">
                  {" → "}
                </span>
                <span className={styles.sr}>{t("missionPlan.steps.changedTo")} </span>
                {shown(r.new)}
                {": "}
              </>
            ) : null}
            {r.text} <span className={styles.code}>{r.code}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function BudgetMeter({
  budget,
  busy,
  onRaise,
}: {
  budget: MissionBudget;
  busy: boolean;
  onRaise: () => void;
}) {
  const t = useT();
  const turns = budget.turns;
  const pct = Math.min(100, Math.round((turns.used / Math.max(1, turns.cap)) * 100));
  const timePct = Math.min(
    100,
    Math.round((budget.seconds.used / Math.max(1, budget.seconds.cap)) * 100),
  );
  const shown = Math.max(pct, timePct);
  return (
    <>
      {budget.hold === "budget" ? (
        <p className={styles.alert} role="status" data-testid="budget-hold">
          <b>{t("missionPlan.steps.pausedBudget")}</b>
          {budget.hold_detail
            ? t("missionPlan.steps.budgetHoldDetail", { detail: budget.hold_detail })
            : t("missionPlan.steps.budgetHold")}
        </p>
      ) : null}
      <div className={styles.meter} data-testid="budget-meter">
        <span className={styles.mk}>{t("missionPlan.steps.budget")}</span>
        <span className={styles.bar} aria-hidden="true">
          <span
            className={`${styles.fill} ${shown >= 100 ? styles.hot : ""}`}
            style={{ width: `${shown}%` }}
          />
        </span>
        <span className={styles.mn}>
          {t("missionPlan.steps.budgetUsed", {
            used: turns.used,
            cap: turns.cap,
            timeUsed: hours(budget.seconds.used),
            timeCap: hours(budget.seconds.cap),
          })}
        </span>
        <p className={styles.est}>
          {budget.estimated
            ? t("missionPlan.steps.estimated", { units: budget.units })
            : budget.units}
        </p>
      </div>
      {budget.hold === "budget" ? (
        <div className={styles.side}>
          <button
            type="button"
            className={`${action.primary} ${styles.btn}`}
            disabled={busy}
            onClick={onRaise}
          >
            {budget.seconds.used >= budget.seconds.cap
              ? t("missionPlan.steps.raiseWithTime", {
                  turns: budget.offer.turns_cap,
                  time: hours(budget.offer.seconds_cap),
                })
              : t("missionPlan.steps.raise", { turns: budget.offer.turns_cap })}
          </button>
        </div>
      ) : null}
    </>
  );
}

type Pending =
  | { kind: "stop"; step: MissionStep; run: StepRun }
  | {
      kind: "redirect";
      step: MissionStep;
      run: StepRun;
      op: string;
      /** The text the op id was last tried with: an edited message is a new message. */
      tried?: string;
    }
  | { kind: "pause" }
  | { kind: "stopall" };

export function MissionStepsCard({
  missionId,
  refresh = 0,
}: {
  missionId: string;
  /** Bumped by the parent after a plan or team write: the board re-reads at once. */
  refresh?: number;
}) {
  const t = useT();
  const brand = useBrand();
  const [data, setData] = useState<MissionSteps | null>(null);
  const [loadError, setLoadError] = useState<Said>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const [note, setNote] = useState<Said>("");
  const [reads, setReads] = useState(0);
  const [pending, setPending] = useState<Pending | null>(null);
  const [text, setText] = useState("");
  const [interrupt, setInterrupt] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  // Show flow / Hide flow lives with this card: shown again on every visit and for every
  // mission (the console keys the card by mission). Never stored.
  const [flow, setFlow] = useState(true);
  // A node's tap: the step's row, scrolled into view and focused. Nothing else.
  const toRow = useCallback(
    (stepId: string) => {
      const row = document.getElementById(`${label}-row-${stepId}`);
      if (!row) return;
      row.scrollIntoView?.({ block: "nearest" });
      row.focus({ preventScroll: true });
    },
    [label],
  );

  useEffect(() => {
    let alive = true;
    api
      .missionSteps(missionId)
      .then((r) => {
        if (!alive) return;
        setData(r);
        setLoadError("");
      })
      // A failed POLL keeps the last board (and any open confirmation): only a first read that
      // fails leaves the card empty.
      .catch((e: unknown) => alive && setLoadError(errorText(e)));
    return () => {
      alive = false;
    };
  }, [missionId, reads, refresh]);

  const anyOpen = !!data?.steps?.some((s) =>
    s.runs.some((r) => OPEN.has(r.state)),
  );
  useEffect(() => {
    const timer = window.setInterval(
      () => setReads((n) => n + 1),
      anyOpen ? POLL_MS : IDLE_POLL_MS,
    );
    return () => window.clearInterval(timer);
  }, [anyOpen]);

  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (pending && !d.open) {
      setError(""); // a board error from before is not this dialog's
      d.showModal();
    }
    if (!pending && d.open) d.close();
  }, [pending]);

  const act = useCallback(async (fn: () => Promise<Said | void>) => {
    setBusy(true);
    setError("");
    setNote("");
    try {
      const out = await fn();
      if (out) setNote(out);
      setPending(null);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
      setReads((n) => n + 1);
    }
  }, []);

  // An unreadable board shows nothing rather than a second error beside the plan's own cards: it
  // offers no action then, and every action re-reads the server's answer anyway.
  if (loadError && !data) return null;
  // A shape that is not a board (an older server, a mocked catch-all) renders nothing.
  if (!data || typeof data.revision !== "number" || !Array.isArray(data.steps))
    return null;
  const agent = data.steps.filter((s) => s.actor === "agent");
  if (!agent.length) return null;
  const assigned = agent.filter((s) => s.assignment !== null).length;
  const conc = data.concurrency;
  // THE FLOW (#2795): a picture of two or more steps. One step is its own row and nothing more.
  const drawn = data.steps.length >= 2;

  return (
    <section
      className={styles.board}
      aria-label={t("missionPlan.steps.aria")}
      data-testid="mission-steps"
    >
      <div className={styles.thead}>
        <span className={styles.ttl}>{t("missionPlan.steps.title")}</span>
        <span className={styles.rev}>
          {conc
            ? t("missionPlan.steps.revisionRunning", {
                revision: data.revision,
                open: conc.open,
                cap: conc.cap,
              })
            : t("missionPlan.steps.revision", { revision: data.revision })}
        </span>
        {data.approval && data.runner ? (
          <span className={styles.auth} data-testid="steps-under-approval">
            {t("missionPlan.steps.underApproval")}
          </span>
        ) : null}
        {drawn ? (
          <button
            type="button"
            className={`${action.ghost} ${styles.btn} ${styles.flowToggle}`}
            aria-expanded={flow}
            data-testid="flow-toggle"
            onClick={() => setFlow(!flow)}
          >
            {flow ? t("missionPlan.steps.hideFlow") : t("missionPlan.steps.showFlow")}
          </button>
        ) : null}
      </div>
      {drawn && flow ? (
        <MissionFlow
          steps={data.steps}
          objectives={data.objectives}
          onPick={toRow}
        />
      ) : null}
      {data.runner ? (
        <p className={styles.tsum} data-testid="steps-runner">
          {t("missionPlan.steps.runnerLead", { runner: data.runner })}
        </p>
      ) : (
        <p className={styles.tsum}>
          {t("missionPlan.steps.lead", { cap: conc?.cap ?? 2 })}
        </p>
      )}
      {data.budget ? (
        <div className={styles.side} data-testid="steps-controls">
          {data.budget.hold === "operator" || data.budget.stopping ? (
            <p
              className={styles.alert}
              role="status"
              data-testid="steps-paused"
            >
              <b>{data.budget.stopping ? t("missionPlan.steps.stopping") : t("missionPlan.steps.paused")}</b>
              {data.budget.stopping
                ? t("missionPlan.steps.stoppingText")
                : data.runner
                  ? t("missionPlan.steps.pausedRunnerText")
                  : t("missionPlan.steps.pausedText")}
            </p>
          ) : null}
          {data.budget.hold === "operator" || data.budget.stopping ? (
            <button
              type="button"
              className={`${action.primary} ${styles.btn}`}
              disabled={busy}
              onClick={() =>
                void act(async () => {
                  await api.continueSteps(missionId);
                })
              }
            >
              {t("missionPlan.steps.continue")}
            </button>
          ) : data.budget.hold === null ? (
            <button
              type="button"
              className={`${action.ghost} ${styles.btn}`}
              disabled={busy}
              onClick={() => {
                setInterrupt(false);
                setPending({ kind: "pause" });
              }}
            >
              {t("missionPlan.steps.pauseNew")}
            </button>
          ) : null}
          <button
            type="button"
            className={`${action.ghost} ${styles.btn}`}
            disabled={busy}
            onClick={() => setPending({ kind: "stopall" })}
          >
            {t("missionPlan.steps.stopMission")}
          </button>
        </div>
      ) : null}
      {data.budget ? (
        <BudgetMeter
          budget={data.budget}
          busy={busy}
          onRaise={() => {
            const b = data.budget as MissionBudget;
            void act(async () => {
              await api.setMissionBudget(missionId, {
                turns_cap: b.offer.turns_cap,
                seconds_cap: b.offer.seconds_cap,
                expect_revision: b.revision,
              });
            });
          }}
        />
      ) : null}
      {error && !pending ? (
        <p className={styles.alert} role="alert" data-testid="steps-error">
          <b>{t("missionPlan.steps.refused")}</b>
          {said(t, error)}
        </p>
      ) : null}
      {note ? (
        <p className={styles.tsum} role="status" data-testid="steps-note">
          {said(t, note)}
        </p>
      ) : null}
      {data.steps
        .filter((s) => s.refusal && s.derived !== "done")
        .map((s) => (
          <p
            key={`refused-${s.id}`}
            className={styles.alert}
            role="status"
            data-testid="steps-refused"
          >
            <b>{t("missionPlan.steps.refused")}</b>
            {s.id}: {(s.refusal as StepRefusal).text}{" "}
            {(s.refusal as StepRefusal).remedy ?? ""}
          </p>
        ))}
      {assigned === 0 ? (
        <p className={styles.tsum} data-testid="steps-empty">
          {rich(t("missionPlan.steps.empty", { count: agent.length, n: String(agent.length) }), [
            (x) => <b>{x}</b>,
          ])}
        </p>
      ) : null}
      <ul className={styles.steps}>
        {data.steps.map((s) => {
          const st = stateOf(s);
          const last = s.runs[s.runs.length - 1];
          const lastOpen = last && OPEN.has(last.state);
          const why = whyText(s);
          const rowTone =
            st.tone === "live" && lastOpen
              ? styles.live
              : st.tone === "warn"
                ? styles.bad
                : "";
          return (
            <li
              key={s.id}
              className={`${styles.step} ${rowTone} ${s.actor !== "agent" ? styles.quiet : ""}`}
              data-testid={`step-${s.id}`}
              id={`${label}-row-${s.id}`}
              tabIndex={-1}
            >
              <div className={styles.sline}>
                <span className={styles.stitle}>{s.title}</span>
                <span className={styles.sid}>{s.id}</span>
                {s.actor !== "agent" ? (
                  <span className={styles.sid}>{s.actor}</span>
                ) : null}
                <span
                  className={`${styles.st} ${st.tone === "live" ? styles.stLive : st.tone === "warn" ? styles.stWarn : ""}`}
                  data-testid="step-state"
                >
                  {st.word}
                </span>
                {s.rework ? (
                  <span
                    className={`${styles.round} ${s.rework.exhausted ? styles.roundOut : ""}`}
                    data-testid="step-rework"
                  >
                    {s.rework.text}
                  </span>
                ) : null}
              </div>
              {s.actor === "agent" ? (
                <div className={styles.side}>
                  {last && last.state === "running" && last.session_key ? (
                    <button
                      type="button"
                      className={`${action.ghost} ${styles.btn}`}
                      disabled={busy}
                      onClick={() => {
                        setText("");
                        setPending({
                          kind: "redirect",
                          step: s,
                          run: last,
                          // One id per message: a retry after an unclear failure observes the
                          // first send instead of sending twice.
                          op: crypto.randomUUID(),
                        });
                      }}
                    >
                      {t("missionPlan.steps.redirect")}
                    </button>
                  ) : null}
                  {last &&
                  (last.state === "running" || last.state === "unknown") ? (
                    <button
                      type="button"
                      className={`${action.ghost} ${styles.btn}`}
                      disabled={busy}
                      onClick={() =>
                        setPending({ kind: "stop", step: s, run: last })
                      }
                    >
                      {t("missionPlan.steps.stopStepMenu")}
                    </button>
                  ) : null}
                  {s.derived === "ready" && !lastOpen ? (
                    <button
                      type="button"
                      className={`${action.primary} ${styles.btn}`}
                      disabled={busy || !s.can_start || !s.cwd}
                      onClick={() =>
                        void act(async () => {
                          const out = await api.startStep(missionId, s.id, {
                            revision: data.revision as number,
                            expect_cwd: s.cwd as string,
                          });
                          if (out.outcome !== "started") {
                            throw new Refused(
                              out.reason ||
                                keep("missionPlan.steps.notStarted", { outcome: out.outcome }),
                            );
                          }
                        })
                      }
                    >
                      {t("missionPlan.steps.start")}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {last ? <RunLine run={last} /> : null}
              {s.refusal && s.derived !== "done" ? (
                <RefusalLine refusal={s.refusal} />
              ) : null}
              {s.runner_text ? (
                <p className={styles.why} data-testid="step-runner-done">
                  {s.runner_text}
                </p>
              ) : null}
              {s.hold_text ? (
                <p className={styles.why} data-testid="step-held">
                  {s.hold_text}
                </p>
              ) : null}
              {why ? (
                <p className={styles.why} data-testid="step-why">
                  {why}
                </p>
              ) : null}
              {s.actor === "agent" &&
              s.cwd &&
              s.derived === "ready" &&
              !lastOpen ? (
                <p className={styles.why}>{t("missionPlan.steps.inFolder", { cwd: s.cwd })}</p>
              ) : null}
              {s.actor === "agent" &&
              data.approval &&
              s.derived !== "done" &&
              !lastOpen ? (
                <label className={styles.hold}>
                  <input
                    type="checkbox"
                    checked={!!s.held}
                    disabled={busy}
                    data-testid="step-hold"
                    onChange={(e) => {
                      const hold = e.currentTarget.checked;
                      void act(async () => {
                        await api.holdStep(missionId, s.id, hold);
                      });
                    }}
                  />
                  {t("missionPlan.steps.askBefore")}
                </label>
              ) : null}
            </li>
          );
        })}
      </ul>
      <dialog
        ref={dialog}
        className={styles.dialog}
        aria-labelledby={label}
        onClose={() => {
          setPending(null);
          setError("");
        }}
      >
        {error && pending ? (
          <p
            className={styles.alert}
            role="alert"
            data-testid="steps-dialog-error"
          >
            <b>{t("missionPlan.steps.refused")}</b>
            {said(t, error)}
          </p>
        ) : null}
        {pending?.kind === "stop" ? (
          <>
            <div className={styles.dhead}>
              <h2 id={label} className={styles.dtag}>
                {t("missionPlan.steps.stopTitle", { step: pending.step.id })}
              </h2>
            </div>
            <p className={styles.dbody}>
              {pending.run.session_key
                ? t("missionPlan.steps.stopBodySession", {
                    product: brand.name,
                    session: shortKey(pending.run.session_key),
                  })
                : t("missionPlan.steps.stopBody", { product: brand.name })}
            </p>
            <ul className={styles.dlist}>
              <li>
                {rich(t("missionPlan.steps.stopProved"), [(x) => <b>{x}</b>, (x) => <b>{x}</b>])}
              </li>
              <li>{t("missionPlan.steps.stopJudge")}</li>
              <li>
                {t("missionPlan.steps.stopAgain")}
              </li>
            </ul>
            <div className={styles.dactions}>
              <button
                type="button"
                className={`${action.ghost} ${styles.btn}`}
                onClick={() => setPending(null)}
              >
                {t("missionPlan.steps.keepRunning")}
              </button>
              <button
                type="button"
                className={`${action.dangerFilled} ${styles.btn}`}
                disabled={busy}
                onClick={() => {
                  const p = pending;
                  void act(async () => {
                    const out = await api.stopStep(
                      missionId,
                      p.step.id,
                      p.run.episode,
                    );
                    return out.run.state === "stopped"
                      ? keep("missionPlan.steps.noteStopped", { step: p.step.id })
                      : `${p.step.id}: ${out.run.detail ?? out.run.state}`;
                  });
                }}
              >
                {t("missionPlan.steps.stopStep")}
              </button>
            </div>
          </>
        ) : null}
        {pending?.kind === "redirect" ? (
          <>
            <div className={styles.dhead}>
              <h2 id={label} className={styles.dtag}>
                {t("missionPlan.steps.redirectTitle", { step: pending.step.id })}
              </h2>
            </div>
            <p className={styles.dbody}>
              {t("missionPlan.steps.redirectBody")}
            </p>
            <label className={styles.sid} htmlFor={`${label}-text`}>
              {t("missionPlan.steps.message")}
            </label>
            <textarea
              id={`${label}-text`}
              className={styles.text}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
            <div className={styles.dactions}>
              <button
                type="button"
                className={`${action.ghost} ${styles.btn}`}
                onClick={() => setPending(null)}
              >
                {t("missionPlan.steps.cancel")}
              </button>
              <button
                type="button"
                className={`${action.primary} ${styles.btn}`}
                disabled={busy || !text.trim() || !pending.run.session_key}
                onClick={() => {
                  const body = text.trim();
                  // The same text retries under the same id (it observes a send that may have
                  // landed); an edited text is a new message with a new id.
                  const p =
                    pending.tried !== undefined && pending.tried !== body
                      ? { ...pending, op: crypto.randomUUID(), tried: body }
                      : { ...pending, tried: body };
                  setPending(p);
                  void act(async () => {
                    await api.structuredSubmit(
                      p.run.session_key as string,
                      p.op,
                      body,
                      undefined,
                    );
                    return keep("missionPlan.steps.noteSent", { step: p.step.id });
                  });
                }}
              >
                {t("missionPlan.steps.sendTo", { step: pending.step.id })}
              </button>
            </div>
          </>
        ) : null}
        {pending?.kind === "pause" ? (
          <>
            <div className={styles.dhead}>
              <h2 id={label} className={styles.dtag}>
                {t("missionPlan.steps.pauseTitle")}
              </h2>
            </div>
            <p className={styles.dbody}>
              {t("missionPlan.steps.pauseBody")}
            </p>
            <fieldset className={styles.choices}>
              <legend className={styles.sid}>{t("missionPlan.steps.pauseRunning")}</legend>
              <label className={styles.choice}>
                <input
                  type="radio"
                  name={`${label}-pause`}
                  checked={!interrupt}
                  onChange={() => setInterrupt(false)}
                />
                <span>{t("missionPlan.steps.pauseFinish")}</span>
              </label>
              <label className={styles.choice}>
                <input
                  type="radio"
                  name={`${label}-pause`}
                  checked={interrupt}
                  onChange={() => setInterrupt(true)}
                />
                <span>{t("missionPlan.steps.pauseInterrupt")}</span>
              </label>
            </fieldset>
            <div className={styles.dactions}>
              <button
                type="button"
                className={`${action.ghost} ${styles.btn}`}
                onClick={() => setPending(null)}
              >
                {t("missionPlan.steps.cancel")}
              </button>
              <button
                type="button"
                className={`${action.primary} ${styles.btn}`}
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    const out = await api.pauseSteps(missionId, interrupt);
                    const done = out.interrupted.join(", ");
                    const notDone = out.not_interrupted.join(", ");
                    if (out.interrupted.length && out.not_interrupted.length)
                      return keep("missionPlan.steps.notePausedBoth", { done, notDone });
                    if (out.interrupted.length)
                      return keep("missionPlan.steps.notePausedInterrupted", { done });
                    if (out.not_interrupted.length)
                      return keep("missionPlan.steps.notePausedNotInterrupted", { notDone });
                    return keep("missionPlan.steps.notePaused");
                  })
                }
              >
                {t("missionPlan.steps.pause")}
              </button>
            </div>
          </>
        ) : null}
        {pending?.kind === "stopall" ? (
          <>
            <div className={styles.dhead}>
              <h2 id={label} className={styles.dtag}>
                {t("missionPlan.steps.stopAllTitle")}
              </h2>
            </div>
            <ul className={styles.dlist}>
              <li>
                {t("missionPlan.steps.stopAllPaused")}
              </li>
              <li>
                {rich(t("missionPlan.steps.stopAllProved"), [(x) => <b>{x}</b>, (x) => <b>{x}</b>])}
              </li>
              <li>
                {t("missionPlan.steps.stopAllOpen")}
              </li>
            </ul>
            <div className={styles.dactions}>
              <button
                type="button"
                className={`${action.ghost} ${styles.btn}`}
                onClick={() => setPending(null)}
              >
                {t("missionPlan.steps.cancel")}
              </button>
              <button
                type="button"
                className={`${action.dangerFilled} ${styles.btn}`}
                disabled={busy}
                onClick={() =>
                  void act(async () => {
                    const out = await api.stopAllSteps(missionId);
                    const stopped = out.stopped.filter(
                      (r) => r.state === "stopped",
                    ).length;
                    // Only `unknown` is an unproved stop; a step that finished on its own
                    // meanwhile is not.
                    const left = out.stopped.filter(
                      (r) => r.state === "unknown",
                    ).length;
                    const waiting = out.pending.length;
                    // Anything unproved or still settling is an UNFINISHED stop, said so; the
                    // recorded stop finishes it on the server (Hermes on #2007).
                    if (!left && !waiting)
                      return keep("missionPlan.steps.noteStoppedAll", { stopped });
                    const starting = out.pending.map((r) => r.step_id).join(", ");
                    if (left && waiting)
                      return keep("missionPlan.steps.noteUnfinishedBoth", { stopped, left, waiting, starting });
                    if (left) return keep("missionPlan.steps.noteUnfinishedLeft", { stopped, left });
                    return keep("missionPlan.steps.noteUnfinishedWaiting", { stopped, waiting, starting });
                  })
                }
              >
                {t("missionPlan.steps.stopSteps")}
              </button>
            </div>
          </>
        ) : null}
      </dialog>
    </section>
  );
}
