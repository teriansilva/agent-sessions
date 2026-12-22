import { useState } from "react";
import { useBrand } from "../../app/brand";
import { useT } from "../../lib/i18n/useT";
import type { StructuredTurn } from "../../types/api";
import styles from "./NotSent.module.css";
import {
  type Attachment,
  canSendAgain,
  missingPictures,
  missingPrompt,
  type NotSentChoice,
  notSentText,
} from "./notSent";

/** The not-sent row under a queued message that was proven never sent (#1538): why, in the down
 *  status colour, then Send again and Discard. Send again checks that its pictures can still be
 *  read; a missing one is asked about, never dropped quietly. While its retry is on its way the
 *  row says so instead of offering the button; once the server holds the retry (or the operator
 *  discarded the offer on this device), the row is history: muted, without actions. */
export function NotSentRow({
  turn,
  choice,
  readOnly,
  probe,
  onSendAgain,
  onDiscard,
}: {
  turn: StructuredTurn;
  choice: NotSentChoice | null;
  readOnly: boolean;
  /** Reads one picture back; rejects with a `status` when it cannot. */
  probe: (stored: string) => Promise<unknown>;
  /** Resubmit the same words with these attachments, under a new operation id. */
  onSendAgain: (attachments: Attachment[]) => void;
  onDiscard: () => void;
}) {
  const t = useT();
  const brand = useBrand();
  const [checking, setChecking] = useState(false);
  const [missing, setMissing] = useState<Attachment[] | null>(null);
  const code = turn.not_sent?.code ?? "unexpected";
  const attachments = turn.attachments ?? [];
  const settled = choice === "again" || choice === "discarded";
  const offer = choice === null && !readOnly && canSendAgain(turn);
  const kept = missing ? attachments.filter((a) => !missing.some((m) => m.stored === a.stored)) : attachments;
  const nothingLeft = !turn.text && kept.length === 0;

  const sendAgain = async () => {
    if (checking) return;
    setChecking(true);
    try {
      const gone = await missingPictures(attachments, probe);
      if (gone.length > 0) setMissing(gone);
      else onSendAgain([...attachments]);
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className={styles.notSent} data-testid="structured-not-sent" data-code={code}
      data-settled={choice ?? undefined}>
      <p className={settled ? `${styles.line} ${styles.history}` : styles.line} role={settled ? undefined : "alert"}>
        <span className={settled ? `${styles.led} ${styles.ledOff}` : `${styles.led} ${styles.ledDown}`} aria-hidden="true" />
        <span className={styles.label}>{t("structuredQueue.notSent.label")}</span>{" "}
        <span className={styles.reason} data-testid="structured-not-sent-reason">{notSentText(code, brand.name)}</span>
        {choice === "again" && <span className={styles.after}>{" "}{t("structuredQueue.notSent.sentAgainBelow")}</span>}
      </p>
      {choice === "sending" && (
        <p className={styles.hint} role="status" data-testid="structured-not-sent-sending">{t("structuredQueue.notSent.sendingAgain")}</p>
      )}
      {choice === null && !readOnly && !offer && turn.text_truncated && (
        <p className={styles.hint}>{t("structuredQueue.notSent.tooLong")}</p>
      )}
      {offer && missing && (
        <div className={styles.prompt} role="group" aria-label={t("structuredQueue.notSent.missingAria")} data-testid="structured-not-sent-missing">
          <p className={styles.promptText}>{missingPrompt(missing.length, nothingLeft)}</p>
          <div className={styles.actions}>
            {!nothingLeft && (
              <button type="button" className={styles.primary} onClick={() => onSendAgain(kept)}>
                {t("structuredQueue.notSent.sendWithout", { count: missing.length })}
              </button>
            )}
            <button type="button" className={styles.action} onClick={() => setMissing(null)}>
              {t("structuredQueue.notSent.cancel")}
            </button>
          </div>
        </div>
      )}
      {offer && !missing && (
        <div className={styles.actions}>
          <button type="button" className={styles.primary} disabled={checking} onClick={() => void sendAgain()}
            title={t("structuredQueue.notSent.sendAgainTitle")}>
            {checking ? t("structuredQueue.notSent.checking") : t("structuredQueue.notSent.sendAgain")}
          </button>
          <button type="button" className={styles.action} onClick={onDiscard}>
            {t("structuredQueue.notSent.discard")}
          </button>
        </div>
      )}
    </div>
  );
}
