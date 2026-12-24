import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api } from "../../lib/api";
import { sessionPathFromKey } from "../../lib/format";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { AskSubagent } from "../../types/api";
import s from "./SubagentGroup.module.css";

/** Each state's words, as catalog ids. */
const STATE_WORDS: Record<string, string> = {
  working: "hqSteps.subagents.state.working",
  waiting: "hqSteps.subagents.state.waiting",
  done: "hqSteps.subagents.state.done",
  taken_over: "hqSteps.subagents.state.takenOver",
  mission: "hqSteps.subagents.state.mission",
  gone: "hqSteps.subagents.state.gone",
  starting: "hqSteps.subagents.state.starting",
  unreadable: "hqSteps.subagents.state.unreadable",
  queued: "hqSteps.subagents.state.queued",
  not_started: "hqSteps.subagents.state.notStarted",
  cancelled: "hqSteps.subagents.state.cancelled",
  asks: "hqSteps.subagents.state.asks",
  started: "hqSteps.subagents.state.started",
};

function stateOf(r: AskSubagent): string {
  return r.state ?? r.outcome;
}

function live(r: AskSubagent): boolean {
  const st = stateOf(r);
  return (
    st === "working" ||
    st === "queued" ||
    st === "started" ||
    st === "asks" ||
    st === "starting" ||
    st === "unreadable"
  );
}

/** A task's subagents as ONE group under its turn (#2398): each with its specialist version and
 *  agent, its state, how often HQ steered it, and the Commander's own controls — Open, Take
 *  over (opens the session: typing there takes it over), Hand back (A7's route), Stop (the
 *  session's own interrupt route, as the operator), and Cancel on a queued spawn. Every control
 *  is the Commander's tap through their signed-in routes, never an HQ act. */
export function SubagentGroup({
  cid,
  turnId,
  rows,
  taskN,
  onChanged,
}: {
  cid: string;
  turnId: string;
  /** The conversation's subagents with their live states (`useLiveSubagents`, one poller for
   *  every group in the conversation). */
  rows: AskSubagent[];
  taskN?: number;
  /** One of the Commander's taps settled: read the live states again now. */
  onChanged: () => void;
}) {
  const t = useT();
  const navigate = useNavigate();
  const [error, setError] = useState<Said | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const shown = rows.filter((r) => r.turn_id === turnId);
  const anyLive = shown.some(live);

  if (shown.length === 0) return null;

  /** `failed`: the catalog id of what did not happen. */
  const act = async (id: string, fn: () => Promise<unknown>, failed: string) => {
    setBusy(id);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(
        keep("hqSteps.subagents.failed", {
          failed: keep(failed),
          reason: e instanceof Error ? e.message : keep("hqSteps.subagents.noAnswer"),
        }),
      );
    } finally {
      if (alive.current) setBusy(null);
      onChanged();
    }
  };

  const running = shown.filter((r) => stateOf(r) === "working").length;
  return (
    <section
      className={s.group}
      data-testid="ask-subagents"
      aria-label={
        taskN === undefined
          ? t("hqSteps.subagents.labelNoTask")
          : t("hqSteps.subagents.label", { task: String(taskN) })
      }
    >
      <div className={s.head}>
        <span className={s.k}>
          {taskN
            ? t("hqSteps.subagents.headTask", { task: String(taskN), n: String(shown.length) })
            : t("hqSteps.subagents.head", { n: String(shown.length) })}
        </span>
        <span className={s.st} data-testid="ask-subagents-state">
          {running
            ? t("hqSteps.subagents.running")
            : anyLive
              ? t("hqSteps.subagents.waiting")
              : t("hqSteps.subagents.settled")}
        </span>
      </div>
      <ul className={s.list}>
        {shown.map((r) => {
          const st = stateOf(r);
          const path = r.key ? sessionPathFromKey(r.key) : null;
          const takenOver = st === "taken_over";
          const canHandBack =
            takenOver &&
            r.key &&
            r.driver?.here &&
            typeof r.driver.generation === "number";
          const id = `${r.turn_id}:${r.handle}`;
          return (
            <li
              key={id}
              className={s.row}
              data-testid="ask-subagent"
              data-handle={r.handle}
              data-state={st}
            >
              <div className={s.text}>
                <div className={s.name}>
                  {r.agent || t("hqSteps.subagents.fallbackName")}
                  {r.title ? <span className={s.where}> · {r.title}</span> : null}
                </div>
                <div className={s.meta} data-testid="ask-subagent-meta">
                  <span>{r.handle}</span>
                  <span> · {STATE_WORDS[st] ? t(STATE_WORDS[st]) : st}</span>
                  {r.steered ? (
                    <span> · {t("hqSteps.subagents.steered", { n: String(r.steered) })}</span>
                  ) : null}
                  {r.reason && (st === "queued" || st === "not_started" || st === "asks") ? (
                    <span> · {r.reason}</span>
                  ) : null}
                </div>
              </div>
              <div className={s.actions}>
                {path ? (
                  <button
                    type="button"
                    className={s.ghost}
                    onClick={() => navigate(path)}
                    data-testid="ask-subagent-open"
                  >
                    {takenOver || st === "done" || st === "gone"
                      ? t("hqSteps.subagents.open")
                      : t("hqSteps.subagents.takeOver")}
                  </button>
                ) : null}
                {canHandBack ? (
                  <button
                    type="button"
                    className={s.ghost}
                    disabled={busy === id}
                    onClick={() =>
                      void act(
                        id,
                        () => api.handBackDriver(r.key!, r.driver!.generation as number),
                        "hqSteps.subagents.notHandedBack",
                      )
                    }
                    data-testid="ask-subagent-hand-back"
                  >
                    {t("hqSteps.subagents.handBack")}
                  </button>
                ) : null}
                {st === "working" && r.key && r.active_turn ? (
                  <button
                    type="button"
                    className={s.stop}
                    disabled={busy === id}
                    onClick={() =>
                      void act(
                        id,
                        () =>
                          api.structuredInterrupt(r.key!, crypto.randomUUID(), r.active_turn!),
                        "hqSteps.subagents.notStopped",
                      )
                    }
                    data-testid="ask-subagent-stop"
                  >
                    {t("hqSteps.subagents.stop")}
                  </button>
                ) : null}
                {st === "queued" ? (
                  <button
                    type="button"
                    className={s.ghost}
                    disabled={busy === id}
                    onClick={() =>
                      void act(
                        id,
                        () => api.askCancelSubagent(cid, r.turn_id, r.handle),
                        "hqSteps.subagents.notCancelled",
                      )
                    }
                    data-testid="ask-subagent-cancel"
                  >
                    {t("hqSteps.subagents.cancel")}
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {error ? (
        <div className={s.error} role="alert" data-testid="ask-subagents-error">
          {said(t, error)}
        </div>
      ) : null}
    </section>
  );
}
