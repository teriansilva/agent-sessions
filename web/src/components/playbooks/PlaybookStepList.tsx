/** The builder's steps as a list (#3013): the same steps and actions as the canvas, for a small
 *  screen, a keyboard or a screen reader. */
import { useT } from "../../lib/i18n/useT";
import buttons from "../ui/actionButton.module.css";
import { StepActor } from "./PlaybookFlowCanvas";
import type { Step } from "./playbookDraft";
import { isNote } from "./playbookGraph";
import styles from "./playbookCanvas.module.css";

export function PlaybookStepList({
  steps,
  selection,
  onOpen,
  onSelect,
  onAddAfter,
  onCopy,
  onDuplicate,
  onRemove,
}: {
  steps: Step[];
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
          <li key={step.id} className={styles.row} data-selected={on} data-step={step.id}>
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
