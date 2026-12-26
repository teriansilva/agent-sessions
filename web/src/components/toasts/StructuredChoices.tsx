/** A decision toast's choices for an API session, own or a room's bot (#2668 P4).
 *
 *  The same decision as the session card's: the session's own snapshot says what is pending, and
 *  the card's `structuredDecide` sends it (CSRF, Origin, turn + request id). Controls appear only
 *  once the snapshot confirms the request is open; an unreadable snapshot leaves Open › alone.
 *  **Never offered here:** "Approve always" grants and "stop the turn"; those are decided in the
 *  session, with the full card. Nothing is ever sent again on its own: an outcome the server
 *  didn't confirm reads "Outcome unknown — Open to check". **Done** needs the receipt to say the
 *  decision was handed to the agent (`handoff: "sent"`); a 200 whose receipt says `uncertain`, or
 *  anything else, is an unknown outcome, never a success. */
import { useEffect, useState } from "react";

import { engineName } from "../../app/engineRoster";
import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { refreshNotifications } from "../pulse/notificationsStore";
import {
  choiceLabel,
  isQuestion,
  questionAnswerMode,
  requestQuestions,
  requestSummary,
  requestTitle,
} from "../structured/structuredView";
import type { StructuredRequest } from "../../types/api";
import styles from "./ToastHost.module.css";

type Read = { phase: "loading" } | { phase: "open"; req: StructuredRequest } | { phase: "gone" } | { phase: "unreadable" };
export type Outcome =
  | { phase: "sending" }
  | { phase: "done" }
  | { phase: "answered" }
  /** The server's reason, or this UI's own words kept to render in the language shown. */
  | { phase: "refused"; text: Said }
  /** The decision went out but its delivery is unconfirmed. `decisionId` is the id it was claimed
   *  under, kept so the session can be checked against it; it is never sent again. */
  | { phase: "unknown"; decisionId?: string };

/** Whether a decision receipt says the agent was handed the decision. Only `"sent"` does. */
function handedOver(receipt: unknown): boolean {
  return !!receipt && typeof receipt === "object" && (receipt as { handoff?: unknown }).handoff === "sent";
}

/** The choices a toast may give: one-shot ones only. */
const TOAST_CHOICES = ["approve", "reject"];

/** One option per button: a single, single-select question the session can take back exactly. */
function oneQuestion(req: StructuredRequest) {
  if (questionAnswerMode(req) !== "exact") return null;
  const qs = requestQuestions(req);
  if (!qs || qs.length !== 1 || qs[0].multi || !qs[0].options.length) return null;
  return qs[0];
}

export function StructuredChoices({
  sessionKey,
  engine,
  onOutcome,
}: {
  sessionKey: string;
  engine: string;
  /** Every change of what this toast's decision came to; the host times retirement from it. */
  onOutcome: (o: Outcome | "gone") => void;
}) {
  const t = useT();
  const [read, setRead] = useState<Read>({ phase: "loading" });
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    api.structuredSnapshot(sessionKey, ctl.signal).then(
      (snap) => {
        const pending = snap.pending_requests ?? [];
        const req = pending[pending.length - 1];
        setRead(req ? { phase: "open", req } : { phase: "gone" });
        if (!req) onOutcome("gone");
      },
      () => {
        if (!ctl.signal.aborted) setRead({ phase: "unreadable" });
      },
    );
    return () => ctl.abort();
    // The toast reads its session once; a withdrawn request retires it through the bell row.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey]);

  const put = (o: Outcome) => {
    setOutcome(o);
    onOutcome(o);
  };

  const decide = async (req: StructuredRequest, decision: string, answers?: { selected: string[] }[]) => {
    if (outcome) return; // one decision per toast; never a second send
    put({ phase: "sending" });
    const decisionId = crypto.randomUUID();
    try {
      const receipt = await api.structuredDecide(sessionKey, {
        decision_id: decisionId,
        turn_id: req.turn_id,
        request_id: req.request_id,
        decision,
        ...(answers ? { answers } : {}),
      });
      put(handedOver(receipt) ? { phase: "done" } : { phase: "unknown", decisionId });
      void refreshNotifications();
    } catch (e) {
      if (!(e instanceof ApiError) || e.status >= 500) {
        put({ phase: "unknown", decisionId });
        return;
      }
      // Refused. "Already answered" only when the session says that request is no longer
      // pending; any other refusal shows its reason.
      let gone = false;
      if (e.status === 409) {
        try {
          const snap = await api.structuredSnapshot(sessionKey);
          gone = !(snap.pending_requests ?? []).some(
            (r) => r.request_id === req.request_id && r.turn_id === req.turn_id,
          );
        } catch {
          gone = false;
        }
      }
      put(gone ? { phase: "answered" } : { phase: "refused", text: e.message || keep("shell.toast.refusedFallback") });
      void refreshNotifications();
    }
  };

  if (read.phase === "gone" || outcome?.phase === "answered")
    return <p className={styles.outcome} data-testid="toast-outcome">{t("shell.toast.answered")}</p>;
  if (read.phase !== "open") return null;
  const req = read.req;
  const agent = engineName(engine);
  const summary = requestSummary(req);
  const question = isQuestion(req) ? oneQuestion(req) : null;
  const choices = isQuestion(req) ? [] : req.choices.filter((c) => TOAST_CHOICES.includes(c));
  const sending = outcome?.phase === "sending";

  return (
    <div className={styles.decision} data-testid="toast-decision">
      <p className={styles.what}>{requestTitle(req, agent)}</p>
      {question ? (
        <p className={styles.action}>{question.title}</p>
      ) : !isQuestion(req) ? (
        <pre className={styles.action} data-testid="toast-action">{summary.action}</pre>
      ) : null}
      {summary.folder && !isQuestion(req) && <p className={styles.folder}>{summary.folder}</p>}
      {req.risk?.level === "risky" && (
        <p className={styles.risk} data-testid="toast-risk">
          {req.risk.reasons?.length
            ? t("shell.toast.riskyWhy", { reasons: req.risk.reasons.join(", ") })
            : t("shell.toast.risky")}
        </p>
      )}
      {outcome?.phase === "done" && (
        <p className={styles.outcome} data-testid="toast-outcome">{t("shell.toast.done")}</p>
      )}
      {outcome?.phase === "refused" && (
        <p className={styles.outcome} data-testid="toast-outcome">{t("shell.toast.refused", { text: said(t, outcome.text) })}</p>
      )}
      {outcome?.phase === "unknown" && (
        <p className={styles.outcome} data-testid="toast-outcome">{t("shell.toast.unknown")}</p>
      )}
      {!outcome || sending ? (
        <div className={styles.choices}>
          {question
            ? question.options.map((o) => (
                <button
                  key={o.label}
                  type="button"
                  className={styles.ghost}
                  disabled={sending}
                  onClick={() => void decide(req, "answer", [{ selected: [o.label] }])}
                >
                  {o.label}
                </button>
              ))
            : choices.map((c) => (
                <button
                  key={c}
                  type="button"
                  className={c === "approve" ? styles.primary : styles.ghost}
                  disabled={sending}
                  data-testid={`toast-choice-${c}`}
                  onClick={() => void decide(req, c)}
                >
                  {choiceLabel(c, req)}
                </button>
              ))}
        </div>
      ) : null}
    </div>
  );
}
