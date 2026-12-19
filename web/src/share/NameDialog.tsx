import { useLayoutEffect, useRef } from "react";
import styles from "./ShareViewer.module.css";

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
  onJoin,
  testId,
}: {
  /** "the agent" or "the room". */
  what: string;
  onJoin: () => void;
  testId: string;
}) {
  return (
    <footer className={styles.guestBar} data-testid={testId}>
      <div className={styles.guestText}>
        <span className={styles.guestTag}>You’re watching as a guest</span>
        <span className={styles.guestLine}>To write to {what}, say who you are first.</span>
      </div>
      <button type="button" className={styles.primary} onClick={onJoin} data-testid="share-join">
        Join to write
      </button>
    </footer>
  );
}

export function NameDialog({
  kind,
  where,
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
  /** "this session" or "the room". */
  where: string;
  name: string;
  onName: (name: string) => void;
  saving: boolean;
  error: string | null;
  onSave: () => void;
  onCancel: () => void;
  testId: string;
  inputId: string;
}) {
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
          {kind === "rename" ? "Change your name" : "Who’s writing?"}
        </h2>
        <p className={styles.nameLede}>Your name is shown with every message you send in {where}.</p>
        <label className={styles.label} htmlFor={inputId}>
          Your name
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
            {error}
          </p>
        )}
        <p className={styles.hint}>Anyone can type any name, so it isn’t a verified identity.</p>
        {saving && (
          <p className={styles.nameStatus} role="status">
            Saving your name…
          </p>
        )}
        <div className={styles.nameActions}>
          <button type="button" className={styles.ghost} onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className={styles.primary} disabled={!name.trim() || saving}>
            {saving ? "Saving…" : kind === "rename" ? "Save" : "Continue"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
