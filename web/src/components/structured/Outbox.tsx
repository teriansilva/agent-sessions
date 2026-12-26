import { Paperclip, X } from "lucide-react";
import { useBrand } from "../../app/brand";
import { t as tr } from "../../lib/i18n/runtime";
import { said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { MessageFoot, Receipt } from "../chat/Receipt";
import { outboxReceipt } from "../chat/receipt";
import chat from "../chat/ChatPane.module.css";
import compose from "../terminal/Compose.module.css";
import styles from "./Outbox.module.css";
import { ARRIVE_CLASS } from "./arrivals";
import { leavingNote, type OutboxEntry, type Remedy } from "./outbox";

/** Why BattleLab could not write the session's record (#1733), from the server's closed error
 *  class in its refusal; fixed words, never the server's text. */
function unwritableCause(kept: Said | undefined): { label: string; sentence: string } {
  // Only the server's own words carry its error class; a kept message of ours never does.
  const reason = typeof kept === "string" ? kept : undefined;
  if (reason && /\(disk full\)/.test(reason)) {
    return { label: tr("structuredQueue.unwritable.diskFull"), sentence: tr("structuredQueue.unwritable.diskFullSentence") };
  }
  if (reason && /\(I\/O error\)/.test(reason)) {
    return { label: tr("structuredQueue.unwritable.ioError"), sentence: tr("structuredQueue.unwritable.ioErrorSentence") };
  }
  return {
    label: tr("structuredQueue.unwritable.notWritable"),
    sentence: tr("structuredQueue.unwritable.notWritableSentence"),
  };
}

/** The action a refusal names (#1725), inline: the notice keeps its reason and gains its one way
 *  on. One that ends a job says so before it is pressed. The refusal stays a state in grey (nothing
 *  failed yet); a remedy that ends work is outlined in danger, and it asks first. */
function RemedyPanel({ entry, warning, onRemedy }: {
  entry: OutboxEntry;
  warning: string | null;
  onRemedy: (id: string, remedy: Remedy) => void;
}) {
  const t = useT();
  const brand = useBrand();
  const remedy = entry.remedy!;
  const stops = remedy !== "retry";
  const REMEDY_LABEL: Record<Remedy, string> = {
    retry: t("structuredQueue.remedy.retry"),
    stop_resume: t("structuredQueue.remedy.stopResume"),
    resume_with_attachments: t("structuredQueue.remedy.resumeWithAttachments"),
  };
  return (
    <section className={styles.remedy} role="group" aria-label={t("structuredQueue.remedy.aria")}
      data-testid="structured-remedy" data-remedy={remedy}>
      <p className={styles.remedyTag}>
        <span className={styles.idleLed} aria-hidden="true" />
        {entry.phase === "refused" ? t("structuredQueue.remedy.refused") : t("structuredQueue.remedy.unknown")}
      </p>
      <p className={styles.remedyReason} data-testid="structured-pending-state">
        {entry.phase === "refused"
          ? t("structuredQueue.outbox.notSentReason", { reason: entry.reason != null ? said(t, entry.reason) : t("structuredQueue.outbox.refusedFallback") })
          : t("structuredQueue.outbox.mayNotHaveReached", { product: brand.name })}
      </p>
      {stops && warning && (
        <p className={styles.remedyWarning} data-testid="structured-remedy-warning">
          <span className={styles.warnLed} aria-hidden="true" />
          {warning}
        </p>
      )}
      <button type="button" className={stops ? styles.remedyStop : styles.primary}
        data-testid="structured-remedy-action"
        title={stops
          ? t("structuredQueue.remedy.stopsTitle")
          : t("structuredQueue.outbox.retryTitle", { product: brand.name })}
        onClick={() => onRemedy(entry.request.id, remedy)}>
        {REMEDY_LABEL[remedy]}
      </button>
    </section>
  );
}

/** The pending block (#1465): sent messages the conversation does not show yet, after its turns,
 *  in every API client (structured and HTTP chat alike). Each says where it stands and offers only
 *  what is safe for that state: a waiting message can be removed; a refused one edited or
 *  discarded; an unknown one only retried under its own id or discarded (an edited resend could
 *  deliver both).
 *
 *  A message refused because BattleLab could not write the session's record (#1733) is a KNOWN
 *  refusal — nothing was claimed — and shows the fallback panel instead: the draft stays here
 *  (never moved or dropped), Send again goes out as a NEW send once there is space, and Hand off
 *  is offered second, since it must write a new session too and may fail the same way. */
export function OutboxBlock({
  entries,
  agent,
  headHold,
  editBlocked,
  onRetry,
  onEdit,
  onDrop,
  onSendAgain,
  onHandOff,
  onRemedy,
  remedyWarning = null,
  arrive = false,
}: {
  entries: readonly OutboxEntry[];
  agent: string;
  /** Why the waiting head is not going out yet, or null when it goes next. */
  headHold: string | null;
  /** The composer holds a message: Edit would replace it. */
  editBlocked: boolean;
  onRetry: (id: string) => void;
  onEdit: (id: string) => void;
  onDrop: (id: string) => void;
  /** #1733: send a refused-unwritable message again as a NEW operation. Without it (a client
   *  whose refusals are all ordinary), such an entry reads as any other refusal. */
  onSendAgain?: (id: string) => void;
  /** #1733: open Hand off for this session; its own dialog reports a failure. */
  onHandOff?: (trigger: HTMLElement) => void;
  /** #1725: the action a refusal names. Without it (a client whose refusals name none) an entry
   *  reads as any other refusal. */
  onRemedy?: (id: string, remedy: Remedy) => void;
  /** #1725: what a Stop would end right now, said before the button that does it. */
  remedyWarning?: string | null;
  /** Each entry enters with the arrival motion (#1727): the operator's own message arrives here,
   *  at Send, and the turn that later replaces it does not arrive a second time. */
  arrive?: boolean;
}) {
  const t = useT();
  const brand = useBrand();
  if (entries.length === 0) return null;
  const note = leavingNote(entries, headHold !== null);
  return (
    <section className={styles.outbox} aria-label={t("structuredQueue.outbox.aria")} data-testid="structured-outbox">
      {entries.map((e, i) => {
        const { id, text, attachments } = e.request;
        if (e.phase === "refused" && e.unwritable && onSendAgain) {
          const cause = unwritableCause(e.reason);
          return (
            <div key={id} className={arrive ? `${styles.pending} ${ARRIVE_CLASS}` : styles.pending}
              data-testid="structured-pending" data-phase={e.phase} data-unwritable=""
              data-operation={id}>
              <div className={`${chat.turn} ${chat.user}`}>
                <div className={chat.who}>{t("structured.author.you")}</div>
                {!!text && <div className={`${chat.txt} ${styles.text} ${styles.failedText}`}>{text}</div>}
              </div>
              <p className={`${styles.state} ${styles.refused}`} data-testid="structured-pending-state">
                {t("structuredQueue.unwritable.state", { cause: cause.label })}
              </p>
              <section className={styles.unwritable} role="region"
                aria-label={t("structuredQueue.unwritable.aria")} data-testid="structured-unwritable">
                <div className={styles.unwritableTitle}>
                  <span aria-hidden="true">■ </span>{t("structuredQueue.unwritable.title", { product: brand.name })}
                </div>
                <p className={styles.unwritableText}>
                  {t("structuredQueue.unwritable.text", { sentence: cause.sentence })}
                </p>
                <div className={styles.draft} data-testid="structured-unwritable-draft"
                  aria-label={t("structuredQueue.unwritable.draftAria")}>
                  {attachments.length > 0 && (
                    <div className={styles.files}>
                      {attachments.map((a) => (
                        <span key={a.stored} className={`${compose.pill} ${styles.file}`} title={a.name}>
                          <Paperclip size={14} aria-hidden />
                          <span className={compose.pn}>{a.name}</span>
                        </span>
                      ))}
                    </div>
                  )}
                  {text}
                </div>
                <div className={styles.unwritableActions}>
                  <button type="button" className={styles.primary} onClick={() => onSendAgain(id)}
                    title={t("structuredQueue.unwritable.sendAgainTitle")}>
                    {t("structuredQueue.unwritable.sendAgain")}
                  </button>
                  {onHandOff && (
                    <button type="button" className={styles.action}
                      onClick={(ev) => onHandOff(ev.currentTarget)}
                      title={t("structuredQueue.unwritable.handOffTitle")}>
                      {t("structuredQueue.unwritable.handOff")}
                    </button>
                  )}
                  <button type="button" className={styles.action} onClick={() => onDrop(id)}>
                    {t("structuredQueue.outbox.discard")}
                  </button>
                </div>
              </section>
            </div>
          );
        }
        // The head's hold and every failure are said in words; anything else is the symbol's (#2866).
        const held = e.phase === "waiting" && i === 0 ? headHold : null;
        const label =
          e.phase === "sending"
            ? e.recorded
              ? t("structured.receipt.sent")
              : t("structuredQueue.outbox.sending", { product: brand.name })
            : e.phase === "waiting"
              ? held ? undefined : (i === 0 ? t("structuredQueue.outbox.goesNext") : t("structuredQueue.outbox.goesAfter"))
              : undefined; // refused or unknown: said in words below
        const failed = e.phase === "refused" || e.phase === "unknown";
        return (
          <div key={id} className={arrive ? `${styles.pending} ${ARRIVE_CLASS}` : styles.pending}
            data-testid="structured-pending" data-phase={e.phase}
            data-operation={id}>
            <div className={`${chat.turn} ${chat.user}`}>
              <div className={chat.who}>{t("structured.author.you")}</div>
              {attachments.length > 0 && (
                <div className={styles.files}>
                  {attachments.map((a) => (
                    <span key={a.stored} className={`${compose.pill} ${styles.file}`} title={a.name}
                      data-testid="structured-pending-attachment">
                      <Paperclip size={14} aria-hidden />
                      <span className={compose.pn}>{a.name}</span>
                    </span>
                  ))}
                </div>
              )}
              {!!text && <div className={`${chat.txt} ${styles.text}`}>{text}</div>}
              {!failed && (
                <MessageFoot>
                  {held && <span className={styles.held}>{held}</span>}
                  {e.phase === "waiting" && (
                    <button type="button" className={styles.remove} onClick={() => onDrop(id)}
                      aria-label={t("structuredQueue.outbox.removeAria")} title={t("structuredQueue.outbox.remove")}>
                      <X size={14} aria-hidden />
                    </button>
                  )}
                  <Receipt state={outboxReceipt(e)} label={label} live testId="structured-pending-state" />
                </MessageFoot>
              )}
            </div>
            {e.remedy && onRemedy && (e.phase === "refused" || e.phase === "unknown") ? (
              <RemedyPanel entry={e} warning={remedyWarning} onRemedy={onRemedy} />
            ) : (
              failed && <p className={`${styles.state} ${styles.failedLine} ${e.phase === "refused" ? styles.refused : styles.unknown}`}
                data-testid="structured-pending-state">
                <Receipt state={outboxReceipt(e)} />
                <span>
                  {e.phase === "refused"
                    ? t("structuredQueue.outbox.notSentReason", { reason: e.reason != null ? said(t, e.reason) : t("structuredQueue.outbox.refusedFallback") })
                    : t("structuredQueue.outbox.mayNotHaveReached", { product: brand.name })}
                </span>
              </p>
            )}
            {failed && (
              <div className={styles.actions}>
                {e.phase === "unknown" && e.remedy !== "retry" && (
                  <button type="button" className={styles.primary} onClick={() => onRetry(id)}
                    title={t("structuredQueue.outbox.retryTitle", { product: brand.name })}>
                    {t("structuredQueue.outbox.retry")}
                  </button>
                )}
                {e.phase === "refused" && (
                  <button type="button" className={styles.action} disabled={editBlocked}
                    title={editBlocked ? t("structuredQueue.outbox.editBlocked") : t("structuredQueue.outbox.editTitle", { agent })}
                    onClick={() => onEdit(id)}>
                    {t("structuredQueue.outbox.edit")}
                  </button>
                )}
                <button type="button" className={styles.action} onClick={() => onDrop(id)}>
                  {e.phase === "unknown"
                    ? t("structuredQueue.outbox.discardMayArrive")
                    : t("structuredQueue.outbox.discard")}
                </button>
              </div>
            )}
          </div>
        );
      })}
      {note && (
        <p className={styles.note} data-testid="structured-outbox-note">
          {note}
        </p>
      )}
    </section>
  );
}
