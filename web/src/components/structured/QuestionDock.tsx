/** The pinned decision dock (#2234, generalised by #2668). Everything the agent waits on renders
 *  in a dock between the log and the composer, so it never scrolls away and never fills the log:
 *  a turn's permission/file-change/question queue, the background tasks' requests, an async
 *  question. The transcript keeps a one-line marker where it was asked. Each docked item keeps
 *  living in its turn's React tree (a portal moves only its DOM), so its decide/answer state and
 *  send logic are unchanged.
 *
 *  Several docked items page one at a time (`1/2 ‹ ›`); the newest shows unless the operator
 *  picked one, and a newcomer never takes the place of the item already on screen. Minimise
 *  shrinks the dock to its head. */
import { useCallback, useContext, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from "lucide-react";
import { useT } from "../../lib/i18n/useT";
import {
  DecisionDock,
  DockMinimise,
  QuestionDockTarget,
  type DockRegistry,
} from "./questionDockContext";
import styles from "./Questions.module.css";

/** Pin a scrolling body to its BOTTOM, the way the transcript is pinned to its end: the actions
 *  (Approve, Decline, an open "Always" menu) are at the bottom of a card, and a card above the next
 *  one that grows (a decision's "waiting for the agent" line) or goes away moves the content above,
 *  never the next action under the operator's finger. Only the operator's own scroll changes the
 *  distance kept; a newly active item starts pinned to its bottom again. Content changes are
 *  caught as DOM mutations: an item's wrapper is capped to the body, so its own size never moves. */
function useBottomAnchor(body: HTMLElement | null, active: string | null) {
  const fromBottom = useRef(0);
  useEffect(() => {
    if (!body || typeof MutationObserver === "undefined") return;
    let size = { content: -1, visible: -1 };
    const measure = () => {
      fromBottom.current = Math.max(0, body.scrollHeight - body.scrollTop - body.clientHeight);
      size = { content: body.scrollHeight, visible: body.clientHeight };
    };
    // Only a change of size moves the scroll. Any other change (a focus, a re-render after a
    // `scrollIntoView`) takes the position as it now is: a scroll the page made on purpose stays.
    const keep = () => {
      if (body.scrollHeight === size.content && body.clientHeight === size.visible) return measure();
      const top = Math.max(0, body.scrollHeight - body.clientHeight - fromBottom.current);
      if (Math.abs(top - body.scrollTop) >= 1) body.scrollTo?.({ top });
      size = { content: body.scrollHeight, visible: body.clientHeight };
    };
    keep();
    const changes = new MutationObserver(keep);
    changes.observe(body, { childList: true, subtree: true, attributes: true, characterData: true });
    const sizes = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(keep);
    sizes?.observe(body);
    body.addEventListener("scroll", measure, { passive: true });
    return () => {
      changes.disconnect();
      sizes?.disconnect();
      body.removeEventListener("scroll", measure);
    };
  }, [body]);
  useEffect(() => {
    if (!body) return;
    fromBottom.current = 0;
    body.scrollTo?.({ top: body.scrollHeight });
  }, [body, active]);
}

/** The dock itself: a head (count, pager, minimise) over a body the items portal into. Hidden
 *  while nothing is docked. */
export function QuestionDock({
  dock,
  dockRef,
}: {
  dock: DockRegistry;
  dockRef: (el: HTMLDivElement | null) => void;
}) {
  const t = useT();
  const { items, active, minimised } = dock;
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  const bodyRef = useCallback(
    (el: HTMLDivElement | null) => {
      setBody(el);
      dockRef(el);
    },
    [dockRef],
  );
  useBottomAnchor(body, active);
  // Newest first: position 1 is the newest item.
  const order = [...items].reverse();
  const at = Math.max(0, order.findIndex((i) => i.key === active));
  const total = items.reduce((n, i) => n + i.count, 0);
  const step = (d: number) => {
    if (order.length < 2) return;
    dock.show(order[(at + d + order.length) % order.length].key);
    dock.setMinimised(false);
  };
  return (
    <section
      className={styles.dock}
      data-testid="structured-question-dock"
      data-minimised={minimised || undefined}
      aria-label={t("structuredQueue.dock.aria")}
      hidden={items.length === 0}
    >
      <div className={styles.dockHead} data-testid="structured-dock-head">
        <span className="nj-callsign">
          <span className="nj-notch" aria-hidden="true" />
          <span className="nj-title">{t("structuredQueue.dock.title")}</span>
          <span className="nj-value" data-testid="structured-dock-count">
            {t("structuredQueue.dock.count", { total })}
          </span>
        </span>
        <span className={styles.dockTools}>
          {order.length > 1 && (
            <>
              <span className={styles.dockPos} aria-live="polite" data-testid="structured-dock-position">
                {at + 1}/{order.length}
              </span>
              <button
                type="button"
                className={styles.dockBtn}
                aria-label={t("structuredQueue.dock.previous")}
                data-testid="structured-dock-prev"
                onClick={() => step(-1)}
              >
                <ChevronLeft size={16} aria-hidden="true" />
              </button>
              <button
                type="button"
                className={styles.dockBtn}
                aria-label={t("structuredQueue.dock.next")}
                data-testid="structured-dock-next"
                onClick={() => step(1)}
              >
                <ChevronRight size={16} aria-hidden="true" />
              </button>
            </>
          )}
          <button
            type="button"
            className={styles.dockBtn}
            aria-label={minimised ? t("structuredQueue.dock.show") : t("structuredQueue.dock.minimise")}
            aria-expanded={!minimised}
            data-testid="structured-dock-minimise"
            onClick={() => dock.setMinimised((m) => !m)}
          >
            {minimised ? <ChevronUp size={16} aria-hidden="true" /> : <ChevronDown size={16} aria-hidden="true" />}
          </button>
        </span>
      </div>
      <div ref={bodyRef} className={styles.dockBody} />
    </section>
  );
}

/** Renders `children` (a question block, a request queue) in the pane's dock, and a marker where
 *  it was asked. Without a dock (no pane around it, or before the dock mounts) it renders inline,
 *  exactly as before. */
export function DockedQuestion({
  label,
  children,
  dockKey,
  count = 1,
  hint,
  markerTestId = "structured-question-marker",
}: {
  label: string;
  children: ReactNode;
  /** Stable identity of this docked item within the pane. Defaults to the label. */
  dockKey?: string;
  /** How many decisions it holds. */
  count?: number;
  hint?: string;
  markerTestId?: string;
}) {
  const t = useT();
  const target = useContext(QuestionDockTarget);
  const dock = useContext(DecisionDock);
  const key = dockKey ?? label;
  const box = useRef<HTMLDivElement>(null);
  const docked = !!target;
  // Registered in the commit that docks it (a layout effect), so the dock is never hidden for a
  // frame while it already holds an item.
  const put = dock?.put;
  useLayoutEffect(() => {
    if (!docked || !put) return;
    put({ key, label, count });
  }, [docked, put, key, label, count]);
  const drop = dock?.drop;
  useLayoutEffect(() => {
    if (!docked || !drop) return;
    return () => drop(key);
  }, [docked, drop, key]);
  if (!target) return <>{children}</>;
  // Shown until the registry picks another item: a newly docked item is never hidden for the
  // render before its registration lands.
  const active = !dock || dock.active === null || dock.active === key;
  const minimised = !!dock?.minimised;
  const show = () => {
    dock?.show(key);
    dock?.setMinimised(false);
    // After the expand paints: focus the active tab, else the first control in the block.
    requestAnimationFrame(() => {
      const root = box.current;
      root?.scrollIntoView?.({ block: "nearest" });
      (root?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')
        ?? root?.querySelector<HTMLElement>("input:not(:disabled), button:not(:disabled)"))
        ?.focus({ preventScroll: true });
    });
  };
  return (
    <>
      <button type="button" className={styles.marker} onClick={show} data-testid={markerTestId}>
        <span className={styles.mark} aria-hidden="true" />
        {label}
        <span className={styles.count}>· {hint ?? t("structuredQueue.dock.answerBelow")}</span>
      </button>
      {createPortal(
        <div ref={box} className={styles.docked} hidden={!active} data-dock-key={key}>
          <DockMinimise.Provider
            value={{ minimised, toggle: () => dock?.setMinimised((m) => !m) }}
          >
            {/* Inside the dock nothing docks again: a question in a docked queue stays in it. */}
            <QuestionDockTarget.Provider value={null}>{children}</QuestionDockTarget.Provider>
          </DockMinimise.Provider>
        </div>,
        target,
      )}
    </>
  );
}
