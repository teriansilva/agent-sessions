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
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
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
import { diffCounts, proposalRefusalSaid } from "./reviewText";

function message(e: unknown, fallback: Said): Said {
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
  const t = useT();
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const [data, setData] = useState<ProposalReviewData | null>(null);
  const [loadError, setLoadError] = useState<Said | null>(null);
  const [current, setCurrent] = useState<string | null>(null);
  const [busy, setBusy] = useState<"accept" | "reject" | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [settled, setSettled] = useState<Said | null>(null);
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
          setLoadError(message(e, keep("librarySharing.proposal.loadFailed")));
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
          keep("librarySharing.proposal.accepted", { noun: kindLabel(proposal.kind).toLowerCase(), peer }),
        );
      onSettled();
    } catch (e) {
      if (now()) {
        setError(proposalRefusalSaid(e));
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
        setSettled(keep("librarySharing.proposal.turnedDown", { peer }));
      onSettled();
    } catch (e) {
      if (now())
        setError(
          keep("librarySharing.review.nothingChanged", {
            reason: message(e, keep("librarySharing.proposal.notTurnedDown")),
          }),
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
  const noun = kindLabel(proposal.kind).toLowerCase();
  const reach = data?.shared_with.length
    ? t("librarySharing.proposal.reachNamed", { noun, names: data.shared_with.join(", ") })
    : t("librarySharing.proposal.reach", { noun });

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
            {t("librarySharing.proposal.title")}
          </h2>
          <button
            ref={closeRef}
            type="button"
            className={`${dlg.close} ${styles.close}`}
            aria-label={t("librarySharing.common.close")}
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
          <span className={own.sharedBy}>{t("librarySharing.proposal.proposedBy")}</span>
          <PeerBadge name={peer} />
          <span className={own.useTag}>{t("librarySharing.common.edit")}</span>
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
              {said(t, loadError)}
            </p>
          )}
          {!data && !loadError && (
            <p className={dlg.muted} role="status">
              {t("librarySharing.proposal.reading")}
            </p>
          )}
          {data && (
            <>
              <div className={own.metaRow} data-testid="library-proposal-meta">
                <span>
                  {rich(t("librarySharing.proposal.basedOn", protect({ rev: shortRev(data.base_revision) })), [
                    (s) => <b>{s}</b>,
                  ])}
                </span>
                <span>
                  {rich(t("librarySharing.proposal.yours", protect({ rev: shortRev(data.current_revision) })), [
                    (s) => <b>{s}</b>,
                  ])}
                </span>
                {scan &&
                  (scan.ok ? (
                    <span
                      className={own.verified}
                      data-testid="library-proposal-scan"
                    >
                      <ShieldCheck size={13} aria-hidden />
                      {t("librarySharing.proposal.scanOk")}
                    </span>
                  ) : (
                    <span
                      className={`${own.verified} ${own.need}`}
                      data-testid="library-proposal-scan"
                    >
                      <ShieldAlert size={13} aria-hidden />
                      {scan.code === "unavailable"
                        ? t("librarySharing.proposal.scanUnavailable")
                        : t("librarySharing.proposal.scanHit")}
                    </span>
                  ))}
              </div>
              {waiting && !stale && !scanHit && (
                <p className={styles.help} data-testid="library-proposal-fresh">
                  <Check size={13} aria-hidden /> {t("librarySharing.proposal.fresh")}
                </p>
              )}
              {stale && (
                <div
                  className={own.warnBox}
                  role="status"
                  data-testid="library-proposal-stale"
                >
                  <span className={own.warnHead}>
                    <History size={13} aria-hidden /> {t("librarySharing.proposal.staleHead")}
                  </span>
                  {t("librarySharing.proposal.staleBody", {
                    title: proposal.title || proposal.id,
                    current: shortRev(data.current_revision),
                    base: shortRev(data.base_revision),
                    peer,
                  })}
                </div>
              )}
              {state === "withdrawn" && (
                <div
                  className={own.neutralBox}
                  role="status"
                  data-testid="library-proposal-withdrawn"
                >
                  <span className={own.neutralHead}>
                    <Undo2 size={12} aria-hidden /> {t("librarySharing.proposal.withdrawnHead", { peer })}
                  </span>
                  {data.detail
                    ? `${data.detail[0].toUpperCase()}${data.detail.slice(1)}. `
                    : ""}
                  {t("librarySharing.proposal.nothingWritten")}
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
                    ? t("librarySharing.proposal.decidedApplied")
                    : state === "rejected"
                      ? t("librarySharing.proposal.decidedRejected")
                      : state === "refused"
                        ? t("librarySharing.proposal.decidedRefused", {
                            detail: data.detail ?? t("librarySharing.proposal.refusedFallback"),
                          })
                        : state === "applying"
                          ? t("librarySharing.proposal.decidedApplying")
                          : ""}
                </p>
              )}
              {files.length > 0 && (
                <div className={files.length > 1 ? own.revgrid : undefined}>
                  {files.length > 1 && (
                    <ul className={own.files} aria-label={t("librarySharing.common.changedFiles")}>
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
                            {t("librarySharing.proposal.diffHead", { rev: shortRev(data.current_revision) })}{" "}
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
                  {reach}
                  {others.length > 0 || data.shared_with.length > 0
                    ? ` ${t("librarySharing.proposal.eachReviews")}`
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
              {said(t, error)}
            </p>
          )}
          {settled && (
            <p
              className={styles.done}
              role="status"
              data-testid="library-proposal-done"
            >
              {said(t, settled)}
            </p>
          )}
        </div>
        <div className={`${dlg.actions} ${styles.actions}`}>
          {settled ? (
            <button type="button" className={dlg.go} onClick={onClose}>
              {t("librarySharing.common.done")}
            </button>
          ) : (
            <>
              {waiting && !stale && (
                <span className={own.actionNote}>
                  {t("librarySharing.proposal.actionNote", { peer })}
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
                  {busy === "reject" ? t("librarySharing.common.turningDown") : t("librarySharing.common.reject")}
                </button>
              ) : (
                <button
                  type="button"
                  className={dlg.cancel}
                  disabled={busy !== null}
                  onClick={onClose}
                >
                  {t("librarySharing.common.close")}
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
                  t("librarySharing.common.applying")
                ) : (
                  <>
                    <Check size={14} aria-hidden /> {t("librarySharing.proposal.acceptChange")}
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
