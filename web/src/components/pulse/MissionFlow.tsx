/** THE FLOW (#2795; mockups `docs/mockups/mission-flow-2795/`): a mission's procedure as a
 *  read-only picture above the running board's rows.
 *
 *  One flow per objective, in the objectives' order. Steps sit in columns by their level (rows on
 *  a phone), each node with its title, id and state; a rework rule is a dashed line with its text.
 *
 *  **It is derived from the steps read and decides nothing.** Every state word and reason is the
 *  one the row shows (`missionStepState`); the client derives positions only, from ids and
 *  `after`, so a poll that changes states repaints a node in place. Tapping a node goes to its
 *  row: starting, holding and stopping stay there.
 */
import { useMemo, type CSSProperties } from "react";
import { Link } from "react-router-dom";

import { sessionPathFromKey } from "../../lib/format";
import { useT } from "../../lib/i18n/useT";
import type { MissionStep, MissionSteps } from "../../types/missionSteps";
import { Led, type LedTone } from "../hud/Meters";
import styles from "./missionFlow.module.css";
import { flowKey, flowLayout } from "./missionFlowLayout";
import { OPEN, stateOf, whyText } from "./missionStepState";

type State = ReturnType<typeof stateOf>;

function ledTone(step: MissionStep, st: State): LedTone {
  if (st.tone === "warn") return st.word === "failed" ? "down" : "att";
  if (st.word === "done") return "up";
  if (st.tone === "live") return "draft";
  return step.hold_text ? "att" : "idle";
}

/** Why a step stands where it does, in the server's words (the row's own lines). */
function reasonOf(step: MissionStep, st: State): string | null {
  if (step.refusal && step.derived !== "done") return step.refusal.text;
  if (step.hold_text) return step.hold_text;
  const last = step.runs[step.runs.length - 1];
  if (st.tone === "warn" && last?.detail) return last.detail;
  return whyText(step);
}

function Node({
  step,
  onPick,
}: {
  step: MissionStep;
  onPick: (stepId: string) => void;
}) {
  const t = useT();
  const st = stateOf(step);
  const last = step.runs[step.runs.length - 1];
  const open = !!last && OPEN.has(last.state);
  const warn = st.tone === "warn" || !!step.hold_text || !!step.rework?.exhausted;
  const edge = warn ? styles.bad : st.tone === "live" && open ? styles.live : "";
  const path = last?.session_key ? sessionPathFromKey(last.session_key) : null;
  const reason = reasonOf(step, st);
  return (
    <div
      className={`${styles.node} ${edge} ${step.actor !== "agent" ? styles.quiet : ""}`}
      data-testid={`flow-node-${step.id}`}
    >
      <button
        type="button"
        className={styles.pick}
        aria-label={`${step.title}, ${st.word}`}
        onClick={() => onPick(step.id)}
      >
        <span className={styles.nt} data-testid="flow-title">
          {step.title}
        </span>
        <span className={styles.nid}>
          {step.id}
          {step.actor !== "agent" ? ` · ${step.actor}` : ""}
        </span>
        <span className={styles.ns}>
          <Led tone={ledTone(step, st)} />
          <span data-testid="flow-state">{st.word}</span>
        </span>
      </button>
      {step.rework ? (
        <span
          className={`${styles.round} ${step.rework.exhausted ? styles.roundOut : ""}`}
          data-testid="flow-rework"
        >
          {step.rework.text}
        </span>
      ) : null}
      {last ? (
        <span className={styles.nm} data-testid="flow-run">
          {t("missions.flow.run", {
            id: last.specialist.id,
            version: last.specialist.version,
            episode: last.episode,
          })}
        </span>
      ) : null}
      {path ? (
        <Link className={styles.open} to={path} data-testid="flow-session">
          {t("missions.flow.openSession")}
        </Link>
      ) : null}
      {reason ? (
        <span className={styles.why} data-testid="flow-why">
          {reason}
        </span>
      ) : null}
    </div>
  );
}

export function MissionFlow({
  steps,
  objectives,
  onPick,
}: {
  steps: MissionStep[];
  objectives?: MissionSteps["objectives"];
  /** A node was tapped: the card scrolls to that step's row and focuses it. */
  onPick: (stepId: string) => void;
}) {
  const t = useT();
  const key = flowKey(steps, objectives);
  // Keyed on ids, `after` and the rule targets only: a state change is not a new layout.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const layout = useMemo(() => flowLayout(steps, objectives), [key]);
  const byId = new Map(steps.map((s) => [s.id, s]));
  const several = layout.length > 1;
  return (
    <ol className={styles.flows} aria-label={t("missions.flow.aria")} data-testid="mission-flow">
      {layout.map((o) => (
        <li key={o.id} className={styles.objective}>
          {several ? (
            <p className={styles.obj} data-testid="flow-objective">
              {t("missions.flow.objective", { n: o.number, title: o.title ?? o.id })}
              {o.after.length ? (
                <>
                  {" "}
                  <span className={styles.after}>
                    {t("missions.flow.after", {
                      list: o.after
                        .map((n) => t("missions.flow.objectiveN", { n }))
                        .join(t("missions.flow.and")),
                    })}
                  </span>
                </>
              ) : null}
            </p>
          ) : null}
          <div className={styles.wrap}>
            {o.rules.length ? (
              <div
                className={styles.rules}
                style={{ "--cols": o.columns } as CSSProperties}
              >
                {o.rules.map((r) => {
                  const edge = byId.get(r.from)?.rework_edge;
                  return (
                    <p
                      key={r.from}
                      className={`${styles.rule} ${r.span && r.span[0] > 1 ? styles.inset : ""}`}
                      style={
                        (r.span
                          ? { "--from": r.span[0], "--to": r.span[1] }
                          : { "--from": 1, "--to": -1 }) as CSSProperties
                      }
                      data-testid="flow-rule"
                    >
                      {t("missions.flow.rework", {
                        to: byId.get(r.to)?.title ?? r.to,
                        when: edge?.when ?? "",
                        max: edge?.max_rounds ?? "",
                      })}
                    </p>
                  );
                })}
              </div>
            ) : null}
            <ol
              className={styles.flow}
              style={{ "--cols": o.columns } as CSSProperties}
            >
              {o.levels.map((ids, level) => (
                <li
                  key={ids[0]}
                  className={`${styles.col} ${level > 0 ? styles.next : ""}`}
                  data-testid="flow-level"
                >
                  {ids.map((id) => (
                    <Node key={id} step={byId.get(id)!} onPick={onPick} />
                  ))}
                </li>
              ))}
            </ol>
          </div>
        </li>
      ))}
    </ol>
  );
}
