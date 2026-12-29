import { Check, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { engineLabel } from "../../app/engineRoster";
import { api } from "../../lib/api";
import { shortCwd } from "../../lib/format";
import { useT } from "../../lib/i18n/useT";
import type { Session } from "../../types/api";
import dlg from "../HudDialog.module.css";
import { useFocusContainment } from "../pulse/useModalDrawer";
import clusterStyles from "../sidebar/Clusters.module.css";

/** Main sessions offered per read. A search narrows them; the server pages the rest. */
export const NEST_PICK_LIMIT = 20;
/** Typing settles this long before the list is read again. */
const SEARCH_DEBOUNCE_MS = 250;

interface Props {
  /** The session being nested. */
  session: Session;
  onPick: (parent: Session) => void;
  onCancel: () => void;
  /** Shown while the caller's own write is running or after it failed. */
  busy?: boolean;
  error?: string | null;
  returnFocusTo?: HTMLElement | null;
}

/** "Nest under…" (the operator's own lineage link): pick the main session this one belongs
 *  under. The candidates are the session list's own main sessions, read from `/api/sessions`
 *  with its search, so a session the list would not show is never offered; the server checks
 *  both ends again. Built on the ClusterPickerModal pattern: `role="dialog"`, `aria-modal`,
 *  focus enters on mount and returns to the trigger, Tab is contained, Esc / the close button /
 *  the backdrop cancel, every option is a real button. */
export function NestUnderModal({ session, onPick, onCancel, busy, error, returnFocusTo }: Props) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<Session[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    searchRef.current?.focus();
  }, []);
  useFocusContainment({ active: true, panelRef: dialogRef });
  useEffect(() => () => returnFocusTo?.focus?.(), [returnFocusTo]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onCancel();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);

  useEffect(() => {
    const ctl = new AbortController();
    const q = query.trim();
    const timer = setTimeout(
      () => {
        api
          .sessions({ q: q || undefined, limit: NEST_PICK_LIMIT }, { signal: ctl.signal })
          .then((page) => {
            if (ctl.signal.aborted) return; // a newer query replaced this one
            setLoadFailed(false);
            setRows(page.sessions.filter((s) => s.id !== session.id));
          })
          .catch(() => {
            if (!ctl.signal.aborted) setLoadFailed(true);
          });
      },
      q ? SEARCH_DEBOUNCE_MS : 0,
    );
    return () => {
      clearTimeout(timer);
      ctl.abort();
    };
  }, [query, session.id]);

  const titleId = "nest-under-title";
  const current = session.parent_key ?? null;

  return createPortal(
    <div className={dlg.backdrop} onMouseDown={onCancel}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className={`${dlg.dialog} ${dlg.narrow}`}
        onMouseDown={(e) => e.stopPropagation()}
        data-testid="nest-under"
      >
        <div className={dlg.head}>
          <span id={titleId} className={dlg.tag}>
            {t("sessions.nest.title")}
          </span>
          <button
            type="button"
            className={dlg.close}
            onClick={onCancel}
            aria-label={t("sessions.nest.close")}
          >
            <X size={16} aria-hidden="true" />
          </button>
        </div>
        <p className={dlg.from}>
          <span className={dlg.fromLabel}>{t("sessions.nest.fromLabel")}</span>
          <b className={dlg.fromTitle}>{session.title || shortCwd(session.cwd)}</b>
        </p>
        <label className={dlg.label} htmlFor="nest-under-search">
          {t("sessions.nest.searchLabel")}
        </label>
        <input
          id="nest-under-search"
          ref={searchRef}
          className={dlg.input}
          type="search"
          value={query}
          placeholder={t("sessions.nest.searchPlaceholder")}
          autoComplete="off"
          onChange={(e) => setQuery(e.target.value)}
        />
        {loadFailed ? (
          <p className={dlg.muted} role="alert">
            {t("sessions.nest.loadFailed")}
          </p>
        ) : rows === null ? (
          <p className={dlg.muted}>{t("sessions.nest.loading")}</p>
        ) : rows.length === 0 ? (
          <p className={dlg.muted}>{t("sessions.nest.empty")}</p>
        ) : (
          <ul className={dlg.list} aria-label={t("sessions.nest.listLabel")}>
            {rows.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  className={dlg.option}
                  aria-current={current === r.id ? "true" : undefined}
                  disabled={busy}
                  onClick={() => onPick(r)}
                  data-key={r.id}
                >
                  <span className={clusterStyles.bullet} aria-hidden="true" />
                  <span className={dlg.optName}>{r.title || shortCwd(r.cwd)}</span>
                  <span className={clusterStyles.pickCount}>{engineLabel(r.engine)}</span>
                  {current === r.id && <Check size={14} aria-label={t("sessions.nest.current")} />}
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className={dlg.help}>
          {t("sessions.nest.help")}
        </p>        {error ? (
          <p className={clusterStyles.err} role="alert">
            {error}
          </p>
        ) : null}
        <div className={dlg.actions}>
          <button type="button" className={dlg.cancel} onClick={onCancel}>
            {t("sessions.nest.cancel")}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
