import { ArrowRight, Bell, BellOff, Radio, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useModalDrawer } from "./useModalDrawer";
import { Link } from "react-router-dom";
import { useT } from "../../lib/i18n/useT";
import { api } from "../../lib/api";
import { relTime } from "../../lib/format";
import styles from "./NotificationBell.module.css";
import { HQ_DISPATCHES_PATH, hqDispatchPath } from "../../lib/routes";
import {
  PEER_SUGGESTION_EVENT,
  isPeerSuggestionNotice,
  peerSuggestionTitle,
} from "../../lib/federationInput";
import { peerNotice, peerNoticeTitle } from "../../lib/federationTogether";
import { useEngineRoster } from "../../app/engineRoster";
import { bellGroups } from "./notificationFeed";
import { targetPath } from "./notificationLinks";
import { NotificationRow } from "./NotificationRow";
import { PRIORITY_WORD, classOf } from "./notificationClass";
import type { NotificationPriority } from "../../types/api";
import { CallbackCall } from "../call/CallbackCall";
import { isCallbackNotice } from "../call/callbackNotice";
import { useToastsShowing } from "../toasts/toastLit";
import {
  BELL_OPENED_EVENT,
  OPEN_BELL_EVENT,
  mutateNotifications,
  refreshNotifications,
  useNotifications,
} from "./notificationsStore";

/** The notification bell (#726 Phase 3), beside the Pulse chip in the top bar.
 *
 *  This is the channel that ALWAYS works — no permission prompt, no third-party push service,
 *  no iOS home-screen requirement. Web Push only wakes the operator when the tab is closed; the
 *  bell is what guarantees an escalation is never silently lost, so it polls on its own rather
 *  than depending on a push arriving.
 *
 *  Every row names its project and session and links straight into the terminal — the point of
 *  the whole feature is that the operator can intervene in one tap, not that they read a
 *  summary and go hunting.
 *
 *  The list itself, its poll and the app-open device reconcile live in `notificationsStore`
 *  (#1736), so the favicon's unread dot reads the same answer the badge shows. */
/** The drawer form's media query: the shell's one phone breakpoint (#1531). */
export const BELL_DRAWER_QUERY = "(max-width: 800px)";

/** Ids that arrived while the panel was OPEN, for the arrival flash (#1531). Rows present when it
 *  opens, and rows that came in while it was closed, are not arrivals: the operator never saw them
 *  appear. Derived during render from the previous render's state (React's pattern for state that
 *  follows a prop), so no effect sets state synchronously. */
function useArrivals(ids: string[], open: boolean): Set<string> {
  const key = ids.join("\u0000");
  const [seen, setSeen] = useState<{ key: string; known: Set<string>; fresh: Set<string> }>(() => ({
    key,
    known: new Set(ids),
    fresh: new Set(),
  }));
  if (seen.key !== key) {
    const fresh = open ? new Set(ids.filter((id) => !seen.known.has(id))) : new Set<string>();
    setSeen({ key, known: new Set([...seen.known, ...ids]), fresh });
  }
  useEffect(() => {
    if (seen.fresh.size === 0) return;
    const t = setTimeout(() => setSeen((s) => ({ ...s, fresh: new Set() })), 600);
    return () => clearTimeout(t);
  }, [seen.fresh]);
  return seen.fresh;
}

/** True for one arrival window after `count` RISES (the first read from zero included; never when it falls). */
function useRise(count: number): boolean {
  const [state, setState] = useState({ count, bump: 0 });
  if (state.count !== count) setState({ count, bump: count > state.count ? state.bump + 1 : state.bump });
  const [shown, setShown] = useState(0);
  useEffect(() => {
    if (state.bump === 0) return;
    const t = setTimeout(() => setShown(state.bump), 520);
    return () => clearTimeout(t);
  }, [state.bump]);
  return state.bump !== shown;
}

/** The bell's priority filter (#2745): every listed row, or the rows of one priority. */
type BellFilter = "all" | NotificationPriority;
const FILTERS: BellFilter[] = ["all", "act", "problem", "info"];
const FILTER_WORD: Record<BellFilter, string> = {
  all: "shell.bell.filter.all",
  act: PRIORITY_WORD.act,
  problem: "shell.bell.filter.problem",
  info: PRIORITY_WORD.info,
};

/** The filter, reset to All whenever the panel opens or closes (#2745): it only ever narrows what
 *  the operator is looking at now, and never hides a row the next time the bell is opened.
 *  Derived from the previous render's `open` (React's pattern for state that follows a prop). */
function useBellFilter(open: boolean): [BellFilter, (f: BellFilter) => void] {
  const [state, setState] = useState<{ open: boolean; value: BellFilter }>({ open, value: "all" });
  if (state.open !== open) setState({ open, value: "all" });
  const set = useCallback((value: BellFilter) => setState((s) => ({ ...s, value })), []);
  return [state.open === open ? state.value : "all", set];
}

export function NotificationBell() {
  // Re-render when the engine roster lands or changes (#853 P4): this renders agent names,
  // badges or colours, which come from the roster, not from a client-side list.
  useEngineRoster();
  const t = useT();
  // `settled`: recently decided rows, projected back as history with NO controls (#852). Bounded
  // by the SERVER (newest 10 / 24h) — this renders the window it is given and never re-derives it.
  // `uncertain`: unread escalations whose ledger state could not be established. Deliberately NOT
  // folded into `unread`: they project `unknown` and offer no control, so counting them as
  // actionable hands the operator a number they cannot clear by acting (#852 rule 5). Shown as its
  // own, non-decision signal — the console is degraded, and saying so beats a silent wrong count.
  const { items, unread, settled, uncertain } = useNotifications();
  // A peer's suggestion arrived or went (#2061): the open session's pane reads its list now
  // instead of at its next poll. The event carries nothing; the pane asks the server.
  const peerNotices = items
    .filter(isPeerSuggestionNotice)
    .map((n) => n.id)
    .join(",");
  const seenPeerNotices = useRef(peerNotices);
  useEffect(() => {
    if (seenPeerNotices.current === peerNotices) return;
    seenPeerNotices.current = peerNotices;
    window.dispatchEvent(new Event(PEER_SUGGESTION_EVENT));
  }, [peerNotices]);
  const [open, setOpen] = useState(false);
  const arrived = useArrivals(
    items.map((n) => n.id),
    open,
  );
  const bump = useRise(unread);
  const [filter, setFilter] = useBellFilter(open);
  // The chip counts cover EVERY listed row, read or not; the filter only narrows (#2745).
  const counts: Record<BellFilter, number> = { all: items.length, act: 0, problem: 0, info: 0 };
  for (const n of items) counts[classOf(n).priority] += 1;
  const shown = filter === "all" ? items : items.filter((n) => classOf(n).priority === filter);
  const filtered = filter !== "all";
  const shownUnread = shown.filter((n) => !n.read).length;
  // Inline confirm for `Clear all` (#752) — NOT an undo, and not a modal.
  //
  // Undo was the first choice and does not survive the API: `dismiss` deletes server-side and
  // there is no restore path, so an undo would need either a new endpoint or a deferred delete
  // whose window leaves the client and server disagreeing about what exists. A confirm that
  // arms in place costs one extra tap, needs no new surface, and cannot desynchronise.
  const [arming, setArming] = useState(false);
  // Desktop anchoring. `.hud-topbar` sets `backdrop-filter` and carries NO z-index, so it forms
  // a stacking context the terminal pane paints over — `.panel`'s `z-index: 60` orders it only
  // WITHIN the topbar and can never rise above a sibling that already beats the topbar. The
  // dropdown therefore rendered behind the terminal (#752). Portalling it out and positioning
  // from the bell's own rect removes the stacking dependency instead of trying to out-number it.
  const [anchor, setAnchor] = useState<{ top: number; right: number } | null>(
    null,
  );
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  // ≤800px — the design's ONE phone breakpoint (docs/design.md v2 §5; it was 640px until #1531)
  // — the panel is a right-hand drawer instead of an anchored dropdown (#750). Tracked live so a
  // rotate/resize switches form without a reopen.
  const [drawer, setDrawer] = useState(
    () => window.matchMedia?.(BELL_DRAWER_QUERY).matches ?? false,
  );
  useEffect(() => {
    const mq = window.matchMedia?.(BELL_DRAWER_QUERY);
    if (!mq) return;
    const on = () => setDrawer(mq.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);

  // The poll (every 60 s, plus ACTION_RESOLVED_EVENT) runs in the store while anything reads it.
  const load = refreshNotifications;

  const closeDrawer = useCallback(() => setOpen(false), []);

  // The modal contract — focus in, `#root` inert, Tab contained, focus back to the bell on
  // every close path — now lives in one shared hook (#878), because the console's rail drawer
  // owes exactly the same promise and a second copy of a focus trap is how the two drift.
  // `mobile-pulse-layout.spec.ts` is what proves the extraction kept every part of it.
  useModalDrawer({
    active: open && drawer,
    panelRef,
    initialFocusRef: closeRef,
    triggerRef: btnRef,
    onClose: closeDrawer,
    insideRefs: [wrapRef],
  });

  // The ANCHORED dropdown is not a modal and owes none of the above — but it still closes on an
  // outside click or Escape, which the hook only wires while `active`.
  useEffect(() => {
    if (!open || drawer) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (wrapRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open, drawer]);

  const measure = useCallback(() => {
    const r = btnRef.current?.getBoundingClientRect();
    if (r) setAnchor({ top: r.bottom + 4, right: window.innerWidth - r.right });
  }, []);

  // Re-measure while open: the topbar does not scroll, but a resize moves the bell.
  useEffect(() => {
    if (!open || drawer) return;
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [open, drawer, measure]);

  const toggle = useCallback(() => {
    const next = !open;
    setOpen(next);
    setArming(false); // never reopen already armed
    if (next) measure();
    // Always show what's true now, not what was true a minute ago.
    if (next) void load();
    // Every row on the bell is now in front of the operator: the toasts retire into it (#2668).
    if (next) window.dispatchEvent(new Event(BELL_OPENED_EVENT));
  }, [open, load, measure]);

  // A toast's "Open bell" (#2764): the same opening as the bell's own press.
  useEffect(() => {
    if (open) return;
    window.addEventListener(OPEN_BELL_EVENT, toggle);
    return () => window.removeEventListener(OPEN_BELL_EVENT, toggle);
  }, [open, toggle]);
  const lit = useToastsShowing();

  // While a filter is on, Clear and Mark read act on the SHOWN rows only, by id (#2745): a hidden
  // row is never touched by an action whose label says "shown".
  const shownIds = shown.map((n) => n.id).join(",");
  const clearAll = useCallback(async () => {
    try {
      await mutateNotifications(
        () =>
          api.dismissNotifications(filtered ? { ids: shownIds.split(",") } : { all: true }),
        true,
      );
    } catch {
      /* leave the list alone rather than pretending it cleared */
    } finally {
      setArming(false);
    }
  }, [filtered, shownIds]);

  /** Clear the settled window — sending exactly the ids that are ON SCREEN.
   *
   *  Not "clear the settled window", which is what the server used to be asked. Recomputing it
   *  at POST time silently hides anything that settled between the render and the click, and
   *  hidden is permanent: it is the flag that keeps a row out of every later projection. The
   *  window is bounded and turns over on its own, so that interleaving is ordinary, not rare.
   *  The server intersects what we send with the window as it stands, so a row that has since
   *  aged out is not touched either. */
  const clearSettled = useCallback(async () => {
    const shown = settled.map((n) => n.id);
    if (!shown.length) return;
    try {
      await api.clearSettledNotifications(shown);
      await load();
    } catch {
      /* leave the history visible rather than pretending it cleared */
    }
  }, [settled, load]);

  const dismissOne = useCallback(async (id: string) => {
    try {
      await mutateNotifications(() => api.dismissNotifications({ ids: [id] }), false);
    } catch {
      /* the row stays; a failed delete must never look like a success */
    }
  }, []);

  const markAll = useCallback(async () => {
    try {
      await mutateNotifications(
        () => api.markNotificationsRead(filtered ? shownIds.split(",") : undefined),
        false,
      );
    } catch {
      /* leave the badge as-is rather than lying about it */
    }
  }, [filtered, shownIds]);

  // Built once and mounted either way — the dropdown and the drawer differ only in where they
  // live and which class they wear, never in what they say.
  const contents = (
    <>
      {/* Two tiers (#1316): the title + count + close on top, the list's actions on a row of their
          own beneath. One crowded line used to hold all five, at 8.7px, and wrapped on a phone. */}
      <div className={styles.head}>
        <div className={styles.headTop}>
          <span className={styles.heading}>{t("shell.bell.heading")}</span>
          {unread > 0 && (
            <span className={styles.count}>
              <span className={styles.countDot} aria-hidden="true" />
              {t("shell.bell.unread", { n: unread })}
            </span>
          )}
          {drawer && (
            <button
              ref={closeRef}
              type="button"
              className={styles.closeBtn}
              onClick={() => setOpen(false)}
              aria-label={t("shell.bell.close")}
            >
              <X size={20} aria-hidden="true" />
            </button>
          )}
        </div>
        {shown.length > 0 && (
          <div className={styles.toolbar}>
            {shownUnread > 0 && !arming && (
              <button
                type="button"
                className={styles.tool}
                onClick={() => void markAll()}
              >
                {filtered ? t("shell.bell.markShown") : t("shell.bell.markAll")}
              </button>
            )}
            {shown.length > 0 &&
              (arming ? (
                <>
                  <span className={styles.confirm}>
                    {filtered
                      ? t("shell.bell.clearShownConfirm", { n: shown.length })
                      : t("shell.bell.clearAllConfirm")}
                  </span>
                  <button
                    type="button"
                    className={styles.confirmYes}
                    onClick={() => void clearAll()}
                  >
                    {t("shell.bell.yes")}
                  </button>
                  <button
                    type="button"
                    className={styles.tool}
                    onClick={() => setArming(false)}
                  >
                    {t("shell.bell.cancel")}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={styles.tool}
                  onClick={() => setArming(true)}
                >
                  {filtered ? t("shell.bell.clearShown") : t("shell.bell.clearAll")}
                </button>
              ))}
          </div>
        )}
        {/* The priority filter (#2745): counts over every listed row; it only narrows. */}
        {items.length > 0 && (
          <div className={styles.filters} role="group" aria-label={t("shell.bell.filter.aria")}>
            {FILTERS.map((f) => (
              <button
                key={f}
                type="button"
                className={`${styles.chip} ${filter === f ? styles.chipOn : ""}`}
                aria-pressed={filter === f}
                onClick={() => {
                  setFilter(f);
                  setArming(false);
                }}
                data-testid={`bell-filter-${f}`}
              >
                {f !== "all" ? (
                  <span className={`${styles.sw} ${styles[`sw_${f}`]}`} aria-hidden="true" />
                ) : null}
                {t(FILTER_WORD[f])} <b>{counts[f]}</b>
              </button>
            ))}
          </div>
        )}
      </div>
      {items.length === 0 ? (
        <p className={styles.empty}>
          <BellOff size={22} aria-hidden="true" className={styles.emptyIcon} />
          {t("shell.bell.empty")}
        </p>
      ) : shown.length === 0 ? (
        <p className={styles.empty} data-testid="bell-filter-empty">
          {t("shell.bell.filter.empty")}
          <button type="button" className={styles.showAll} onClick={() => setFilter("all")}>
            {t("shell.bell.filter.showAll", { n: items.length })}
          </button>
        </p>
      ) : (
        <ul className={styles.list}>
          {/* Rows one HQ line covers sit together, and the line is drawn ONCE, after them (#2146).
              It links to them in HQ's Notifications view; each row's own Open is unchanged. */}
          {bellGroups(shown).flatMap((g) => {
            const d = g.rows[0].dispatch;
            const rows = g.rows.map((n) => {
              // A paired instance suggests a message (#2061): who and for which session, from
              // the row's two server-written fields. The suggested text is not in the row and
              // is never shown here; the operator reads it on the session's own card.
              const peer = isPeerSuggestionNotice(n);
              // What a paired instance did (#2062): the server's sentence and the session's
              // title, and a fixed word for what it is. Never a note's text, a request's note,
              // a question or a tool's payload: none of them is in the row.
              const notice = peer ? null : peerNotice(n);
              return (
              <NotificationRow
                key={n.id}
                title={peer ? peerSuggestionTitle(n) : notice ? peerNoticeTitle(n) : n.title}
                reason={peer ? t("shell.bell.peerSuggestion") : notice ? notice.label : n.reason}
                project={peer || notice ? undefined : n.project}
                testId={peer ? "bell-peer-suggestion" : notice ? "bell-peer-notice" : undefined}
                engine={n.engine}
                source={n.source}
                category={n.category}
                priority={n.priority}
                ts={n.ts}
                unread={!n.read}
                arrived={arrived.has(n.id)}
                member={Boolean(d)}
                open={targetPath(n)}
                onOpen={() => setOpen(false)}
                onDismiss={() => void dismissOne(n.id)}
                extra={
                  // "Call me back" (#2341 §4): the notice offers Call, straight to the session.
                  isCallbackNotice(n) ? (
                    <CallbackCall sessionKey={n.session_id} title={n.title} onCall={() => setOpen(false)} />
                  ) : undefined
                }
              />
              );
            });
            if (!d || g.bid === null) return rows;
            return [
              ...rows,
              <li key={`hq:${g.bid}`} className={styles.bellHq}>
                <Link
                  className={styles.hqLine}
                  to={hqDispatchPath(g.bid)}
                  onClick={() => setOpen(false)}
                  data-testid="bell-hq-line"
                >
                  <Radio size={13} aria-hidden="true" />
                  <span className={styles.hqBy}>{t("shell.bell.hqBy", { by: d.by })}</span>
                  <span className={styles.hqText}>{d.line}</span>
                  <span className="nj-sr-only">
                    {t("shell.bell.hqEvents", { count: d.bundled, n: String(d.bundled) })}
                  </span>
                  <span className={styles.hqGo}>
                    {t("shell.bell.hqGo")} <ArrowRight size={13} aria-hidden="true" />
                  </span>
                </Link>
              </li>,
            ];
          })}
        </ul>
      )}

      {/* The console could not establish these rows' state. NOT added to the badge: they offer
          no control, so counting them as actionable is a number the operator cannot clear by
          acting. Said plainly instead, which is the true thing. */}
      {uncertain > 0 && (
        <p className={styles.uncertain} data-testid="bell-uncertain">
          {t("shell.bell.uncertain", { count: uncertain, n: String(uncertain) })}
        </p>
      )}

      {/* Recent decisions: history, no controls. A decided row is RETIRED rather than deleted
          (#800) because it is also the "already told you" memo that stops one situation being
          announced every TTL (#760) — so this window DRAWS what the store already holds, and
          clearing it hides rather than deletes. */}
      {settled.length > 0 && (
        <div className={styles.settled} data-testid="bell-settled">
          <div className={styles.settledHead}>
            <span>{t("shell.bell.recent")}</span>
            <button
              type="button"
              className={styles.settledClear}
              onClick={() => void clearSettled()}
              data-testid="bell-clear-settled"
            >
              {t("shell.bell.clear")}
            </button>
          </div>
          <ul className={styles.list}>
            {settled.map((n) => (
              <li
                key={n.id}
                className={`${styles.row} ${styles.settledRow}`}
                data-testid="bell-settled-row"
              >
                <div className={styles.title}>{n.title}</div>
                <div className={styles.foot}>
                  {n.project && (
                    <span className={styles.proj}>{n.project}</span>
                  )}
                  <span className={styles.age}>{relTime(n.ts)}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* The whole list, HQ's lines with the events they cover (#2146): pinned to the panel's
          foot, so it is one tap from any route however long the list is. */}
      <Link
        className={styles.allLink}
        to={HQ_DISPATCHES_PATH}
        onClick={() => setOpen(false)}
        data-testid="bell-all-notifications"
      >
        {t("shell.bell.all")}
        <ArrowRight size={15} aria-hidden="true" />
      </Link>
    </>
  );

  const panel = drawer
    ? createPortal(
        <>
          {/* A real <button> so the dismiss affordance is reachable by keyboard and announced,
            not a bare div that only a pointer can use. */}
          <button
            type="button"
            className={styles.scrim}
            aria-label={t("shell.bell.dismissAria")}
            onClick={() => setOpen(false)}
          />
          <div
            ref={panelRef}
            className={styles.drawer}
            role="dialog"
            aria-modal="true"
            aria-label={t("shell.bell.aria")}
          >
            {contents}
          </div>
        </>,
        document.body,
      )
    : createPortal(
        <div
          ref={panelRef}
          className={styles.panel}
          role="dialog"
          aria-label={t("shell.bell.aria")}
          style={anchor ? { top: anchor.top, right: anchor.right } : undefined}
        >
          {contents}
        </div>,
        document.body,
      );

  return (
    <div className={styles.wrap} ref={wrapRef} data-topbar-keep="">
      <button
        ref={btnRef}
        type="button"
        className={`${styles.btn} ${open ? styles.btnOn : lit ? styles.btnLit : ""}`}
        onClick={toggle}
        data-bell-button=""
        data-lit={lit ? "true" : undefined}
        aria-expanded={open}
        aria-label={
          unread ? t("shell.bell.buttonUnread", { n: unread }) : t("shell.bell.button")
        }
      >
        <Bell size={18} aria-hidden="true" />
        {unread > 0 && (
          <span className={`${styles.badge} ${bump ? styles.badgeBump : ""}`} aria-hidden="true">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>

      {open && panel}
    </div>
  );
}
