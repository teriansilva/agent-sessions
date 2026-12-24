/** HQ's step list (#2251): a multi-part request sorted into ordered steps, walked through one card
 *  at a time. It is a card like the others (the same chamfered plate and callsign head), drawn
 *  ONCE in the thread, under the newest turn that changed it. Every row's state is the server's,
 *  derived from the step's cards; the current step's card sits in its slot, drawn by the card
 *  components the thread uses everywhere else (`renderCard`), so its controls are the same.
 *
 *  A current step HQ left without a card (#2475) says so in its slot and offers "Create the card":
 *  an outlined control in a dashed, empty place, because it only asks HQ to write the card. The
 *  filled button is on the card itself, and nothing starts before it.
 *
 *  Nothing here decides anything: "Discuss this step" only puts "Step N: " in the composer, and
 *  End steps posts the one route that dismisses the waiting card and ends the list. State is a
 *  word beside a mark, never colour alone. */
import { useEffect, useRef, type ReactNode } from "react";

import { SquareDashed } from "lucide-react";

import type { AskStep, AskStepList } from "../../types/api";
import { useBrand } from "../../app/brand";
import { relTime } from "../../lib/format";
import { useT } from "../../lib/i18n/useT";
import type { EmptySlot } from "./createCard";
import c from "./AskCards.module.css";
import s from "./StepList.module.css";

const pad = (n: number) => String(n).padStart(2, "0");

type Translate = ReturnType<typeof useT>;

function word(t: Translate, step: AskStep, firstNext: boolean): string {
  switch (step.state) {
    case "now":
      return t("hqSteps.steps.state.now");
    case "done":
      return step.started ? t("hqSteps.steps.state.started") : t("hqSteps.steps.state.done");
    case "held":
      return step.reason === "card" ? t("hqSteps.steps.state.held") : t("hqSteps.steps.state.waiting");
    case "skipped":
      return t("hqSteps.steps.state.skipped");
    case "ended":
      return t("hqSteps.steps.state.ended");
    default:
      return firstNext ? t("hqSteps.steps.state.next") : t("hqSteps.steps.state.later");
  }
}

/** A step's line under its title. `outcome` is the server's words for how it went. */
function detail(t: Translate, step: AskStep, list: AskStepList): string {
  const when = step.settled_at ? relTime(step.settled_at) : "";
  if (step.state === "done" && step.started)
    return when ? t("hqSteps.steps.detail.startedAt", { when }) : t("hqSteps.steps.detail.started");
  if (step.state === "done") {
    const outcome = step.outcome || t("hqSteps.steps.detail.done");
    return when ? t("hqSteps.steps.detail.doneAt", { outcome, when }) : outcome;
  }
  if (step.state === "held" && step.reason === "needs_skipped")
    return t("hqSteps.steps.detail.needsSkipped");
  if (step.state === "held") return step.outcome || t("hqSteps.steps.detail.held");
  if (step.state === "skipped")
    return step.outcome
      ? t("hqSteps.steps.detail.skippedBecause", { outcome: step.outcome })
      : t("hqSteps.steps.detail.skipped");
  if (step.state === "ended" && list.status === "ended") return "";
  return step.detail;
}

function needsLine(t: Translate, step: AskStep, list: AskStepList): string {
  if (step.state !== "next" || step.needs.length === 0) return "";
  const named = step.needs
    .map((sid) => list.steps.find((x) => x.sid === sid))
    .filter((x): x is AskStep => Boolean(x))
    .map((x) => t("hqSteps.steps.needsStep", { n: String(x.n) }));
  return named.length ? t("hqSteps.steps.needs", { steps: named.join(", ") }) : "";
}

function progress(t: Translate, list: AskStepList): string {
  const cur = list.steps.find((x) => x.sid === list.current);
  if (list.status === "finished") return t("hqSteps.steps.progress.finished");
  if (list.status === "ended") return t("hqSteps.steps.progress.ended");
  if (list.status === "held" && cur) return t("hqSteps.steps.progress.heldAt", { n: String(cur.n) });
  return cur
    ? t("hqSteps.steps.progress.at", { n: String(cur.n), total: String(list.steps.length) })
    : t("hqSteps.steps.progress.count", { n: String(list.steps.length) });
}

/** The empty slot (#2475): no card, HQ writing it, or a request whose answer never came. */
function EmptyStep({
  mode,
  refusal,
  canCreate,
  onCreate,
  onDiscuss,
}: {
  mode: Exclude<EmptySlot, null>;
  refusal: string;
  canCreate: boolean;
  onCreate: () => void;
  onDiscuss: () => void;
}) {
  const t = useT();
  const brand = useBrand();
  if (mode === "writing")
    return (
      <div className={s.creating} data-testid="ask-step-writing">
        <div className="nj-acquire" aria-hidden="true" />
        <p className={s.lead} role="status">
          {t("hqSteps.steps.empty.writing")}
        </p>
        <p className={s.say}>{t("hqSteps.steps.empty.writingSay")}</p>
      </div>
    );
  const unsure = mode === "uncertain";
  return (
    <div className={s.empty} data-testid="ask-step-empty" data-mode={mode}>
      <p className={s.lead} role={unsure ? "status" : undefined}>
        {unsure ? t("hqSteps.steps.empty.uncertain") : t("hqSteps.steps.empty.noCard")}
      </p>
      <p className={s.say}>
        {unsure
          ? t("hqSteps.steps.empty.uncertainSay", { product: brand.name })
          : t("hqSteps.steps.empty.noCardSay")}
      </p>
      <div className={s.acts}>
        <button
          type="button"
          className={`${c.ghost} ${s.create}`}
          disabled={!canCreate}
          onClick={onCreate}
          data-testid="ask-step-create"
        >
          <SquareDashed size={16} aria-hidden="true" />
          {unsure ? t("hqSteps.steps.empty.retry") : t("hqSteps.steps.empty.create")}
        </button>
        <button
          type="button"
          className={c.ghost}
          onClick={onDiscuss}
          data-testid="ask-step-discuss-current"
        >
          {t("hqSteps.steps.discuss")}
        </button>
      </div>
      {mode === "refused" ? (
        <p className={s.slotErr} role="alert" data-testid="ask-step-refused">
          {t("hqSteps.steps.empty.refused", { reason: refusal || t("hqSteps.steps.empty.refusedFallback") })}
        </p>
      ) : null}
    </div>
  );
}

export function StepList({
  list,
  renderCard,
  emptyOf,
  refusal,
  canCreate,
  onCreate,
  focusSid,
  onDiscuss,
  onEnd,
  ending,
  error,
}: {
  list: AskStepList;
  /** The card with this id, drawn as the thread draws it (or null when it isn't loaded).
   *  `slot`: every card id the step shows, so a same-kind batch folds together (#1938). */
  renderCard: (id: string, slot: string[]) => ReactNode;
  /** What the current step's slot shows while it has no card (#2475). */
  emptyOf: (step: AskStep) => EmptySlot;
  refusal: string;
  canCreate: boolean;
  onCreate: (step: AskStep) => void;
  /** The step whose "Create the card" was pressed: its slot takes the focus the button lost, also
   *  when the list is drawn again under another turn. Never from something else that has it. */
  focusSid: string | null;
  onDiscuss: (step: AskStep) => void;
  onEnd: () => void;
  ending: boolean;
  error: string | null;
}) {
  const t = useT();
  const open = list.status === "active" || list.status === "held";
  const firstNext = list.steps.find((x) => x.state === "next")?.sid;
  const cur = list.steps.find((x) => x.sid === list.current);
  const slotRef = useRef<HTMLLIElement | null>(null);
  useEffect(() => {
    if (focusSid === null || focusSid !== list.current) return;
    if (document.activeElement && document.activeElement !== document.body) return;
    slotRef.current?.focus({ preventScroll: true });
  });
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
          {progress(t, list)}
          <span className={s.pips} aria-hidden="true">
            {list.steps.map((x) => (
              <i key={x.sid} className={s[`pip_${x.state}`]} />
            ))}
          </span>
        </span>
      </div>
      <ol className={s.rows}>
        {list.steps.map((step) => {
          const slot =
            open && step.sid === list.current && step.cards.length > 0 ? step.cards : null;
          const empty = slot ? null : emptyOf(step);
          const noCard = empty !== null && empty !== "writing";
          const more = detail(t, step, list);
          const needs = needsLine(t, step, list);
          return [
            <li
              key={step.sid}
              className={`${s.row} ${s[`row_${step.state}`] ?? ""} ${noCard ? s.nocard : ""}`}
              data-testid="ask-step"
              data-state={step.state}
              data-sid={step.sid}
            >
              <span className={s.n}>{pad(step.n)}</span>
              <span className={s.mk} aria-hidden="true" />
              <span className={s.body}>
                <span className={s.t}>{step.title}</span>
                {more ? <span className={s.d}>{more}</span> : null}
                {needs ? <span className={s.dep}>{needs}</span> : null}
              </span>
              <span className={s.w}>
                {empty === "uncertain"
                  ? t("hqSteps.steps.state.checking")
                  : noCard
                    ? t("hqSteps.steps.state.noCard")
                    : word(t, step, step.sid === firstNext)}
              </span>
              {open && step.state === "next" ? (
                <button
                  type="button"
                  className={`${c.ghost} ${s.disc}`}
                  onClick={() => onDiscuss(step)}
                  data-testid="ask-step-discuss"
                >
                  {t("hqSteps.steps.discuss")}
                </button>
              ) : null}
            </li>,
            slot || empty ? (
              <li
                key={`${step.sid}:slot`}
                ref={slotRef}
                tabIndex={-1}
                aria-label={t("hqSteps.steps.slot", { n: String(step.n) })}
                className={s.slot}
                data-testid="ask-step-slot"
              >
                {slot?.map((id) => (
                  <div key={id}>{renderCard(id, slot)}</div>
                ))}
                {empty ? (
                  <EmptyStep
                    mode={empty}
                    refusal={refusal}
                    canCreate={canCreate}
                    onCreate={() => onCreate(step)}
                    onDiscuss={() => onDiscuss(step)}
                  />
                ) : null}
              </li>
            ) : null,
          ];
        })}
      </ol>
      {open ? (
        <div className={s.foot}>
          <p>
            {list.status === "held" && cur
              ? t("hqSteps.steps.foot.held", { n: String(cur.n) })
              : t("hqSteps.steps.foot.open")}
          </p>
          <button
            type="button"
            className={c.ghost}
            onClick={onEnd}
            disabled={ending}
            data-testid="ask-steps-end"
          >
            {t("hqSteps.steps.end")}
          </button>
          {error ? (
            <p className={s.err} role="alert" data-testid="ask-steps-error">
              {error}
            </p>
          ) : null}
        </div>
      ) : null}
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
