/** The rail a conversation pane opens beside or over itself: an API session's Properties
 *  (`ApiRail`) and a room's people (`routes/Room`, `routes/PeerRoom`) share this one shell, so the
 *  two can't drift. Docked, it is a column on the pane's right edge; otherwise a modal sheet over
 *  the pane. The host measures and decides (`filePanelLayout`) and keeps the element focus returns
 *  to. Its body scrolls on its own; the head and the foot stay put. */
import { useEffect, useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { X } from "lucide-react";

import { useT } from "../../lib/i18n/useT";
import styles from "./ApiRail.module.css";

export function PaneRail({
  mode,
  width,
  label,
  closeLabel,
  testId,
  bodyLabel,
  bodyRole = "region",
  head,
  foot,
  onClose,
  children,
}: {
  mode: "dock" | "sheet";
  width: number;
  label: string;
  closeLabel: string;
  testId: string;
  bodyLabel: string;
  bodyRole?: "tabpanel" | "region";
  /** The head's own content, before the close button: tabs or a title. */
  head: ReactNode;
  foot?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const t = useT();
  const rootRef = useRef<HTMLDivElement>(null);
  // A sheet is modal over its pane: focus moves into it, Tab stays in it, Escape closes it (the
  // pane hands focus back to the control that opened it).
  // A modal sheet makes the rest of its pane inert while it is open — not a Tab stop, not a
  // pointer target, not read — and gives it back exactly as it was (Hermes on #1811).
  const wrapRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const host = wrap?.parentElement;
    if (mode !== "sheet" || !wrap || !host) return;
    const changed = [...host.children].filter(
      (el): el is HTMLElement => el !== wrap && el instanceof HTMLElement && !el.inert,
    );
    for (const el of changed) el.inert = true;
    return () => {
      for (const el of changed) el.inert = false;
    };
  }, [mode]);
  useEffect(() => {
    if (mode !== "sheet") return;
    const root = rootRef.current;
    const first =
      root?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ??
      root?.querySelector<HTMLElement>("[data-rail-close]");
    first?.focus();
  }, [mode]);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    // A menu opened from the rail is a portal: React still bubbles its keys here, and its Escape
    // is the menu's, not the rail's.
    if (!rootRef.current?.contains(e.target as Node)) return;
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
      return;
    }
    if (mode !== "sheet" || e.key !== "Tab") return;
    const focusable = [
      ...(rootRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], [tabindex]',
      ) ?? []),
      // Only real Tab stops: a roving tab list's inactive tab (tabIndex -1) is not one, and
      // counting it let Shift+Tab out of the modal sheet (Hermes on #1811).
    ].filter((el) => el.tabIndex >= 0 && !el.closest("[inert]") && el.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  const rail = (
    <div
      ref={rootRef}
      className={`${styles.rail} ${mode === "sheet" ? styles.sheet : styles.dock}`}
      data-testid={testId}
      data-mode={mode}
      role={mode === "sheet" ? "dialog" : "complementary"}
      aria-modal={mode === "sheet" ? true : undefined}
      aria-label={label}
      style={mode === "dock" ? ({ "--rail-w": `${width}px` } as CSSProperties) : undefined}
      onKeyDown={onKey}
    >
      {mode === "sheet" && <span className={styles.grip} aria-hidden="true" />}
      <div className={styles.head}>
        {head}
        <button
          type="button"
          className={styles.close}
          aria-label={closeLabel}
          title={t("structuredRail.rail.close")}
          onClick={onClose}
          data-rail-close=""
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div
        className={styles.body}
        data-testid={`${testId}-body`}
        role={bodyRole}
        aria-label={bodyLabel}
        tabIndex={0}
      >
        {children}
      </div>
      {foot && <div className={styles.foot}>{foot}</div>}
    </div>
  );
  if (mode === "dock") return rail;
  return (
    <div ref={wrapRef} className={styles.scrimWrap} data-testid={`${testId}-sheet`}>
      <div className={styles.scrim} aria-hidden="true" onClick={onClose} />
      {rail}
    </div>
  );
}
