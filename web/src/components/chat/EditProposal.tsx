import { useRef, useState } from "react";
import { api } from "../../lib/api";
import { t as tr } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { ChatProposal } from "../../types/api";
import styles from "./EditProposal.module.css";

// Getters, so each label reads the language active when it is shown (#2614).
const LABELS: Record<ChatProposal["status"], string> = {
  get awaiting_approval() { return tr("chat.proposal.awaiting"); },
  get deciding() { return tr("chat.proposal.deciding"); },
  get approved() { return tr("chat.proposal.approved"); },
  get rejected() { return tr("chat.proposal.rejected"); },
  get refused() { return tr("chat.proposal.refused"); },
  get interrupted() { return tr("chat.proposal.interrupted"); },
};

export function EditProposal({ sid, proposal, reload }: {
  sid: string; proposal: ChatProposal; reload: () => Promise<unknown>;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const heading = useRef<HTMLDivElement>(null);
  const waiting = proposal.status === "awaiting_approval";
  async function decide(decision: "approve" | "reject") {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.chatDecide(sid, proposal.turn_id, proposal.id, decision);
      await reload();
      heading.current?.focus();
    } catch {
      // A lost response is ambiguous. Reload the authoritative decision; the same proposal id
      // makes a deliberate retry safe, but never automatically replay a request.
      try { await reload(); } catch {
        setError(keep("chat.proposal.unconfirmed"));
      }
    } finally {
      setBusy(false);
    }
  }
  return <section className={styles.proposal} data-testid="chat-proposal" aria-label={t("chat.proposal.label", { path: proposal.path })}>
    <div className={styles.head} ref={heading} tabIndex={-1}>
      <div className={styles.status} role="status">{LABELS[proposal.status]}</div>
      <h3>{waiting ? t("chat.proposal.reviewHeading") : t("chat.proposal.heading")}</h3>
      <code className={styles.path}>{proposal.path}</code>
      {proposal.decided_by && <p className={styles.note}>{t("chat.proposal.decidedBy", { name: proposal.decided_by })}</p>}
    </div>
    {proposal.reason && <p className={styles.reason}>{proposal.reason}{waiting && ` · ${t("chat.proposal.rejectHint")}`}</p>}
    {proposal.diff && <pre className={styles.diff} aria-label={t("chat.proposal.diffLabel")}>{proposal.diff.split("\n").map((line, i) =>
      <span key={i} className={line.startsWith("+") ? styles.add : line.startsWith("-") ? styles.del : undefined}>{line}{"\n"}</span>,
    )}</pre>}
    {waiting && <div className={styles.actions}>
      <p>{t("chat.proposal.approveNote")}</p>
      <button type="button" disabled={busy} onClick={() => void decide("reject")}>{t("chat.proposal.reject")}</button>
      <button type="button" className={styles.primary} disabled={busy || !proposal.can_approve} onClick={() => void decide("approve")}>{t("chat.proposal.approve")}</button>
    </div>}
    {error && <p className={styles.reason} role="alert">{said(t, error)}</p>}
  </section>;
}
