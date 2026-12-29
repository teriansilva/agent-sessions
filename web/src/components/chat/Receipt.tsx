import type { ReactNode } from "react";
import type { ReceiptState } from "./receipt";
import styles from "./Receipt.module.css";

const TICK = "M2 7.5l3.2 3.2L12 3.5";
const SHAPE: Record<ReceiptState, { width: number; paths: ReactNode }> = {
  pending: {
    width: 14,
    paths: (
      <>
        <circle cx="7" cy="7" r="5.2" />
        <path d="M7 4v3l2 1.4" />
      </>
    ),
  },
  sent: { width: 14, paths: <path d={TICK} /> },
  delivered: { width: 20, paths: <path d={`${TICK}M8.6 10.2l.6.5L16 3.5`} /> },
  read: { width: 20, paths: <path d={`${TICK}M8.6 10.2l.6.5L16 3.5`} /> },
  failed: {
    width: 14,
    paths: (
      <>
        <circle cx="7" cy="7" r="5.6" />
        <path d="M7 3.8v4M7 9.4v1.2" />
      </>
    ),
  },
  unknown: {
    width: 14,
    paths: (
      <>
        <circle cx="7" cy="7" r="5.6" />
        <path d="M5.3 5.4c.2-2 3.4-1.9 3.4 0 0 1.3-1.7 1.3-1.7 2.6M7 9.6v1" />
      </>
    ),
  },
};

/** The one symbol a sent message carries (#2866), in every chat. What it means is its text for a
 *  screen reader and its tooltip; each state differs in shape, never in colour alone. `live`
 *  announces a change (a queued message moving up). */
export function Receipt({
  state,
  label,
  detail,
  live = false,
  testId = "receipt",
}: {
  state: ReceiptState;
  /** Left out where the words stand right beside it: said once, not twice. */
  label?: string;
  /** More for the tooltip, never announced (how long it has waited). */
  detail?: string;
  live?: boolean;
  testId?: string;
}) {
  const { width, paths } = SHAPE[state];
  return (
    <span className={styles.receipt} data-receipt={state} data-testid={testId} title={detail ? `${label} · ${detail}` : label}>
      <svg
        width={width}
        height="14"
        viewBox={`0 0 ${width} 14`}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        aria-hidden="true"
        focusable="false"
      >
        {paths}
      </svg>
      {label && (
        <span className={styles.label} role={live ? "status" : undefined}>
          {label}
        </span>
      )}
    </span>
  );
}

/** The end of a sent message: when, and its receipt. */
export function MessageFoot({ children, testId }: { children: ReactNode; testId?: string }) {
  return (
    <div className={styles.foot} data-testid={testId}>
      {children}
    </div>
  );
}
