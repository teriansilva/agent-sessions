/** A long room message shows its first lines and "Show all", so the conversation stays readable.
 *  Decided once, when the message appears: nothing folds under somebody who is reading it, and
 *  the newest message arrives open. Focus moving into the hidden part opens it. */
import { useId, useState, type ReactNode } from "react";

import { useT } from "../../lib/i18n/useT";
import { isLong } from "./roomModel";
import styles from "./rooms.module.css";

export function FoldedText({
  text,
  newest,
  children,
}: {
  text: string;
  newest: boolean;
  children: ReactNode;
}) {
  const t = useT();
  const id = useId();
  const long = isLong(text);
  const [open, setOpen] = useState(newest);
  if (!long) return <>{children}</>;
  return (
    <div className={styles.fold}>
      <div
        id={id}
        className={open ? undefined : styles.folded}
        data-folded={!open}
        onFocusCapture={() => setOpen(true)}
      >
        {children}
      </div>
      <button
        type="button"
        className={styles.rowBtn}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {open ? t("rooms.room.showLess") : t("rooms.room.showAll")}
      </button>
    </div>
  );
}
