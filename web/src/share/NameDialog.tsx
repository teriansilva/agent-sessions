import { useLayoutEffect, useRef } from "react";
import styles from "./ShareViewer.module.css";
import { useViewerT } from "../lib/i18n/useViewerT";
import { said, type Said } from "../lib/i18n/said";

/** A visitor's name, asked in a dialog rather than in the composer's place (#2759).
 *
 *  Until #2759 an unnamed `send` visitor saw the name field exactly where the message box later
 *  appears, in the same style, and typed their message into it. Now the composer slot holds no
 *  input until the visitor has a name: `GuestBar` says they are watching and offers **Join to
 *  write**, which opens `NameDialog`. Watching never needs a name, so nothing opens on its own.
 *
 *  **The share bundle's own dialog, not `HudDialog`.** `share.html` imports no operator code
 *  (public-shares.md; `shareBundle.test.ts`). This is a native `<dialog>` opened with
 *  `showModal()`: the browser makes the page behind it inert, keeps Tab inside and turns Escape
 *  into a `cancel` event. The chrome is HudDialog's (docs/design.md §6 "Popups"), built from the
 *  global NIGHTJAR classes the bundle already loads: a centred frame above 800px, a bottom sheet
 *  at ≤800px. The field is `--fs-input` (16px, so iOS does not zoom into it).
 *
 *  **Focus lifecycle** (`useNameStep.ts`):
 *  - every successful save (a rename to the same name too) closes the dialog and bumps
 *    `focusTick`, which the composer turns into focus on its message box. A counter, not an
 *    effect on the name: an unchanged name changes nothing an effect could see;
 *  - Cancel and Escape close it and put focus back on the control that opened it; the composer's
 *    draft and attachments are untouched (the dialog is rendered beside the composer);
 *  - closing while a save is in flight makes that save stale: if it then succeeds the name is
 *    still applied (the server set it), but nothing reopens and focus does not move.
 *
 *  Opening and cancelling send nothing; only Continue calls `POST /api/public/name`. */

/** The composer slot while the visitor has no name: words and one button, no text field. */
export function GuestBar({
  what,
  reads = false,
  onJoin,
  testId,
}: {
  /** Who the visitor writes to: the agent or the room. */
  what: "agent" | "room";
  /** Others will see how far they have read, once they have a name (#2866). */
  reads?: boolean;
  onJoin: () => void;
  testId: string;
}) {
  const t = useViewerT();
  return (
    <footer className={styles.guestBar} data-testid={testId}>
      <div className={styles.guestText}>
        <span className={styles.guestTag}>{t("shareViewer.guest.tag")}</span>
        <span className={styles.guestLine}>
          {what === "room" ? t("shareViewer.guest.lineRoom") : t("shareViewer.guest.lineAgent")}
          {reads && ` ${t("shareViewer.guest.reads")}`}
        </span>
      </div>
      <button type="button" className={styles.primary} onClick={onJoin} data-testid="share-join">
        {t("shareViewer.guest.join")}
      </button>
    </footer>
  );
}

export function NameDialog({
  kind,
  where,
  reads = false,
  name,
  onName,
  saving,
  error,
  onSave,
  onCancel,
  testId,
  inputId,
}: {
  kind: "join" | "rename";
  /** Where the name is shown: this session or the room. */
  where: "session" | "room";
  /** Others here see how far they have read (#2866). */
  reads?: boolean;
  name: string;
  onName: (name: string) => void;
  saving: boolean;
  error: Said | null;
  onSave: () => void;
  onCancel: () => void;
  testId: string;
  inputId: string;
}) {
  const t = useViewerT();
  const ref = useRef<HTMLDialogElement | null>(null);
  const field = useRef<HTMLInputElement | null>(null);
  const titleId = `${inputId}-title`;
  const errorId = `${inputId}-error`;

  useLayoutEffect(() => {
    const d = ref.current;
    if (!d) return;
    // jsdom has no showModal; the attribute alone renders it there.
    if (typeof d.showModal === "function") {
      if (!d.open) d.showModal();
    } else d.setAttribute("open", "");
    field.current?.focus();
    return () => {
      if (typeof d.close === "function" && d.open) d.close();
    };
  }, []);

  return (
    <dialog
      ref={ref}
      className={styles.nameDialog}
      aria-labelledby={titleId}
      aria-busy={saving || undefined}
      data-testid={`${testId}-dialog`}
      // Escape: the browser's `cancel`. The dialog is ours to close (it unmounts), not the UA's.
      onCancel={(e) => {
        e.preventDefault();
        onCancel();
      }}
    >
      <form
        data-testid={testId}
        onSubmit={(e) => {
          e.preventDefault();
          onSave();
        }}
      >
        <h2 id={titleId} className={styles.nameTitle}>
          {kind === "rename" ? t("shareViewer.name.titleRename") : t("shareViewer.name.titleJoin")}
        </h2>
        <p className={styles.nameLede}>
          {where === "room" ? t("shareViewer.name.ledeRoom") : t("shareViewer.name.ledeSession")}
          {reads && ` ${t("shareViewer.name.reads")}`}
        </p>
        <label className={styles.label} htmlFor={inputId}>
          {t("shareViewer.name.label")}
        </label>
        <input
          ref={field}
          id={inputId}
          className={`${styles.input} ${styles.nameInput}`}
          value={name}
          maxLength={40}
          autoComplete="nickname"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          onChange={(e) => onName(e.target.value)}
        />
        {error && (
          <p id={errorId} className={styles.error} role="alert">
            {said(t, error)}
          </p>
        )}
        <p className={styles.hint}>{t("shareViewer.name.notVerified")}</p>
        {saving && (
          <p className={styles.nameStatus} role="status">
            {t("shareViewer.name.savingStatus")}
          </p>
        )}
        <div className={styles.nameActions}>
          <button type="button" className={styles.ghost} onClick={onCancel}>
            {t("shareViewer.name.cancel")}
          </button>
          <button type="submit" className={styles.primary} disabled={!name.trim() || saving}>
            {saving
              ? t("shareViewer.name.saving")
              : kind === "rename"
                ? t("shareViewer.name.save")
                : t("shareViewer.name.continue")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
