/** A step list HQ once kept for a multi-part request (#2251). HQ stopped making them (#2876), so
 *  this is a record of an old conversation: it offers nothing, and its cards are drawn in their own
 *  turns, a waiting one included. Every row's state is the server's, a word beside a mark, never
 *  colour alone. */
import type { AskStep, AskStepList } from "../../types/api";
import { relTime } from "../../lib/format";
import { useT } from "../../lib/i18n/useT";
import c from "./AskCards.module.css";
import s from "./StepList.module.css";

const pad = (n: number) => String(n).padStart(2, "0");

type Translate = ReturnType<typeof useT>;

function word(t: Translate, step: AskStep): string {
  if (step.state === "done")
    return step.started ? t("hqSteps.steps.state.started") : t("hqSteps.steps.state.done");
  return step.state === "skipped"
    ? t("hqSteps.steps.state.skipped")
    : t("hqSteps.steps.state.ended");
}

/** A step's line under its title. `outcome` is the server's words for how it went. */
function detail(t: Translate, step: AskStep): string {
  const when = step.settled_at ? relTime(step.settled_at) : "";
  if (step.state === "done" && step.started)
    return when ? t("hqSteps.steps.detail.startedAt", { when }) : t("hqSteps.steps.detail.started");
  if (step.state === "done") {
    const outcome = step.outcome || t("hqSteps.steps.detail.done");
    return when ? t("hqSteps.steps.detail.doneAt", { outcome, when }) : outcome;
  }
  if (step.state === "skipped")
    return step.outcome
      ? t("hqSteps.steps.detail.skippedBecause", { outcome: step.outcome })
      : t("hqSteps.steps.detail.skipped");
  return "";
}

export function StepList({ list }: { list: AskStepList }) {
  const t = useT();
  return (
    <section
      className={`${c.card} ${s.list}`}
      aria-label={t("hqSteps.steps.label", { title: list.title })}
      data-testid="ask-steps"
      data-status={list.status}
    >
      <div className={c.head}>
        <span className={c.k}>{t("hqSteps.steps.head")}</span>
        <span className={s.title}>{list.title}</span>
        <span className={s.prog} data-testid="ask-steps-progress">
          {list.status === "finished"
            ? t("hqSteps.steps.progress.finished")
            : t("hqSteps.steps.progress.ended")}
          <span className={s.pips} aria-hidden="true">
            {list.steps.map((x) => (
              <i key={x.sid} className={s[`pip_${x.state}`]} />
            ))}
          </span>
        </span>
      </div>
      <ol className={s.rows}>
        {list.steps.map((step) => {
          const more = detail(t, step);
          return (
            <li
              key={step.sid}
              className={`${s.row} ${s[`row_${step.state}`] ?? ""}`}
              data-testid="ask-step"
              data-state={step.state}
              data-sid={step.sid}
            >
              <span className={s.n}>{pad(step.n)}</span>
              <span className={s.mk} aria-hidden="true" />
              <span className={s.body}>
                <span className={s.t}>{step.title}</span>
                {more ? <span className={s.d}>{more}</span> : null}
              </span>
              <span className={s.w}>{word(t, step)}</span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** Where a step list was first drawn before it moved under a newer turn (#2251 G6). */
export function StepsMoved() {
  const t = useT();
  return (
    <div className={s.moved} role="note" data-testid="ask-steps-moved">
      {t("hqSteps.steps.moved")}
    </div>
  );
}
