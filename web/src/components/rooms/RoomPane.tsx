/** A room's frame, for a room hosted here (`routes/Room`) and one a paired instance hosts
 *  (`routes/PeerRoom`). It is an API session's pane, from the same pieces, so the two can't drift:
 *  the one-row bar with its actions (one Actions menu on a phone, `HeadActions`), the conversation
 *  at full height, and the people behind a button. The people open beside the conversation when the
 *  pane can spare the column, else as a sheet over it (`filePanelLayout`, `PaneRail`). */
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, Users } from "lucide-react";
import { Link } from "react-router-dom";

import { useT } from "../../lib/i18n/useT";
import { ROOMS_PATH } from "../../lib/routes";
import { useCompactHead } from "../../lib/useIsMobile";
import chat from "../chat/ChatPane.module.css";
import { DEFAULT_W, clampW, panelMode } from "../files/filePanelLayout";
import { PaneRail } from "../structured/PaneRail";
import paneCss from "../structured/StructuredPane.module.css";
import { HeadActions, type HeadAction } from "../terminal/HeadActions";
import term from "../terminal/Terminal.module.css";
import styles from "./rooms.module.css";

/** Device-local: whether the people stay open beside the conversation. Never applied to the sheet,
 *  which covers the conversation and so only opens on a press. */
export const PEOPLE_KEY = "tr-room-people";

function readDocked(): boolean {
  try {
    return localStorage.getItem(PEOPLE_KEY) === "1";
  } catch {
    return false;
  }
}

export function RoomPane({
  testId,
  title,
  fact,
  error,
  status,
  people,
  actions,
  children,
  dialogs,
}: {
  testId: string;
  title: string;
  /** Where the room is hosted, or that it is archived. */
  fact: string;
  /** What went wrong, and what just happened. Said under the bar, or in the people sheet while that
   *  covers the bar: most of it answers something done there. */
  error: string;
  status: string;
  /** The people panel and how many are in the room; null until the room is read. */
  people: { count: string; body: ReactNode } | null;
  actions: HeadAction[];
  children: ReactNode;
  dialogs?: ReactNode;
}) {
  const t = useT();
  const compact = useCompactHead();
  const ref = useRef<HTMLDivElement>(null);
  const factsRef = useRef<HTMLSpanElement>(null);
  const [width, setWidth] = useState(0);
  const [docked, setDocked] = useState(readDocked);
  const [sheet, setSheet] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const measure = () => setWidth(el.clientWidth);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const mode = panelMode(width);
  const railWidth = clampW(DEFAULT_W, width);
  const open = people !== null && (mode === "dock" ? docked : sheet);
  const set = useCallback(
    (on: boolean) => {
      if (mode === "sheet") return setSheet(on);
      setDocked(on);
      try {
        localStorage.setItem(PEOPLE_KEY, on ? "1" : "0");
      } catch {
        /* private mode: the choice lasts for this page only */
      }
    },
    [mode],
  );
  const close = () => {
    set(false);
    const back = trigger.current;
    // After the sheet unmounts and gives the pane back (it was inert behind the sheet).
    if (back) window.setTimeout(() => document.contains(back) && back.focus(), 0);
  };

  const all: HeadAction[] = people
    ? [
        {
          id: "people",
          label: t("rooms.pane.people", { n: people.count }),
          aria: open ? t("rooms.pane.peopleHide") : t("rooms.pane.peopleShow"),
          title: t("rooms.pane.peopleTitle"),
          icon: <Users size={13} aria-hidden="true" />,
          active: open,
          run: (from) => {
            if (open) return close();
            trigger.current = from ?? null;
            set(true);
          },
        },
        ...actions,
      ]
    : actions;

  const covered = open && mode === "sheet";
  const notices = (
    <>
      {error && (
        <p className={`${chat.sendError} ${styles.notice}`} role="alert">
          {error}
        </p>
      )}
      <p className={styles.notice} role="status" data-testid="room-status">
        {status}
      </p>
    </>
  );

  return (
    <div
      ref={ref}
      className={`${chat.pane} ${paneCss.pane}`}
      data-testid={testId}
      style={open && mode === "dock" ? { paddingRight: railWidth } : undefined}
    >
      <header className={term.panelHead} data-panel-head="">
        <span className={`${term.headLeft} ${styles.facts}`} ref={factsRef}>
          <Link
            className={styles.back}
            to={ROOMS_PATH}
            aria-label={t("rooms.room.allRooms")}
            title={t("rooms.room.allRooms")}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </Link>
          <h1 className={styles.paneTitle} title={title}>
            {title}
          </h1>
          <span className={styles.fact} title={fact}>{fact}</span>
        </span>
        <HeadActions
          className={term.headActions}
          btnClassName={term.restartBtn}
          labelClassName={term.headActionLabel}
          actions={all}
          collapsed={compact}
          reserveRef={factsRef}
          menuLabel={t("rooms.pane.actions")}
        />
      </header>
      {!covered && notices}
      {children}
      {open && people && (
        <PaneRail
          mode={mode}
          width={railWidth}
          label={t("rooms.room.inThisRoom")}
          closeLabel={t("rooms.pane.peopleHide")}
          testId="room-rail"
          bodyLabel={t("rooms.room.inThisRoom")}
          onClose={close}
          head={
            <p className={styles.railTitle} aria-hidden="true">
              {t("rooms.room.inThisRoom")} <span>{people.count}</span>
            </p>
          }
        >
          {covered && notices}
          <div className={styles.side}>{people.body}</div>
        </PaneRail>
      )}
      {dialogs}
    </div>
  );
}
