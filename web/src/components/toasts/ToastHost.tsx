/** Arrival toasts (#2668 P4): a bell row that arrives while BattleLab is open shows briefly, then
 *  slides into the bell. A decision row carries its choices (`StructuredChoices`).
 *
 *  Fed by the bell's own read (`useNotifications`), never a read of its own. What counts as new
 *  is `toastModel.planArrivals` over the device's seen set (`toastSeen`); the first read after the
 *  app opens shows one summary, never a toast per row. A toast retires on ✕, on Open ›, when its
 *  time is up (paused while hovered, focused or sending), when its row leaves the bell or is read,
 *  and when the bell opens. It never touches the bell's unread state and never takes focus. The
 *  stack is mounted only while it holds a toast. */
import { X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";

import { useConfig } from "../../app/config";
import { runsInTerminal } from "../../app/engineRoster";
import { useIsMobile } from "../../lib/useIsMobile";
import type { PulseNotification } from "../../types/api";
import { targetPath } from "../pulse/notificationLinks";
import {
  BELL_OPENED_EVENT,
  getNotifications,
  subscribeNotifications,
  useNotifications,
} from "../pulse/notificationsStore";
import { peerNotice } from "../../lib/federationTogether";
import { PeerChoices } from "./PeerChoices";
import { StructuredChoices, type Outcome } from "./StructuredChoices";
import {
  DECISION_MS,
  INFO_MS,
  MAX_DESKTOP,
  MAX_PHONE,
  type Summary,
  isDecisionRow,
  planArrivals,
  summaryText,
} from "./toastModel";
import { seenSet } from "./toastSeen";
import styles from "./ToastHost.module.css";

interface Item {
  id: string;
  row?: PulseNotification;
  summary?: Summary;
  more?: number;
  leaving: boolean;
}

/** How long a settled decision's toast stays to say so. */
const SETTLED_MS = 2_500;
/** The slide into the bell, and a fallback when no animation ends (motion off). */
const LEAVE_MS = 400;

/** A row whose decision this toast can give: an API session's, own or a room bot's. */
function structuredRow(n: PulseNotification): boolean {
  return !!n.needs_you && !!n.session_id && runsInTerminal(n.engine) === false;
}

export function ToastHost() {
  const { items } = useNotifications();
  const config = useConfig();
  const mobile = useIsMobile();
  const username = config?.username ?? "";
  const seen = useMemo(() => seenSet(window.location.origin, username), [username]);
  const [toasts, setToasts] = useState<Item[]>([]);
  const toastsRef = useRef(toasts);
  const capRef = useRef(MAX_DESKTOP);
  useEffect(() => {
    toastsRef.current = toasts;
    capRef.current = mobile ? MAX_PHONE : MAX_DESKTOP;
  }, [toasts, mobile]);

  // What each read brings, from the bell's store as it changes. Nothing new is a no-op:
  // everything a read held is seen once it has been planned.
  const ready = !!config; // the seen set is scoped by the username
  useEffect(() => {
    if (!ready) return;
    let first = true;
    const onRead = () => {
      const { items: rows, loaded } = getNotifications();
      if (!loaded) return;
      // Every card on screen takes a slot, the on-open summary as well as a row's toast; the
      // "+N more" line is not a card.
      const showing = toastsRef.current.filter((t) => (t.row || t.summary) && !t.leaving).length;
      const plan = planArrivals(rows, seen, first, capRef.current - showing);
      first = false;
      if (!plan.seen.length) return;
      seen.add(plan.seen);
      const add: Item[] = [];
      if (plan.summary) add.push({ id: "summary", summary: plan.summary, leaving: false });
      for (const row of plan.show) add.push({ id: row.id, row, leaving: false });
      if (plan.overflow) add.push({ id: `more:${plan.seen[0]}`, more: plan.overflow, leaving: false });
      if (add.length) setToasts((all) => [...add, ...all.filter((t) => !add.some((a) => a.id === t.id))]);
    };
    const leave = subscribeNotifications(onRead);
    queueMicrotask(onRead); // what the store already holds
    return leave;
  }, [ready, seen]);

  // The bell opened: everything on it is in front of the operator now.
  useEffect(() => {
    const onOpen = () => {
      seen.add(getNotifications().items.map((n) => n.id));
      setToasts((all) => all.map((t) => ({ ...t, leaving: true })));
    };
    window.addEventListener(BELL_OPENED_EVENT, onOpen);
    return () => window.removeEventListener(BELL_OPENED_EVENT, onOpen);
  }, [seen]);

  const retire = useCallback(
    (id: string) => setToasts((all) => all.map((t) => (t.id === id ? { ...t, leaving: true } : t))),
    [],
  );
  const remove = useCallback((id: string) => setToasts((all) => all.filter((t) => t.id !== id)), []);

  if (!toasts.length) return null;
  // A row that left the bell, or was read, takes its toast with it: a withdrawn request is never
  // left on screen for a click to land on.
  const live = new Set(items.filter((n) => !n.read).map((n) => n.id));
  return createPortal(
    <div className={styles.stack} role="status" aria-live="polite" aria-label="New notifications" data-testid="toast-stack">
      {toasts.map((t) => (
        <ToastView
          key={t.id}
          item={t.row && !live.has(t.row.id) && !t.leaving ? { ...t, leaving: true } : t}
          retire={retire}
          remove={remove}
        />
      ))}
    </div>,
    document.body,
  );
}

function ToastView({
  item,
  retire,
  remove,
}: {
  item: Item;
  retire: (id: string) => void;
  remove: (id: string) => void;
}) {
  const { id, row, leaving } = item;
  const decision = row ? isDecisionRow(row) : (item.summary?.decisions ?? 0) > 0;
  const remaining = useRef(row && decision ? DECISION_MS : INFO_MS);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [sending, setSending] = useState(false);
  /** Bumped when the time left changes from outside the timer (a settled decision). */
  const [deadline, setDeadline] = useState(0);
  const paused = hover || focus || sending;

  useEffect(() => {
    if (leaving || paused) return;
    const began = Date.now();
    const timer = setTimeout(() => retire(id), Math.max(0, remaining.current));
    return () => {
      clearTimeout(timer);
      remaining.current -= Date.now() - began;
    };
  }, [leaving, paused, deadline, id, retire]);

  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => remove(id), LEAVE_MS);
    return () => clearTimeout(timer);
  }, [leaving, id, remove]);

  const onOutcome = useCallback((o: Outcome | "gone") => {
    const phase = o === "gone" ? "answered" : o.phase;
    setSending(phase === "sending");
    if (phase === "done" || phase === "answered") {
      remaining.current = Math.min(remaining.current, SETTLED_MS);
      setDeadline((n) => n + 1);
    }
  }, []);

  const cls = [
    item.more ? styles.more : styles.toast,
    decision && !item.more ? styles.decisionToast : "",
    leaving ? styles.leaving : "",
  ]
    .filter(Boolean)
    .join(" ");
  const hold = {
    onMouseEnter: () => setHover(true),
    onMouseLeave: () => setHover(false),
    onFocus: () => setFocus(true),
    onBlur: (e: React.FocusEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocus(false);
    },
    onAnimationEnd: (e: React.AnimationEvent) => {
      if (leaving && e.target === e.currentTarget) remove(id);
    },
  };

  if (item.more)
    return (
      <p className={cls} data-testid="toast-more" {...hold}>
        +{item.more} more in the bell
      </p>
    );

  return (
    <div className={cls} data-testid="toast" data-toast-kind={decision ? "decision" : "info"} {...hold}>
      <div className={styles.body}>
        {item.summary ? (
          <p className={styles.title} data-testid="toast-summary">
            {summaryText(item.summary)}
          </p>
        ) : row ? (
          <>
            <p className={styles.title}>{row.title}</p>
            <p className={styles.meta}>{[row.reason, row.project].filter(Boolean).join(" · ")}</p>
            {!leaving && <Choices row={row} onOutcome={onOutcome} />}
            <div className={styles.links}>
              <Link to={targetPath(row)} className={styles.open} onClick={() => retire(id)} data-testid="toast-open">
                Open ›
              </Link>
            </div>
          </>
        ) : null}
      </div>
      <button
        type="button"
        className={styles.close}
        aria-label="Dismiss — it stays in the bell"
        data-testid="toast-dismiss"
        onClick={() => retire(id)}
      >
        <X size={16} aria-hidden />
      </button>
    </div>
  );
}

/** The decision a row's toast can give, by the surface's own adapter; none for anything else. */
function Choices({ row, onOutcome }: { row: PulseNotification; onOutcome: (o: Outcome | "gone") => void }) {
  if (structuredRow(row))
    return <StructuredChoices sessionKey={row.session_id} engine={row.engine} onOutcome={onOutcome} />;
  const peer = peerNotice(row);
  if (peer?.kind === "remote" && peer.what === "decision")
    return <PeerChoices peerId={peer.peerId} grantId={peer.grantId} onOutcome={onOutcome} />;
  return null;
}
