/** Read-only graph and equivalent small-screen list, including the saved rework contract. */
import { useState } from "react";
import { useIsMobile } from "../../lib/useIsMobile";
import { PlaybookFlowCanvas } from "./PlaybookFlowCanvas";
import { PlaybookActor } from "./PlaybookCard";
import { ValueLines } from "./PlaybookStepList";
import type { Step } from "./playbookDraft";
import { isNote } from "./playbookGraph";
import buttons from "../ui/actionButton.module.css";
import styles from "./playbooks.module.css";
import { useT } from "../../lib/i18n/useT";

export function PlaybookFlowPreview({ steps }: { steps: Step[] }) {
  const t = useT();
  const [view, setView] = useState<"canvas" | "list">("canvas");
  const mobile = useIsMobile();
  const canvas = !mobile && view === "canvas";
  return (
    <>
      {!mobile && (
        <div className={styles.actions} aria-label={t("playbooks.preview.view")}>
          <button
            type="button"
            className={canvas ? buttons.primary : buttons.ghost}
            aria-pressed={canvas}
            onClick={() => setView("canvas")}
          >
            {t("playbooks.preview.canvas")}
          </button>
          <button
            type="button"
            className={!canvas ? buttons.primary : buttons.ghost}
            aria-pressed={!canvas}
            onClick={() => setView("list")}
          >
            {t("playbooks.preview.list")}
          </button>
        </div>
      )}
      {canvas && <PlaybookFlowCanvas steps={steps} />}
      <ol className={styles.stepList} hidden={canvas}>
        {steps.map((step) => (
          <li key={step.id}>
            <div>
              <strong>{step.title}</strong>
              <PlaybookActor
                step={{
                  ...step,
                  actor: step.actor as Parameters<
                    typeof PlaybookActor
                  >[0]["step"]["actor"],
                  after: step.after ?? [],
                  note: isNote(step),
                }}
              />
            </div>
            <p>
              {isNote(step)
                ? t("playbooks.canvas.noteGatesNothing")
                : step.after?.length
                  ? t("playbooks.preview.after", { steps: step.after.join(", ") })
                  : t("playbooks.preview.starting")}
            </p>
            <ValueLines steps={steps} step={step} />
            {step.rework && (
              <p>
                {t("playbooks.preview.rework", {
                  target:
                    steps.find((s) => s.id === step.rework!.to)?.title ??
                    step.rework.to,
                  when: step.rework.when,
                  max: String(step.rework.max_rounds),
                })}
              </p>
            )}
          </li>
        ))}
      </ol>
    </>
  );
}
