/** One notification row (#2146): the bell's row, shared with HQ's Notifications view so both say
 *  the same facts with the same actions — title, ✕ dismiss, reason, project, agent, age, Open.
 *
 *  The view adds the class word over the title (`kind`) and the long Open label, and draws a member
 *  the bell no longer holds from its dispatch snapshot (`gone`): no read state, no ✕, its own Open
 *  intact, stamped "No longer in the bell". */
import {
  ArrowRight,
  Flag,
  Link2,
  Radio,
  Repeat,
  SquareTerminal,
  Workflow,
  X,
} from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "react-router-dom";

import { engineBadge, relTime } from "../../lib/format";
import { useT } from "../../lib/i18n/useT";
import type { NotificationSource } from "../../types/api";
import styles from "./NotificationBell.module.css";

const SOURCE_ICON = {
  workflow: Workflow,
  mission: Flag,
  session: SquareTerminal,
  automation: Repeat,
  hq: Radio,
  instance: Link2,
} as const;

/** Where the row came from (#2627), first in the row's foot: the kind word, then the name. A
 *  LINK only when the source has a page of its own and Open goes somewhere else; a source that
 *  is gone (a removed workflow) keeps its name, is stamped and is never a link. */
function SourceChip({ source, open }: { source: NotificationSource; open: string }) {
  const t = useT();
  const Icon = SOURCE_ICON[source.kind as keyof typeof SOURCE_ICON];
  const body = (
    <>
      {Icon ? <Icon size={13} aria-hidden="true" /> : null}
      <span className={styles.srcKind}>{source.label}</span>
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
        aria-label={`${source.label}${source.name ? ` ${source.name}` : ""}`}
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
  kind,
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
  /** The class word over the title (the view). */
  kind?: ReactNode;
  /** Where the row came from (#2627); absent on a row drawn from a dispatch's snapshot. */
  source?: NotificationSource;
  /** The row's Open target; "" draws no Open. */
  open: string;
  openText?: string;
  onOpen?: () => void;
  /** Absent: no ✕ (a snapshot cannot be dismissed — it is not a bell row). */
  onDismiss?: () => void;
  testId?: string;
  /** Under the reason, above the foot (the bell's single-row HQ line). */
  extra?: ReactNode;
}) {
  const t = useT();
  const cls = [
    styles.row,
    unread ? styles.unread : "",
    arrived ? styles.arrived : "",
    member ? styles.member : "",
    gone ? styles.gone : "",
    kind ? styles.withKind : "",
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <li
      className={cls}
      data-testid={testId}
      data-unread={unread ? "true" : undefined}
    >
      {kind ? <span className={styles.kind}>{kind}</span> : null}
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
      <div className={styles.title}>{title}</div>
      {reason ? <div className={styles.reason}>{reason}</div> : null}
      {extra}
      <div className={styles.foot}>
        {source ? <SourceChip source={source} open={open} /> : null}
        {project ? <span className={styles.proj}>{project}</span> : null}
        {engine ? (
          <span className={styles.eng} aria-hidden="true">
            {engineBadge(engine)}
          </span>
        ) : null}
        {ts > 0 ? <span className={styles.age}>{relTime(ts)}</span> : null}
        {gone ? (
          <span
            className={`nj-stamp ${styles.goneStamp}`}
            data-testid="notification-gone"
          >
            {t("shell.bell.row.gone")}
          </span>
        ) : null}
        {open ? (
          <Link className={styles.open} to={open} onClick={onOpen}>
            {openText ?? t("shell.bell.row.open")}
            <ArrowRight size={15} aria-hidden="true" />
          </Link>
        ) : null}
      </div>
    </li>
  );
}
