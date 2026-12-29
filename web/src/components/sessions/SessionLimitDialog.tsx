import { X } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { api } from "../../lib/api";
import { engineName, relTime } from "../../lib/format";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { listenSessionLimit } from "../../lib/sessionLimit";
import { settingsPath } from "../../routes/settingsTabs";
import type { RunningSessionRow, SessionCapacity } from "../../types/resources";
import dlg from "../HudDialog.module.css";
import { useModalDrawer } from "../pulse/useModalDrawer";
import styles from "./SessionLimitDialog.module.css";

/** The way out of a refused start (#1819): what runs, archive from here, or raise the limit.
 *  A mission holds its sessions, so they have no Archive (the route refuses it). */
export function SessionLimitDialog({
  onClose,
  onRetry,
}: {
  onClose: () => void;
  onRetry: (() => void) | null;
}) {
  const t = useT();
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  // What opened it: read on the first render, before `#root` goes inert and takes focus away.
  const openerRef = useRef(document.activeElement as HTMLElement | null);
  useModalDrawer({
    active: true,
    panelRef: dialogRef,
    initialFocusRef: dialogRef,
    triggerRef: openerRef,
    onClose,
  });
  const [data, setData] = useState<SessionCapacity | null>(null);
  const [failed, setFailed] = useState(false);
  const [archiving, setArchiving] = useState<string | null>(null);
  const [archived, setArchived] = useState<string | null>(null);
  const [error, setError] = useState<Said | null>(null);

  const [reload, setReload] = useState(0);
  const load = useCallback(() => setReload((n) => n + 1), []);
  useEffect(() => {
    let active = true;
    api
      .sessionCapacity()
      .then((next) => {
        if (!active) return;
        setData(next);
        setFailed(false);
      })
      .catch(() => {
        if (active) setFailed(true);
      });
    return () => {
      active = false;
    };
  }, [reload]);
  const archive = async (row: RunningSessionRow) => {
    setArchiving(row.id);
    setError(null);
    try {
      await api.archive(row.id);
      setArchived(row.title);
      load();
    } catch (e) {
      setError(e instanceof Error && e.message ? e.message : keep("sessions.limit.archiveFailed"));
    } finally {
      setArchiving(null);
    }
  };

  const unreadable = failed || (data !== null && !data.readable);
  const running = data?.running ?? null;
  const limit = data?.limit ?? null;
  const free = running !== null && limit !== null && running < limit;
  const rows = data?.sessions ?? [];
  const canArchive = rows.some((r) => !r.mission);
  const over = running !== null && limit !== null && running > limit;
  // Recovery never needs an archive: the limit is the operator's to raise.
  const raiseFirst = !free && !unreadable && (!canArchive || (over && data?.source === "recommended"));
  const toFree = running !== null && limit !== null ? running - limit + 1 : 0;

  return createPortal(
    <div className={dlg.backdrop}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={dlg.dialog}
        data-testid="session-limit-dialog"
      >
        <div className={dlg.head}>
          <span id={titleId} className={dlg.tag}>
            {free ? t("sessions.limit.slotFree") : t("sessions.limit.reached")}
          </span>
          <button
            type="button"
            className={dlg.close}
            onClick={onClose}
            aria-label={t("sessions.limit.close")}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <div className={styles.body}>
          {running !== null && limit !== null && (
            <p className={styles.count} data-testid="session-limit-count">
              {rich(t("sessions.limit.count", protect({ running, limit })), [(s) => <em>{s}</em>])}
            </p>
          )}
          {unreadable ? (
            <p className={styles.copy} role="alert">
              {t("sessions.limit.unreadable")}
            </p>
          ) : free ? (
            <p className={styles.copy} role="status">
              {archived ? `${t("sessions.limit.archived", { title: archived })} ` : ""}
              {onRetry ? t("sessions.limit.startThis") : t("sessions.limit.startSession")}
            </p>
          ) : rows.length === 0 && data !== null ? (
            <p className={styles.copy}>
              {t("sessions.limit.noneListed")}
            </p>
          ) : !canArchive && data !== null ? (
            <p className={styles.copy}>
              {t("sessions.limit.allMission")}
            </p>
          ) : over && data?.source === "recommended" ? (
            <p className={styles.copy}>
              {t("sessions.limit.recommended", { toFree })}
            </p>
          ) : (
            <p className={styles.copy}>
              {t("sessions.limit.archiveOne")}
            </p>
          )}
          {error && (
            <p className={styles.copy} role="alert">
              {said(t, error)}
            </p>
          )}
          {rows.length > 0 && (
            <ul className={styles.list} data-testid="session-limit-list">
              {rows.map((row) => (
                <li key={row.id} className={styles.row}>
                  <div className={styles.what}>
                    <b>{row.title || t("sessions.limit.untitled")}</b>
                    <span>
                      {/* The time first: on a phone the line truncates, and it's what decides. */}
                      {row.working ? t("sessions.limit.working") : t("sessions.limit.active", { when: relTime(row.last_mtime) })} ·{" "}
                      {engineName(row.engine)} · {row.project}
                    </span>
                  </div>
                  {row.mission ? (
                    <span className={styles.held}>{t("sessions.limit.held")}</span>
                  ) : (
                    <button
                      type="button"
                      className={styles.secondary}
                      disabled={archiving !== null}
                      onClick={() => void archive(row)}
                    >
                      {archiving === row.id ? t("sessions.limit.archiving") : t("sessions.limit.archive")}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          {data !== null && data.others > 0 && (
            <p className={styles.more} data-testid="session-limit-others">
              {t("sessions.limit.others", { count: data.others, n: String(data.others) })}
            </p>
          )}
          <div className={styles.actions}>
            <Link
              className={raiseFirst ? styles.primary : styles.secondary}
              to={settingsPath("resources")}
              onClick={onClose}
            >
              {t("sessions.limit.raise")}
            </Link>
            <span className={styles.grow} />
            {unreadable ? (
              <button type="button" className={styles.primary} onClick={load}>
                {t("sessions.limit.reload")}
              </button>
            ) : onRetry ? (
              <button
                type="button"
                className={free ? styles.primary : styles.secondary}
                disabled={!free}
                onClick={() => {
                  onClose();
                  onRetry();
                }}
              >
                {t("sessions.limit.tryAgain")}
              </button>
            ) : (
              <button type="button" className={free ? styles.primary : styles.secondary} onClick={onClose}>
                {t("sessions.limit.closeButton")}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** One dialog for the whole app, opened by `openSessionLimit` from wherever a start was refused. */
export function SessionLimitHost() {
  const [open, setOpen] = useState<{ retry: (() => void) | null } | null>(null);
  useEffect(() => listenSessionLimit((retry) => setOpen({ retry })), []);
  const close = useCallback(() => setOpen(null), []);
  return open ? <SessionLimitDialog onClose={close} onRetry={open.retry} /> : null;
}
