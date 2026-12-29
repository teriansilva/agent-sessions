/** Versions and Used by for a versioned Library item (#2670): kind-neutral building blocks. A kind
 *  supplies the rows (its versions, what pins them) and the words; the look and the behaviour are
 *  the same for every kind. Read only: an update is the caller's action, through its own route. */
import type { ReactNode } from "react";
import { formatNumber } from "../../lib/i18n/format";
import { useT } from "../../lib/i18n/useT";
import styles from "./versions.module.css";

export interface VersionRow {
  n: number;
  /** One line: what the version runs on or holds. */
  title: string;
  /** Second line: when it was saved and what changed from the one before. */
  meta: string;
  current: boolean;
  /** How many users pin it, or null while unknown. */
  users: number | null;
}

/** Every saved version, newest first. Choosing one shows it compared with another. */
export function VersionList({
  rows,
  selected,
  onSelect,
}: {
  rows: VersionRow[];
  selected: number | null;
  onSelect: (n: number) => void;
}) {
  const t = useT();
  return (
    <ul className={styles.list} data-testid="version-list">
      {rows.map((r) => (
        <li key={r.n}>
          <button
            type="button"
            className={styles.row}
            aria-pressed={selected === r.n}
            onClick={() => onSelect(r.n)}
            data-testid={`version-row-${r.n}`}
          >
            <span className={styles.vn}>{t("specialists.versions.vn", { n: String(r.n) })}</span>
            <span className={styles.meta}>
              <span className={styles.title}>{r.title}</span>
              <span className={styles.note}>
                {r.meta}
              </span>
            </span>
            <span className={styles.chips}>
              {r.current && (
                <span className={styles.chip}>
                  <span className={`${styles.led} ${styles.ledUp}`} aria-hidden />
                  {t("specialists.versions.current")}
                </span>
              )}
              {r.users !== null && (
                <span className={styles.chip}>{r.users
                    ? t("specialists.versions.usedBy", { n: formatNumber(r.users) })
                    : t("specialists.versions.unused")}</span>
              )}
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

export interface CompareField {
  key: string;
  label: string;
  a: string;
  b: string;
}

/** Two versions side by side, field by field; a changed field is marked as removed and added. */
export function VersionCompare({
  left,
  right,
  rightLabel,
  fields,
}: {
  left: string;
  right: string;
  /** The right column's heading (e.g. v3 · current). */
  rightLabel: string;
  fields: CompareField[];
}) {
  const t = useT();
  return (
    <table className={styles.table} data-testid="version-compare">
      <caption className="sr-only">
        {t("specialists.versions.caption", { left, right })}
      </caption>
      <thead>
        <tr>
          <th scope="col">{t("specialists.versions.field")}</th>
          <th scope="col">{left}</th>
          <th scope="col">{rightLabel}</th>
        </tr>
      </thead>
      <tbody>
        {fields.map((f) => {
          const same = f.a === f.b;
          return (
            <tr key={f.key} data-changed={same ? undefined : "true"}>
              <th scope="row">{f.label}</th>
              <td className={same ? styles.same : styles.del}>{f.a || "—"}</td>
              <td className={same ? styles.same : styles.add}>{f.b || "—"}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

export interface UsedByRow {
  key: string;
  title: ReactNode;
  note?: string;
  version: number;
  /** The chip's version words when it pins several (e.g. v1 · v3); else `v<version>`. */
  versionLabel?: string;
  current: boolean;
  /** A user that is never updated (a running session): an older version is said, without the
   *  degraded light, since nothing about it needs fixing. */
  neutral?: boolean;
  action?: ReactNode;
}

/** One group of users (Missions, Automations, Sessions). An unreadable store says so, never
 *  "nothing uses it". */
export function UsedByGroup({
  title,
  rows,
  unavailable,
  skipped,
  testId,
}: {
  title: string;
  rows: UsedByRow[];
  unavailable?: string;
  /** Records that could not be read: the list may be incomplete. */
  skipped?: number;
  testId: string;
}) {
  const t = useT();
  return (
    <section data-testid={testId}>
      <h3 className={styles.group}>
        {t("specialists.usedBy.groupCount", { title, n: unavailable ? "?" : formatNumber(rows.length) })}
      </h3>
      {!unavailable && !!skipped && (
        <p className={styles.warn} role="status" data-testid="used-by-skipped">
          {t("specialists.usedBy.skipped", { n: formatNumber(skipped) })}
        </p>
      )}
      {unavailable ? (
        <p className={styles.warn} role="status">
          {t("specialists.usedBy.unavailable", { reason: unavailable })}
        </p>
      ) : rows.length === 0 ? (
        !skipped && <p className={styles.empty}>{t("specialists.usedBy.empty")}</p>
      ) : (
        <ul className={styles.list}>
          {rows.map((r) => (
            <li key={r.key} className={styles.row} data-testid="used-by-row">
              <span className={styles.meta}>
                <span className={styles.title}>{r.title}</span>
                {r.note && <span className={styles.note}>{r.note}</span>}
              </span>
              <span className={styles.chips}>
                <span className={styles.chip}>
                  <span
                    className={`${styles.led} ${
                      r.neutral ? "" : r.current ? styles.ledUp : styles.ledOld
                    }`}
                    aria-hidden
                  />
                  {t(r.current ? "specialists.usedBy.chipCurrent" : "specialists.usedBy.chipOlder", {
                    version: r.versionLabel ?? t("specialists.versions.vn", { n: String(r.version) }),
                  })}
                </span>
              </span>
              {r.action}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
