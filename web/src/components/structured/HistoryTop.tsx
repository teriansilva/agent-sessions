/** The top of an API session's log while scrolling up (#1504): each state in words, its status
 *  colour beside them, never colour alone. Nothing shows until a page has been asked for. */
import { useT } from "../../lib/i18n/useT";
import type { HistoryStatus } from "./useApiHistory";
import styles from "./StructuredPane.module.css";

export function HistoryTop({ status, onRetry }: { status: HistoryStatus; onRetry: () => void }) {
  const t = useT();
  if (status === "idle") return null;
  if (status === "error")
    return (
      <div className={styles.historyRow} data-state="error" data-history-row="" data-testid="api-history">
        <span className={`${styles.led} ${styles.ledDown}`} aria-hidden="true" />
        <span className={styles.historyFailed} role="alert">
          {t("structured.history.failed")}
        </span>
        <button
          type="button"
          className={styles.historyRetry}
          onClick={onRetry}
          data-testid="api-history-retry"
        >
          {t("structured.history.retry")}
        </button>
      </div>
    );
  if (status === "end")
    return (
      <p className={styles.historyBegin} data-history-row="" data-testid="api-history">
        {t("structured.history.begin")}
      </p>
    );
  const loading = status === "loading";
  return (
    <p
      className={styles.historyRow}
      data-state={status}
      data-history-row=""
      role="status"
      data-testid="api-history"
    >
      <span
        className={`${styles.led} ${loading ? styles.historyLoadingLed : styles.ledIdle}`}
        aria-hidden="true"
      />
      <span>
        {loading
          ? t("structured.history.loading")
          : t("structured.history.trimmed")}
      </span>
    </p>
  );
}
