import { useEffect, useId, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import buttons from "../ui/actionButton.module.css";
import hud from "../HudDialog.module.css";
import styles from "./playbooks.module.css";
import { useT } from "../../lib/i18n/useT";

/** Native modal focus containment, shared HUD chrome, and a scrollable body at phone heights. */
export function PlaybookDialog({
  tag,
  title,
  children,
  confirmLabel,
  cancelLabel,
  note,
  extra,
  busy = false,
  confirmDisabled = false,
  danger = false,
  onCancel,
  onConfirm,
  returnFocusTo,
}: {
  tag: string;
  title: string;
  children: ReactNode;
  /** Without one there is only the way out. */
  confirmLabel?: string;
  cancelLabel?: string;
  /** Said beside the buttons, such as why there is nothing to confirm yet. */
  note?: ReactNode;
  /** Another way on, between the way out and the confirm. */
  extra?: ReactNode;
  busy?: boolean;
  confirmDisabled?: boolean;
  danger?: boolean;
  onCancel: () => void;
  onConfirm?: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    cancel.current?.focus();
    return () => {
      node.close();
      if (returnFocusTo?.isConnected) returnFocusTo.focus();
    };
  }, [returnFocusTo]);
  return createPortal(
    <dialog
      ref={dialog}
      className={`${hud.dialog} ${styles.dialog}`}
      aria-labelledby={titleId}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onCancel();
      }}
    >
      <div className={hud.head}>
        <span className={hud.tag}>{tag}</span>
        <button
          className={hud.close}
          aria-label={t("playbooks.dialog.close")}
          disabled={busy}
          onClick={onCancel}
        >
          ×
        </button>
      </div>
      <h2 id={titleId}>{title}</h2>
      <div className={styles.dialogBody}>{children}</div>
      {note && (
        <p role="status" className={styles.dialogNote}>
          {note}
        </p>
      )}
      <div className={hud.actions}>
        <button
          ref={cancel}
          className={buttons.ghost}
          disabled={busy}
          onClick={onCancel}
        >
          {cancelLabel ?? t("playbooks.dialog.cancel")}
        </button>
        {extra}
        {confirmLabel && <button
          className={danger ? buttons.dangerFilled : buttons.primary}
          disabled={busy || confirmDisabled}
          onClick={onConfirm}
        >
          {confirmLabel}
        </button>}
      </div>
    </dialog>,
    document.body,
  );
}
