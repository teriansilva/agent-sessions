/** An API session near its memory limit (#1643): the live generation's own reading, fresh and
 *  pinned (the server sends nothing stale), with the way to raise the limit. A phone shows a high
 *  warning in one line. It can be closed: it stays closed until the warning turns critical, or
 *  clears and comes back. Critical can't be closed and always shows its whole sentence. */
import { X } from "lucide-react";
import { useEffect } from "react";
import { useBarDismissal } from "../../lib/barDismissals";
import { useT } from "../../lib/i18n/useT";
import { gb, isShared, memorySentence, ownLimitHelps } from "../../lib/memoryPressure";
import type { MemoryPressure } from "../../types/api";
import chat from "../chat/ChatPane.module.css";
import line from "./sessionBar.module.css";
import styles from "./StructuredPane.module.css";

export function MemoryBar({
  sessionKey,
  memory,
  known,
  onLimits,
}: {
  sessionKey: string;
  memory: MemoryPressure | null;
  /** The session has been read: only then does "no warning" mean it cleared. */
  known: boolean;
  onLimits: () => void;
}) {
  const t = useT();
  const { dismissed, dismiss, forget } = useBarDismissal(`memory:${sessionKey}`, 1);
  const high = memory?.level === "high";
  useEffect(() => {
    if (known && !high) forget();
  }, [known, high, forget]);
  if (!memory || (high && dismissed)) return null;
  const values = { used: gb(memory.working_set), max: gb(memory.max) };
  return (
    <div
      className={`${styles.banner} ${styles.memBanner} ${high ? `${styles.memHigh} ${line.row}` : styles.memCritical}`}
      role="status"
      data-testid="structured-memory"
      data-level={memory.level}
      data-scope={memory.scope ?? "session"}
    >
      <p>
        <b>{high ? t("structured.memory.high") : t("structured.memory.critical")}</b>{" "}
        <span className={high ? line.long : undefined}>{memorySentence(memory)}</span>
        {high && (
          <span className={line.short} aria-hidden="true">
            {isShared(memory) ? t("structured.memory.shortShared", values) : t("structured.memory.short", values)}
          </span>
        )}
      </p>
      {ownLimitHelps(memory) && (
        <button type="button" className={`${chat.ghost} ${styles.inline} ${high ? line.action : ""}`} onClick={onLimits}>
          <span className={high ? line.long : undefined}>{t("structured.memory.resourceLimits")}</span>
          {high && (
            <span className={line.short} aria-hidden="true">
              {t("structured.memory.limits")}
            </span>
          )}
        </button>
      )}
      {high && (
        <button
          type="button"
          className={line.close}
          onClick={dismiss}
          aria-label={t("structured.memory.hide")}
          title={t("structured.memory.hide")}
          data-testid="structured-memory-hide"
        >
          <X size={16} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
