/** The builder's steps as a list (#3013): the same steps and actions as the canvas, for a small
 *  screen, a keyboard or a screen reader. */
import { useT } from "../../lib/i18n/useT";
import buttons from "../ui/actionButton.module.css";
import type { StartView } from "../flow/startEdits";
import { HqChip, StartWords, StepActor } from "./PlaybookFlowCanvas";
import type { Step } from "./playbookDraft";
import type { HqMarks } from "./hqChanges";
import { isNote } from "./playbookGraph";
import { gets, has, valueWord } from "./stepValues";
import styles from "./playbookCanvas.module.css";

/** What starts the workflow (#3033), above its steps. */
export function PlaybookStartList({
  starts,
  open,
  onOpen,
  onRemove,
}: {
  starts: StartView[];
  open: string | null;
  onOpen: (ref: string) => void;
  onRemove: (ref: string) => void;
}) {
  const t = useT();
  return (
    <ul className={`${styles.list} ${styles.starts}`} aria-label={t("canvas.start.heading")} data-testid="start-list">
      {starts.map((s) => (
        <li key={s.ref} className={styles.row} data-selected={s.ref === open} data-start={s.ref}>
          <div className={`${styles.rowBody} ${styles.startBody}`}>
            <button type="button" className={styles.rowTitle} onClick={() => onOpen(s.ref)}>
              {s.name || t("canvas.start.unnamed")}
            </button>
            <StartWords start={s} />
            <div className={styles.rowActions}>
              <button type="button" className={buttons.ghost} onClick={() => onOpen(s.ref)}>
                {t("canvas.start.change")}
              </button>
              <button type="button" className={buttons.ghost} onClick={() => onRemove(s.ref)}>
                {t("builder.remove")}
              </button>
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}

/** What a step gets and hands over, as two lines of a list (#3054). */
export function ValueLines({ steps, step }: { steps: Step[]; step: Step }) {
  const t = useT();
  const taken = gets(steps, step);
  const mine = has(step);
  return (
    <>
      {!!taken.length && (
        <p>
          {t("builder.values.listGets", {
            names: taken
              .map((g) =>
                g.value
                  ? t("builder.values.listFrom", { name: valueWord(t, g.name), title: g.step!.title })
                  : t("builder.values.listMissing", { name: valueWord(t, g.name) }),
              )
              .join(", "),
          })}
        </p>
      )}
      {!!mine.length && (
        <p>{t("builder.values.listGives", { names: mine.map((v) => valueWord(t, v.name)).join(", ") })}</p>
      )}
    </>
  );
}

export function PlaybookStepList({
  steps,
  marks,
  selection,
  onOpen,
  onSelect,
  onAddAfter,
  onCopy,
  onDuplicate,
  onRemove,
}: {
  steps: Step[];
  /** What HQ changed (#3047), by step id. */
  marks?: HqMarks;
  selection: string[];
  onOpen: (id: string) => void;
  onSelect: (ids: string[]) => void;
  onAddAfter: (id: string, opener: HTMLElement) => void;
  onCopy: (id: string) => void;
  onDuplicate: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  const t = useT();
  const title = (id: string) => steps.find((s) => s.id === id)?.title ?? id;
  return (
    <ol className={styles.list} aria-label={t("builder.list.label")} data-testid="step-list">
      {steps.map((step, i) => {
        const on = selection.includes(step.id);
        const after = step.after ?? [];
        return (
          <li key={step.id} className={styles.row} data-selected={on} data-step={step.id} data-hq={marks?.[step.id]}>
            <label className={styles.pick}>
              <input
                type="checkbox"
                checked={on}
                aria-label={t("builder.select", { title: step.title })}
                onChange={(e) =>
                  onSelect(
                    e.target.checked
                      ? [...selection, step.id]
                      : selection.filter((id) => id !== step.id),
                  )
                }
              />
            </label>
            <div className={styles.rowBody}>
              <button type="button" className={styles.rowTitle} onClick={() => onOpen(step.id)}>
                {i + 1}. {step.title}
              </button>
              <StepActor step={step} />
              {marks?.[step.id] && <HqChip mark={marks[step.id]} />}
              <p>
                {after.length
                  ? t("builder.list.after", { names: after.map(title).join(", ") })
                  : t("builder.list.first")}
              </p>
              {step.rework && (
                <p>
                  {t("builder.list.rework", {
                    target: title(step.rework.to),
                    max: String(step.rework.max_rounds),
                  })}
                </p>
              )}
              <ValueLines steps={steps} step={step} />
              {on && selection.length === 1 && (
                <div className={styles.rowActions}>
                  {!isNote(step) && (
                    <button
                      type="button"
                      className={buttons.ghost}
                      onClick={(e) => onAddAfter(step.id, e.currentTarget)}
                    >
                      {t("builder.list.addAfter")}
                    </button>
                  )}
                  <button type="button" className={buttons.ghost} onClick={() => onCopy(step.id)}>
                    {t("builder.copy")}
                  </button>
                  <button type="button" className={buttons.ghost} onClick={() => onDuplicate(step.id)}>
                    {t("builder.duplicate")}
                  </button>
                  <button type="button" className={buttons.ghost} onClick={() => onRemove(step.id)}>
                    {t("builder.remove")}
                  </button>
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}
