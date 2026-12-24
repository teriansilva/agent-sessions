/** Arrival toasts (#2668 P4, #2764): a bell row that arrives while BattleLab is open shows briefly,
 *  then slides into the bell. A decision row carries its choices (`StructuredChoices`).
 *
 *  Fed by the bell's own read (`useNotifications`), never a read of its own. What counts as new
 *  is `toastModel.planArrivals` over the device's seen set (`toastSeen`); the first read after the
 *  app opens shows one summary, never a toast per row. A toast retires on ✕, on Open, when its
 *  time is up (held while hovered, focused, sending or while the page is hidden), when its row
 *  leaves the bell or is read, and when the bell opens. It never touches the bell's unread state
 *  and never takes focus. The stack is mounted only while it holds a toast.
 *
 *  The two counting cards ("N more in the bell", the summary) hold row ids and count the rows the
 *  bell still has unread, so a count is never of rows that are gone. */
import { ArrowRight, Bell, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";

import { useConfig } from "../../app/config";
import { runsInTerminal } from "../../app/engineRoster";
import { useT } from "../../lib/i18n/useT";
import { useIsMobile } from "../../lib/useIsMobile";
import type { NotificationPriority, PulseNotification } from "../../types/api";
import { PRIORITY_WORD, classOf } from "../pulse/notificationClass";
import { targetPath } from "../pulse/notificationLinks";
import { RowFacts } from "../pulse/NotificationRow";
import {
  BELL_OPENED_EVENT,
  OPEN_BELL_EVENT,
  getNotifications,
  subscribeNotifications,
  useNotifications,
} from "../pulse/notificationsStore";
import { peerNotice } from "../../lib/federationTogether";
import { PeerChoices } from "./PeerChoices";
import { StructuredChoices, type Outcome } from "./StructuredChoices";
import { ToastLead } from "./ToastLead";
import { setToastsShowing } from "./toastLit";
import {
  DECISION_MS,
  INFO_MS,
  MAX_DESKTOP,
  MAX_PHONE,
  countByPriority,
  isDecisionRow,
  planArrivals,
  staysLonger,
} from "./toastModel";
import { seenSet } from "./toastSeen";
import styles from "./ToastHost.module.css";

interface Item {
  id: string;
  row?: PulseNotification;
  /** A counting card: which rows it counts. */
  counts?: { kind: "summary" | "more"; ids: string[] };
  leaving: boolean;
}

const PRIORITY_CLASS: Record<NotificationPriority, string> = {
  act: styles.pAct,
  problem: styles.pProblem,
  info: styles.pInfo,
};

/** What the counting cards show, in the bell filter's order and words. */
const COUNTED: { priority: NotificationPriority; word: string; swatch: string }[] = [
  { priority: "act", word: PRIORITY_WORD.act, swatch: styles.swAct },
  { priority: "problem", word: "shell.bell.filter.problem", swatch: styles.swProblem },
  { priority: "info", word: PRIORITY_WORD.info, swatch: styles.swInfo },
];

/** Whether the page is hidden: a toast's time doesn't run while nobody can see it. */
function useHidden(): boolean {
  return useSyncExternalStore(
    (cb) => {
      document.addEventListener("visibilitychange", cb);
      return () => document.removeEventListener("visibilitychange", cb);
    },
    () => document.visibilityState === "hidden",
  );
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
  const t = useT();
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
      // The on-open summary takes a slot as a row's toast does; the "N more" card is beside them.
      const showing = toastsRef.current.filter((t) => t.counts?.kind !== "more" && !t.leaving).length;
      const plan = planArrivals(rows, seen, first, capRef.current - showing);
      first = false;
      if (!plan.seen.length) return;
      seen.add(plan.seen);
      const add: Item[] = [];
      if (plan.summary.length)
        add.push({ id: "summary", counts: { kind: "summary", ids: plan.summary }, leaving: false });
      for (const row of plan.show) add.push({ id: row.id, row, leaving: false });
      const more = plan.overflow;
      if (!add.length && !more.length) return;
      setToasts((all) => {
        const next = [...add, ...all.filter((t) => !add.some((a) => a.id === t.id))];
        if (!more.length) return next;
        // One counting card, last in the stack: what it already counted is counted on, with a
        // fresh deadline (a new id).
        const old = next.filter((t) => t.counts?.kind === "more" && !t.leaving);
        const ids = [...more, ...old.flatMap((t) => t.counts?.ids ?? [])];
        return [
          ...next.filter((t) => !old.includes(t)),
          { id: `more:${more[0]}`, counts: { kind: "more", ids }, leaving: false },
        ];
      });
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

  const stackRef = useRef<HTMLDivElement | null>(null);
  // A row that left the bell, or was read, takes its toast with it: a withdrawn request is never
  // left on screen for a click to land on.
  const live = new Map(items.filter((n) => !n.read).map((n) => [n.id, n]));
  const shown = toasts.map((t) => {
    const rows = (t.counts?.ids ?? []).map((id) => live.get(id)).filter((n) => n !== undefined);
    const gone = t.row ? !live.has(t.row.id) : !rows.length;
    return { rows, item: gone && !t.leaving ? { ...t, leaving: true } : t };
  });
  const staying = shown.filter(({ item }) => !item.leaving).length;
  useEffect(() => {
    setToastsShowing(staying > 0);
    return () => setToastsShowing(false);
  }, [staying]);

  if (!toasts.length) return null;
  return createPortal(
    <>
      <ToastLead stackRef={stackRef} cards={staying} />
      <div ref={stackRef} className={styles.stack} role="status" aria-live="polite" aria-label={t("shell.toast.aria")} data-testid="toast-stack">
        {shown.map(({ item, rows }) => (
          <ToastView key={item.id} item={item} counted={rows} retire={retire} remove={remove} />
        ))}
      </div>
    </>,
    document.body,
  );
}

function ToastView({
  item,
  counted,
  retire,
  remove,
}: {
  item: Item;
  /** The rows a counting card counts, as the bell holds them now. */
  counted: PulseNotification[];
  retire: (id: string) => void;
  remove: (id: string) => void;
}) {
  const t = useT();
  const { id, row, counts, leaving } = item;
  const byPriority = countByPriority(counted);
  const [total] = useState(row && staysLonger(row) ? DECISION_MS : INFO_MS);
  const remaining = useRef(total);
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [sending, setSending] = useState(false);
  /** Bumped when the time left changes from outside the timer (a settled decision). */
  const [deadline, setDeadline] = useState(0);
  const hidden = useHidden();
  const paused = hover || focus || sending || hidden;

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

  const priority: NotificationPriority = row
    ? classOf(row).priority
    : counts?.kind === "summary" && byPriority.act
      ? "act"
      : "info";
  const cls = [styles.toast, PRIORITY_CLASS[priority], counts ? styles.deck : "", leaving ? styles.leaving : ""]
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

  // The time left, drawn (Full motion only). A settled decision's last moments need no line.
  const timeLeft = !leaving && deadline === 0 && (
    <span
      className={styles.time}
      style={{ animationDuration: `${total}ms`, animationPlayState: paused ? "paused" : "running" }}
      aria-hidden="true"
      data-testid="toast-time"
    />
  );
  const dismiss = (
    <button
      type="button"
      className={styles.close}
      aria-label={t(counts ? "shell.toast.dismissAll" : "shell.toast.dismiss")}
      data-testid="toast-dismiss"
      onClick={() => retire(id)}
    >
      <X size={16} aria-hidden />
    </button>
  );

  if (counts)
    return (
      <div className={cls} data-testid={counts.kind === "more" ? "toast-more" : "toast"} data-toast-kind={counts.kind} {...hold}>
        <div className={styles.what} data-testid={counts.kind === "summary" ? "toast-summary" : undefined}>
          <p className={styles.title}>
            {t(counts.kind === "more" ? "shell.toast.more" : "shell.toast.summary", { n: counted.length })}
          </p>
          <p className={styles.counts}>
            {COUNTED.filter((c) => byPriority[c.priority] > 0).map((c) => (
              <span key={c.priority}>
                <span className={c.swatch} aria-hidden="true" />
                {t(c.word)} <b>{byPriority[c.priority]}</b>
              </span>
            ))}
          </p>
        </div>
        <button
          type="button"
          className={styles.ghost}
          onClick={() => window.dispatchEvent(new Event(OPEN_BELL_EVENT))}
          data-testid="toast-open-bell"
        >
          <Bell size={14} aria-hidden="true" /> {t("shell.toast.openBell")}
        </button>
        {dismiss}
        {timeLeft}
      </div>
    );
  if (!row) return null;

  return (
    <div
      className={cls}
      data-testid="toast"
      data-toast-kind={isDecisionRow(row) ? "decision" : "info"}
      data-priority={priority}
      {...hold}
    >
      <div className={styles.body}>
        <RowFacts
          category={row.category}
          priority={row.priority}
          source={row.source}
          open={targetPath(row)}
          project={row.project}
          ts={row.ts}
        />
        <p className={styles.title}>{row.title}</p>
        {row.reason ? <p className={styles.meta}>{row.reason}</p> : null}
        {!leaving && <Choices row={row} onOutcome={onOutcome} />}
        <div className={styles.links}>
          <Link to={targetPath(row)} className={styles.open} onClick={() => retire(id)} data-testid="toast-open">
            {t("shell.toast.open")} <ArrowRight size={14} aria-hidden="true" />
          </Link>
        </div>
      </div>
      {dismiss}
      {timeLeft}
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
