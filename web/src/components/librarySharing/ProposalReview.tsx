import {
  Check,
  History,
  ShieldAlert,
  ShieldCheck,
  Undo2,
  X,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, api } from "../../lib/api";
import { shortDate, shortTime } from "../../lib/federation";
import {
  kindLabel,
  shortRev,
  type Proposal,
  type ProposalReviewData,
} from "../../lib/librarySharing";
import dlg from "../HudDialog.module.css";
import { PeerBadge } from "../federation/PeerBadge";
import { useAnswerFence } from "../federation/useAnswerFence";
import { useFocusContainment } from "../pulse/useModalDrawer";
import styles from "../federation/SharePeer.module.css";
import { DiffPane } from "./DiffPane";
import own from "./librarySharing.module.css";
import { diffCounts, proposalRefusal } from "./reviewText";

function message(e: unknown, fallback: string): string {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

/** **Review proposed change** (#2128 P3, board 4): a change a peer with Edit access proposed to
 *  one of this instance's items, before anything here changes.
 *
 *  It shows the revision the change was made against beside the item's current one, this
 *  instance's own re-scan of the proposed files, the diff against the current item, and who an
 *  accepted change reaches. A proposal made against an older revision reads *Changed since they
 *  wrote this* and one whose share ended reads *Withdrawn*; Accept is off for both. The server
 *  checks everything again at accept (compare-and-swap against the base revision, the share
 *  still live at Edit, the peer still trusted): a refused accept writes nothing and says so. */
export function ProposalReview({
  proposal,
  onClose,
  onSettled,
  returnFocusTo,
}: {
  proposal: Proposal;
  onClose: () => void;
  /** After an accept or a reject (applied, turned down, or refused): the caller re-reads. */
  onSettled: () => void;
  returnFocusTo?: HTMLElement | null;
}) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [data, setData] = useState<ProposalReviewData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [busy, setBusy] = useState<"accept" | "reject" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [settled, setSettled] = useState<string | null>(null);
  const ticket = useAnswerFence(`${proposal.peer_id}/${proposal.operation_id}`);

  const load = useCallback(() => {
    const now = ticket();
    return api.libraryProposal(proposal.peer_id, proposal.operation_id).then(
      (d) => {
        if (!now()) return;
        setData(d);
        setCurrent((prev) => prev ?? d.files[0]?.path ?? null);
      },
      (e: unknown) => {
        if (now())
          setLoadError(message(e, "Couldn’t read the proposed change."));
      },
    );
  }, [proposal.peer_id, proposal.operation_id, ticket]);
  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);
  useFocusContainment({ active: true, panelRef: dialogRef });
  useEffect(() => () => returnFocusTo?.focus?.(), [returnFocusTo]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, busy]);

  const peer = proposal.peer_name;
  const accept = async () => {
    if (busy || settled) return;
    const now = ticket();
    setBusy("accept");
    setError(null);
    try {
      await api.acceptLibraryProposal(proposal.peer_id, proposal.operation_id);
      if (now())
        setSettled(
          `Accepted. Your ${kindLabel(proposal.kind).toLowerCase()} holds ${peer}’s change now.`,
        );
      onSettled();
    } catch (e) {
      if (now()) {
        setError(proposalRefusal(e));
        void load();
      }
      onSettled();
    } finally {
      if (now()) setBusy(null);
    }
  };

  const reject = async () => {
    if (busy || settled) return;
    const now = ticket();
    setBusy("reject");
    setError(null);
    try {
      await api.rejectLibraryProposal(proposal.peer_id, proposal.operation_id);
      if (now())
        setSettled(`Turned down. ${peer} is told no; nothing changed here.`);
      onSettled();
    } catch (e) {
      if (now())
        setError(
          `Nothing changed: ${message(e, "the change couldn’t be turned down")}`,
        );
      onSettled();
    } finally {
      if (now()) setBusy(null);
    }
  };

  const state = data?.state ?? proposal.state;
  const waiting = state === "pending";
  // Made against a revision this item has left: settled as stale by the server's read, or
  // still pending in a list read before that.
  const stale =
    state === "stale" || (waiting && (data?.stale ?? proposal.stale));
  const scan = data?.scan ?? null;
  const scanHit = scan !== null && scan.ok === false;
  const files = data?.files ?? [];
  const shown = files.find((f) => f.path === current) ?? files[0];
  const canAccept =
    waiting && !stale && !scanHit && data !== null && busy === null && !settled;
  const titleId = "library-proposal-title";
  const when = data?.received_at ?? proposal.received_at;
  const others = (data?.shared_with ?? []).filter((n) => n !== peer);
  const reach = data?.shared_with.length
    ? `everyone this ${kindLabel(proposal.kind).toLowerCase()} is shared with (${data.shared_with.join(", ")})`
    : `everyone this ${kindLabel(proposal.kind).toLowerCase()} is shared with`;

  return createPortal(
    <div className={dlg.backdrop} onMouseDown={() => !busy && onClose()}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-busy={busy === "accept" || undefined}
        className={`${dlg.dialog} ${dlg.pinned} ${own.review}`}
        data-testid="library-proposal"
        data-state={stale ? "stale" : state}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className={dlg.head}>
          <h2 id={titleId} className={dlg.tag}>
            Review proposed change
          </h2>
          <button
            ref={closeRef}
            type="button"
            className={`${dlg.close} ${styles.close}`}
            aria-label="Close"
            disabled={busy !== null}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <p className={`${dlg.from} ${styles.from}`}>
          <span className={dlg.fromLabel}>
            {kindLabel(proposal.kind).toUpperCase()}
          </span>
          <span className={dlg.fromTitle}>{proposal.title || proposal.id}</span>
          <span className={own.sharedBy}>proposed by</span>
          <PeerBadge name={peer} />
          <span className={own.useTag}>edit</span>
          <span className={own.muted}>
            {shortDate(when)} {shortTime(when)}
          </span>
        </p>
        <div
          className={`${dlg.sheetBody} ${styles.body}`}
          data-testid="library-proposal-body"
        >
          {loadError && (
            <p className={dlg.error} role="alert">
              {loadError}
            </p>
          )}
          {!data && !loadError && (
            <p className={dlg.muted} role="status">
              Reading the proposed change…
            </p>
          )}
          {data && (
            <>
              <div className={own.metaRow} data-testid="library-proposal-meta">
                <span>
                  Based on <b>{shortRev(data.base_revision)}</b>
                </span>
                <span>
                  Yours is <b>{shortRev(data.current_revision)}</b>
                </span>
                {scan &&
                  (scan.ok ? (
                    <span
                      className={own.verified}
                      data-testid="library-proposal-scan"
                    >
                      <ShieldCheck size={13} aria-hidden />
                      Checked for your stored secrets: none found
                    </span>
                  ) : (
                    <span
                      className={`${own.verified} ${own.need}`}
                      data-testid="library-proposal-scan"
                    >
                      <ShieldAlert size={13} aria-hidden />
                      {scan.code === "unavailable"
                        ? "The secret check can’t run"
                        : "Holds a secret"}
                    </span>
                  ))}
              </div>
              {waiting && !stale && !scanHit && (
                <p className={styles.help} data-testid="library-proposal-fresh">
                  <Check size={13} aria-hidden /> Made against your current
                  revision, so it applies as it is. This is text your agents
                  follow: read it as you would a prompt.
                </p>
              )}
              {stale && (
                <div
                  className={own.warnBox}
                  role="status"
                  data-testid="library-proposal-stale"
                >
                  <span className={own.warnHead}>
                    <History size={13} aria-hidden /> Changed since they wrote
                    this — ask them to refresh
                  </span>
                  Your {proposal.title || proposal.id} is at{" "}
                  {shortRev(data.current_revision)} now, and this change was
                  made against {shortRev(data.base_revision)}. Nothing was
                  written. {peer} sees it as stale and can send it again on top
                  of {shortRev(data.current_revision)}.
                </div>
              )}
              {state === "withdrawn" && (
                <div
                  className={own.neutralBox}
                  role="status"
                  data-testid="library-proposal-withdrawn"
                >
                  <span className={own.neutralHead}>
                    <Undo2 size={12} aria-hidden /> Withdrawn: {peer} no longer
                    has edit access
                  </span>
                  {data.detail
                    ? `${data.detail[0].toUpperCase()}${data.detail.slice(1)}. `
                    : ""}
                  Nothing was written.
                </div>
              )}
              {scanHit && scan && !scan.ok && (
                <p
                  className={dlg.error}
                  role="alert"
                  data-testid="library-proposal-scan-hit"
                >
                  {scan.detail}
                </p>
              )}
              {!waiting && state !== "withdrawn" && state !== "stale" && (
                <p
                  className={styles.help}
                  data-testid="library-proposal-decided"
                >
                  {state === "applied"
                    ? "Accepted: your item holds this change."
                    : state === "rejected"
                      ? "Turned down: nothing changed here."
                      : state === "refused"
                        ? `Refused: ${data.detail ?? "it couldn’t be taken"}.`
                        : state === "applying"
                          ? "Being applied…"
                          : ""}
                </p>
              )}
              {files.length > 0 && (
                <div className={files.length > 1 ? own.revgrid : undefined}>
                  {files.length > 1 && (
                    <ul className={own.files} aria-label="Changed files">
                      {files.map((f) => {
                        const c = diffCounts(f);
                        return (
                          <li key={f.path}>
                            <button
                              type="button"
                              className={own.fileopt}
                              aria-current={
                                shown?.path === f.path ? "true" : undefined
                              }
                              data-testid="library-proposal-file"
                              onClick={() => setCurrent(f.path)}
                            >
                              <span className={own.fo1}>{f.path}</span>
                              <span className={own.fo2}>
                                {f.change} ·{" "}
                                <span className={own.add}>+{c.add}</span>{" "}
                                <span className={own.del}>−{c.del}</span>
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {shown && (
                    <DiffPane
                      testId="library-proposal-diff"
                      file={shown}
                      head={
                        <>
                          <b>
                            {proposal.id} / {shown.path}
                          </b>
                          <span>
                            {shortRev(data.current_revision)} → proposed ·{" "}
                            <span className={own.add}>
                              +{diffCounts(shown).add}
                            </span>{" "}
                            <span className={own.del}>
                              −{diffCounts(shown).del}
                            </span>
                          </span>
                        </>
                      }
                    />
                  )}
                </div>
              )}
              {waiting && !stale && (
                <p className={styles.help} data-testid="library-proposal-reach">
                  Accepting saves it here and sends it to {reach}.
                  {others.length > 0 || data.shared_with.length > 0
                    ? " Each of them reviews it, unless they chose automatic updates."
                    : ""}
                </p>
              )}
            </>
          )}
          {error && (
            <p
              className={dlg.error}
              role="alert"
              data-testid="library-proposal-error"
            >
              {error}
            </p>
          )}
          {settled && (
            <p
              className={styles.done}
              role="status"
              data-testid="library-proposal-done"
            >
              {settled}
            </p>
          )}
        </div>
        <div className={`${dlg.actions} ${styles.actions}`}>
          {settled ? (
            <button type="button" className={dlg.go} onClick={onClose}>
              Done
            </button>
          ) : (
            <>
              {waiting && !stale && (
                <span className={own.actionNote}>
                  Reject tells {peer} no. Nothing changes here.
                </span>
              )}
              {waiting && !stale ? (
                <button
                  type="button"
                  className={dlg.cancel}
                  disabled={!data || busy !== null}
                  data-testid="library-proposal-reject"
                  onClick={() => void reject()}
                >
                  {busy === "reject" ? "Turning down…" : "Reject"}
                </button>
              ) : (
                <button
                  type="button"
                  className={dlg.cancel}
                  disabled={busy !== null}
                  onClick={onClose}
                >
                  Close
                </button>
              )}
              <button
                type="button"
                className={dlg.go}
                disabled={!canAccept}
                data-testid="library-proposal-accept"
                onClick={() => void accept()}
              >
                {busy === "accept" ? (
                  "Applying…"
                ) : (
                  <>
                    <Check size={14} aria-hidden /> Accept change
                  </>
                )}
              </button>
            </>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
