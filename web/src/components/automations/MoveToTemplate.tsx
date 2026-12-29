/** "Move the instructions into a prompt template" (#2653), on the page of an automation the
 *  workflow gallery set up before instructions were templates. Its message is still plain text:
 *  an ordinary, editable automation already. Moving the text changes what the automation sends
 *  (a template and its values), and that is something the operator approves after reading it. So
 *  this is one button, the server's own lines, and one confirmation bound to exactly those lines.
 *  Until then the automation keeps running as it is. */
import { useState } from "react";

import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { Automation } from "../../types/automations";
import type { WorkflowTemplateMove } from "../../types/workflows";
import { ConfirmDialog } from "../templates/ConfirmDialog";
import styles from "./automations.module.css";
import { errorSaid } from "./errorSaid";

/** The install whose text can be moved: a gallery-made automation that still sends plain text. */
function movable(a: Automation): string | null {
  const action = a.action as { kind?: string; message?: { text?: string } } | null;
  if (!a.made_from?.install || action?.kind !== "start_session") return null;
  return typeof action.message?.text === "string" ? a.made_from.install : null;
}

export function MoveToTemplate({ automation, onMoved }: { automation: Automation; onMoved: () => void }) {
  const t = useT();
  const install = movable(automation);
  const [plan, setPlan] = useState<WorkflowTemplateMove | null>(null);
  const [opener, setOpener] = useState<HTMLElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  if (!install) return null;
  const read = (from: HTMLElement) => {
    setBusy(true);
    setError("");
    setOpener(from);
    api.previewWorkflowTemplate(install).then(
      (p) => {
        if (p.done) onMoved();
        else setPlan(p);
      },
      (e: unknown) => setError(errorSaid(e, keep("automations.move.checkFailed"))),
    ).finally(() => setBusy(false));
  };
  const confirm = () => {
    if (!plan?.bound_digest) return;
    setBusy(true);
    setError("");
    api.moveWorkflowTemplate(install, plan.bound_digest).then(
      () => {
        setPlan(null);
        onMoved();
      },
      (e: unknown) => {
        const fresh = e instanceof ApiError ? (e.record as { preview?: WorkflowTemplateMove } | undefined)?.preview : undefined;
        if (fresh) {
          setPlan(fresh);
          setError(keep("automations.move.changed"));
        } else setError(errorSaid(e, keep("automations.move.failed")));
      },
    ).finally(() => setBusy(false));
  };
  return (
    <div className={styles.more} data-testid="automation-move-template">
      <p className={styles.hint}>
        {t("automations.move.hint")}
      </p>
      <button
        type="button"
        className={styles.ghost}
        onClick={(e) => read(e.currentTarget)}
        disabled={busy}
        data-testid="automation-move-template-open"
      >
        {busy && !plan ? t("automations.move.checking") : t("automations.move.open")}
      </button>
      {error && !plan && (
        <p className={styles.error} role="alert" data-testid="automation-move-template-error">
          {said(t, error)}
        </p>
      )}
      {plan && (
        <ConfirmDialog
          tag={t("automations.move.tag")}
          title={t("automations.move.title")}
          confirmLabel={busy ? t("automations.move.moving") : t("automations.move.confirm")}
          busy={busy}
          onCancel={() => setPlan(null)}
          onConfirm={confirm}
          returnFocusTo={opener}
          markers={{
            dialog: { "data-testid": "automation-move-template-dialog" },
            confirm: { "data-testid": "automation-move-template-confirm" },
          }}
        >
          <p>{t("automations.move.afterwards")}</p>
          <ul className={styles.moveLines} data-testid="automation-move-template-lines">
            {(plan.lines ?? []).map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
          {error && (
            <p className={styles.error} role="alert">
              {said(t, error)}
            </p>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
