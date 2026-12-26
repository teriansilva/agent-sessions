/** One notification row (#2146, compact since #2745): the bell's row, shared with HQ's
 *  Notifications view so both say the same facts with the same actions.
 *
 *  Three short lines: what it is (type icon + word, the priority word unless Info), where it came
 *  from (the source chip, #2627, and the project) and its age; the title; the reason. The title and
 *  reason together are the row's Open link (≥ 44 px tall), ✕ is a 44 × 44 square beside them, and
 *  the left rail carries the priority's colour — always with a word, never colour alone (§8).
 *
 *  The type and priority are the server's (`notify_class`); a row from an older server has none and
 *  is drawn as System / Info. The view draws a member the bell no longer holds from its dispatch
 *  snapshot (`gone`): no read state, no ✕, its own Open intact, stamped "No longer in the bell". */
import { ArrowRight, Flag, Link2, Radio, Repeat, SquareTerminal, Workflow, X } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";

import { engineBadge, relTime } from "../../lib/format";
import { useT } from "../../lib/i18n/useT";
import type { NotificationPriority, NotificationSource } from "../../types/api";
import styles from "./NotificationBell.module.css";
import { CATEGORY_LOOK, PRIORITY_WORD, classOf, shortAge } from "./notificationClass";
import { sourceKindWord } from "./sourceKindWord";

const SOURCE_ICON = {
  workflow: Workflow,
  mission: Flag,
  session: SquareTerminal,
  automation: Repeat,
  hq: Radio,
  instance: Link2,
} as const;

const PRIORITY_CLASS: Record<NotificationPriority, string> = {
  act: styles.pAct,
  problem: styles.pProblem,
  info: styles.pInfo,
};

/** Where the row came from (#2627): the kind word, then the name. A LINK only when the source has
 *  a page of its own and Open goes somewhere else; a source that is gone (a removed workflow)
 *  keeps its name, is stamped and is never a link. */
function SourceChip({ source, open }: { source: NotificationSource; open: string }) {
  const t = useT();
  const Icon = SOURCE_ICON[source.kind as keyof typeof SOURCE_ICON];
  const kind = sourceKindWord(t, source);
  const body = (
    <>
      {Icon ? <Icon size={12} aria-hidden="true" /> : null}
      <span className={styles.srcKind}>{kind}</span>
      {source.name ? <span className={styles.srcName}>{source.name}</span> : null}
      {source.gone ? <span className="nj-stamp">{t("shell.bell.row.removed")}</span> : null}
    </>
  );
  if (source.link && !source.gone && source.link !== open)
    return (
      <Link
        className={`${styles.src} ${styles.srcLink}`}
        to={source.link}
        data-testid="notification-source"
        data-kind={source.kind}
        aria-label={`${kind}${source.name ? ` ${source.name}` : ""}`}
      >
        {body}
      </Link>
    );
  return (
    <span
      className={`${styles.src} ${source.gone ? styles.srcGone : ""}`}
      data-testid="notification-source"
      data-kind={source.kind}
    >
      {body}
    </span>
  );
}

/** The row's first line (#2745): type, priority, source, project and age. The bell's rows and the
 *  arrival toasts (#2764) draw the same one. */
export function RowFacts({
  category,
  priority,
  source,
  open,
  project,
  unread = false,
  ts,
}: {
  category?: string;
  priority?: string;
  source?: NotificationSource;
  open: string;
  project?: string;
  unread?: boolean;
  ts: number;
}) {
  const t = useT();
  const cls = classOf({ category, priority });
  const look = CATEGORY_LOOK[cls.category];
  const TypeIcon = look.icon;
  return (
  <div className={styles.top}>
    <span className={styles.type} data-testid="notification-type">
      <TypeIcon size={13} aria-hidden="true" />
      <span className={styles.typeWord}>{t(look.word)}</span>
    </span>
    {cls.priority !== "info" ? (
      <span className={styles.prio} data-testid="notification-priority">
        {t(PRIORITY_WORD[cls.priority])}
      </span>
    ) : null}
    {source ? <SourceChip source={source} open={open} /> : null}
    {project ? <span className={styles.proj}>{project}</span> : null}
    <span className={styles.age}>
      {unread ? (
        <>
          <span className={styles.unreadDot} aria-hidden="true" />
          <span className="nj-sr-only">{t("shell.bell.row.unreadSr")} </span>
        </>
      ) : null}
      {ts > 0 ? (
        <>
          <span aria-hidden="true">{t(...shortAge(ts))}</span>
          <span className="nj-sr-only">{relTime(ts)}</span>
        </>
      ) : null}
    </span>
  </div>
  );
}

export function NotificationRow({
  title,
  reason,
  project,
  engine,
  ts,
  unread = false,
  arrived = false,
  member = false,
  gone = false,
  category,
  priority,
  source,
  open,
  openText,
  onOpen,
  onDismiss,
  testId,
  extra,
}: {
  title: string;
  reason?: string;
  project?: string;
  engine?: string;
  ts: number;
  unread?: boolean;
  arrived?: boolean;
  /** One of the rows an HQ line covers: the quiet rail. */
  member?: boolean;
  /** Drawn from a dispatch's snapshot: the bell no longer holds it. */
  gone?: boolean;
  /** The row's type and priority (#2745), as the server sent them. */
  category?: string;
  priority?: string;
  /** Where the row came from (#2627); absent on a row drawn from a dispatch's snapshot. */
  source?: NotificationSource;
  /** The row's Open target; "" draws no link. */
  open: string;
  /** What Open does, said to assistive technology before the title ("Open session"). */
  openText?: string;
  onOpen?: () => void;
  /** Absent: no ✕ (a snapshot cannot be dismissed — it is not a bell row). */
  onDismiss?: () => void;
  testId?: string;
  /** Under the title and reason (the bell's "Call me back" control). */
  extra?: ReactNode;
}) {
  const t = useT();
  const cls = classOf({ category, priority });
  const rowCls = [
    styles.row,
    PRIORITY_CLASS[cls.priority],
    unread ? styles.unread : "",
    arrived ? styles.arrived : "",
    member ? styles.member : "",
    gone ? styles.gone : "",
  ]
    .filter(Boolean)
    .join(" ");
  const text = (
    <>
      <span className={styles.title}>{title}</span>
      {reason || engine ? (
        <span className={styles.subline}>
          {reason ? <span className={styles.reason}>{reason}</span> : null}
          {engine ? (
            <span className={styles.eng} aria-hidden="true">
              {engineBadge(engine)}
            </span>
          ) : null}
        </span>
      ) : null}
    </>
  );
  return (
    <li
      className={rowCls}
      data-testid={testId}
      data-unread={unread ? "true" : undefined}
      data-category={cls.category}
      data-priority={cls.priority}
    >
      <RowFacts
        category={category}
        priority={priority}
        source={source}
        open={open}
        project={project}
        unread={unread}
        ts={ts}
      />
      {onDismiss ? (
        <button
          type="button"
          className={styles.rowX}
          onClick={onDismiss}
          aria-label={t("shell.bell.row.dismiss", { title })}
        >
          <X size={16} aria-hidden="true" />
        </button>
      ) : null}
      {open ? (
        <Link className={styles.main} to={open} onClick={onOpen} data-testid="notification-open">
          <span className="nj-sr-only">
            {t("shell.bell.row.openSr", { open: openText ?? t("shell.bell.row.open") })}{" "}
          </span>
          {text}
          <ArrowRight className={styles.go} size={16} aria-hidden="true" />
        </Link>
      ) : (
        <div className={styles.main}>{text}</div>
      )}
      {extra ? <div className={styles.extra}>{extra}</div> : null}
      {gone ? (
        <span className={`nj-stamp ${styles.goneStamp}`} data-testid="notification-gone">
          {t("shell.bell.row.gone")}
        </span>
      ) : null}
    </li>
  );
}
