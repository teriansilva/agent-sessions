/** Explicit deployment removal, using the server's reviewed inverse and same-operation retry. */
import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type {
  DeploymentRemoval,
  DeploymentStatus,
} from "../../types/playbookDeployment";
import { PlaybookDialog } from "./PlaybookDialog";
import { errorSaid } from "./usePlaybooks";
import buttons from "../ui/actionButton.module.css";
import styles from "./ProjectPlaybook.module.css";

export function ProjectPlaybookRemove({
  project,
  disabled,
  onBusy,
  onRemoved,
  onFailed,
  label,
  buttonClassName = buttons.ghost,
  note,
  testId,
}: {
  project: string;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  onRemoved: (status: DeploymentStatus) => void;
  /** A removal that failed may have been interrupted part-way: the caller re-reads the status. */
  onFailed?: () => void;
  /** The button's words ("Review removal of this playbook" when absent); a held operation always
   *  reads "Resume this removal". */
  label?: string;
  buttonClassName?: string;
  /** A line shown first in the dialog (Change playbook… says what comes after the removal). */
  note?: string;
  testId?: string;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState<DeploymentRemoval | null>(null);
  const [error, setError] = useState<Said>("");
  const [busy, setBusy] = useState(false);
  const [trigger, setTrigger] = useState<HTMLElement | null>(null);
  const [operation, setOperation] = useState<string | null>(null);
  const live = useRef(true);
  const busyRef = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  async function review(button: HTMLElement) {
    if (busyRef.current || disabled) return;
    if (plan && operation) {
      setTrigger(button);
      setOpen(true);
      return;
    }
    busyRef.current = true;
    setBusy(true);
    setError("");
    onBusy(true);
    try {
      const result = await api.reviewPlaybookRemoval(project);
      if (live.current) {
        setPlan(result);
        setTrigger(button);
        setOperation(null);
        setOpen(true);
      }
    } catch (e) {
      if (live.current) setError(errorSaid(e));
    } finally {
      busyRef.current = false;
      if (live.current) {
        setBusy(false);
        onBusy(false);
      }
    }
  }
  async function remove() {
    if (
      !plan ||
      busyRef.current ||
      plan.conflicts.length ||
      plan.bindings.refusal
    )
      return;
    busyRef.current = true;
    setBusy(true);
    onBusy(true);
    setError("");
    const id = operation ?? crypto.randomUUID();
    setOperation(id);
    try {
      const result = await api.removePlaybookDeployment(
        project,
        plan.digest,
        id,
      );
      if (live.current) {
        setPlan(null);
        onRemoved(result);
      }
    } catch (e) {
      if (live.current) {
        setError(errorSaid(e));
        onFailed?.();
      }
    } finally {
      busyRef.current = false;
      if (live.current) {
        setBusy(false);
        onBusy(false);
      }
    }
  }
  return (
    <div className={styles.root}>
      <button
        type="button"
        className={buttonClassName}
        disabled={disabled || busy}
        onClick={(e) => void review(e.currentTarget)}
        data-testid={testId}
      >
        {operation ? t("projectPlaybook.remove.resume") : (label ?? t("projectPlaybook.remove.review"))}
      </button>
      {error && !plan && <p role="alert">{said(t, error)}</p>}
      {open && plan && (
        <PlaybookDialog
          tag={t("projectPlaybook.remove.tag")}
          title={t("projectPlaybook.remove.title")}
          confirmLabel={
            operation ? t("projectPlaybook.remove.retry") : t("projectPlaybook.remove.confirm")
          }
          danger
          busy={busy}
          confirmDisabled={!!plan.conflicts.length || !!plan.bindings.refusal}
          onCancel={() => setOpen(false)}
          onConfirm={() => void remove()}
          returnFocusTo={trigger}
        >
          <div className={styles.root}>
            {note && <p>{note}</p>}
            <p>{t("projectPlaybook.remove.stays")}</p>
            <p>
              {rich(t("projectPlaybook.remove.digest", protect({ digest: plan.digest })), [
                (s) => <code className={styles.digest}>{s}</code>,
              ])}
            </p>
            {plan.changes.map((change) => (
              <details className={styles.card} key={change.path}>
                <summary>
                  {change.action} · {change.path}
                </summary>
                <pre>{change.diff || JSON.stringify(change, null, 2)}</pre>
              </details>
            ))}
            <p>
              {t("projectPlaybook.remove.bindings", {
                removed: plan.bindings.remove.join(", ") || t("projectPlaybook.remove.none"),
                restored: plan.bindings.restore.join(", ") || t("projectPlaybook.remove.none"),
              })}
            </p>
            {!!plan.secret_files.length && (
              <p>
                {t("projectPlaybook.remove.secretFiles", {
                  names: plan.secret_files.map((f) => f.name).join(", "),
                })}
              </p>
            )}
            {!!plan.conflicts.length && (
              <p role="alert">
                {t("projectPlaybook.remove.refused", {
                  conflicts: plan.conflicts.map((c) => `${c.path}: ${c.reason}`).join("; "),
                })}
              </p>
            )}
            {plan.bindings.refusal && (
              <p role="alert">{plan.bindings.refusal}</p>
            )}
            {error && (
              <p role="alert">{t("projectPlaybook.remove.partial", { error: said(t, error) })}</p>
            )}
          </div>
        </PlaybookDialog>
      )}
    </div>
  );
}
