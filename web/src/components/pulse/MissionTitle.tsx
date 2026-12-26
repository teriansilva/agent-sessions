import { useId, useRef } from "react";
import { ChevronDown } from "lucide-react";
import { useT } from "../../lib/i18n/useT";
import css from "./MissionTitle.module.css";
import styles from "./mission.module.css";

/** Keep a long title from displacing the composer. The native dialog makes the
 * complete title available by touch/keyboard and owns Escape and focus return. */
export function MissionTitle({ title }: { title: string }) {
  const t = useT();
  const dialog = useRef<HTMLDialogElement>(null);
  const label = useId();
  const titleLabel = useId();
  return (
    <>
      <button
        type="button"
        className={styles.titleButton}
        aria-haspopup="dialog"
        aria-label={t("missions.title.show")}
        aria-describedby={titleLabel}
        onClick={() => dialog.current?.showModal()}
      >
        <span
          id={titleLabel}
          className={styles.missionTitle}
          data-testid="console-title"
        >
          {title}
        </span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      <dialog ref={dialog} className={css.dialog} aria-labelledby={label}>
        <div className={css.head}>
          <h2 id={label} className={css.tag}>
            {t("missions.title.heading")}
          </h2>
        </div>
        <p className={css.body}>{title}</p>
        <div className={css.actions}>
          <button
            type="button"
            className={css.close}
            onClick={() => dialog.current?.close()}
          >
            {t("missions.title.close")}
          </button>
        </div>
      </dialog>
    </>
  );
}
