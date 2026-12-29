/** A decision toast's choices for a session a paired instance shares with this one (#2668 P4).
 *
 *  The receiving pane's own flow, not a new one: the owner's mirrored snapshot says what is
 *  pending (`federationRemoteSnapshot`), `decisionCard` + `mayGive` say what this instance may
 *  give (only at the `send` level, only the owner's one-time choices, never "always"), and the
 *  answer goes with the snapshot's `offer` and a fresh `client_key` (`federationRemoteDecide`).
 *  Its outcome is read by `decisionAnswered` / `decisionFailed`. **Nothing is ever sent again:**
 *  an answer that was not confirmed reads "Outcome unknown — Open to check", and the pane, which
 *  reconciles it from the owner's snapshot, is one click away. A share whose level isn't known
 *  here (the list not read yet) gets no controls: fail closed. */
import { useEffect, useState } from "react";

import { useRemoteShares } from "../../app/remoteShares";
import { ApiError, api } from "../../lib/api";
import { keep, said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import {
  type DecisionOutcome,
  type RemoteRequest,
  cleanRequests,
  decisionAnswered,
  decisionCard,
  decisionFailed,
  mayGive,
  saidOf,
} from "../../lib/federationTogether";
import { refreshNotifications } from "../pulse/notificationsStore";
import type { Outcome } from "./StructuredChoices";
import styles from "./ToastHost.module.css";

type Read = { phase: "loading" } | { phase: "open"; req: RemoteRequest } | { phase: "gone" } | { phase: "unreadable" };

const statusOf = (e: unknown) => (e instanceof ApiError ? e.status : 0);
const codeOf = (e: unknown) =>
  e instanceof ApiError ? (e.record as { code?: unknown } | null | undefined)?.code : undefined;

/** What the toast says about the owner's answer. A refusal is kept as its message, so a toast
 *  still showing it reads in the language active then. */
function toOutcome(o: DecisionOutcome): Outcome {
  if (o.kind === "accepted") return { phase: "done" };
  if (o.kind === "lost") return { phase: "answered" };
  if (o.kind === "unconfirmed") return { phase: "unknown" };
  if (o.kind === "no_grant") return { phase: "refused", text: keep("shell.toast.peer.noGrant") };
  if (o.kind === "offline") return { phase: "refused", text: keep("shell.toast.peer.offline") };
  return { phase: "refused", text: saidOf(o) };
}

export function PeerChoices({
  peerId,
  grantId,
  onOutcome,
}: {
  peerId: string;
  grantId: string;
  onOutcome: (o: Outcome | "gone") => void;
}) {
  const t = useT();
  const listed = useRemoteShares().find((r) => r.peer_id === peerId && r.grant_id === grantId) ?? null;
  const owner = listed?.peer_name || "the other instance";
  const [read, setRead] = useState<Read>({ phase: "loading" });
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    api.federationRemoteSnapshot(peerId, grantId, ctl.signal).then(
      (snap) => {
        const pending = cleanRequests(snap.pending_requests);
        const req = pending[pending.length - 1];
        setRead(req ? { phase: "open", req } : { phase: "gone" });
        if (!req) onOutcome("gone");
      },
      () => {
        if (!ctl.signal.aborted) setRead({ phase: "unreadable" });
      },
    );
    return () => ctl.abort();
    // The toast reads the share once; a withdrawn request retires it through the bell row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [peerId, grantId]);

  const put = (o: Outcome) => {
    setOutcome(o);
    onOutcome(o);
  };

  const answer = async (req: RemoteRequest, choice: string, options: number[][] | null) => {
    if (outcome || req.offer === null) return; // one answer per toast; never a second send
    if (!mayGive(decisionCard(req, listed?.level ?? null, owner), choice)) return;
    put({ phase: "sending" });
    let result: DecisionOutcome;
    try {
      const body = {
        request_id: req.request_id,
        offer: req.offer,
        choice,
        client_key: crypto.randomUUID(),
        ...(options ? { options } : {}),
      };
      result = decisionAnswered(await api.federationRemoteDecide(peerId, grantId, body), owner);
    } catch (e) {
      result = decisionFailed(statusOf(e), codeOf(e), owner);
    }
    put(toOutcome(result));
    void refreshNotifications();
  };

  if (read.phase === "gone" || outcome?.phase === "answered")
    return <p className={styles.outcome} data-testid="toast-outcome">{t("shell.toast.answered")}</p>;
  if (read.phase !== "open") return null;
  const req = read.req;
  const card = decisionCard(req, listed?.level ?? null, owner);
  const sending = outcome?.phase === "sending";
  const question = req.questions?.length === 1 && !req.questions[0].multi ? req.questions[0] : null;
  const buttons = req.questions ? [] : card.buttons.filter((b) => mayGive(card, b.choice));

  return (
    <div className={styles.decision} data-testid="toast-decision">
      <p className={styles.what}>{card.head}</p>
      {question ? (
        <p className={styles.action}>{question.question}</p>
      ) : !req.questions && req.summary ? (
        <pre className={styles.action} data-testid="toast-action">{req.summary}</pre>
      ) : null}
      {outcome?.phase === "done" && <p className={styles.outcome} data-testid="toast-outcome">{t("shell.toast.done")}</p>}
      {outcome?.phase === "refused" && (
        <p className={styles.outcome} data-testid="toast-outcome">{t("shell.toast.refused", { text: said(t, outcome.text) })}</p>
      )}
      {outcome?.phase === "unknown" && (
        <p className={styles.outcome} data-testid="toast-outcome">{t("shell.toast.unknown")}</p>
      )}
      {card.role === "answer" && (!outcome || sending) && (
        <div className={styles.choices}>
          {question && mayGive(card, "answer")
            ? question.options.map((label, i) => (
                <button
                  key={label}
                  type="button"
                  className={styles.ghost}
                  disabled={sending}
                  onClick={() => void answer(req, "answer", [[i]])}
                >
                  {label}
                </button>
              ))
            : buttons.map((b) => (
                <button
                  key={b.choice}
                  type="button"
                  className={b.tone === "primary" ? styles.primary : styles.ghost}
                  disabled={sending}
                  data-testid={`toast-choice-${b.choice}`}
                  onClick={() => void answer(req, b.choice, null)}
                >
                  {b.label}
                </button>
              ))}
        </div>
      )}
    </div>
  );
}
