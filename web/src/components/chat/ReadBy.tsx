import { type ReactNode, useId, useRef, useState } from "react";
import { whoColor, whoInitial } from "../../lib/who";
import { MessageFoot, Receipt } from "./Receipt";
import type { ReaderRow, ReceiptState } from "./receipt";
import styles from "./ReadBy.module.css";

const FACES_MAX = 3;

/** The end of your message in a room or a shared chat (#2866): who has read it as small plates,
 *  the time, and the symbol, which opens the list of readers under the message. With nobody to
 *  list it is the plain symbol. Words come from the caller: the public viewer has its own catalogs. */
export function ReadBy({
  time,
  state,
  label,
  rows,
  more = 0,
  words,
  live = false,
  symbol,
  testId,
}: {
  time?: ReactNode;
  state: ReceiptState;
  label: string;
  rows: readonly ReaderRow[];
  more?: number;
  words: {
    /** The list's name. */
    list: string;
    bot: string;
    note: (row: ReaderRow) => string;
    more: (n: number) => string;
  };
  /** Announce a change of the symbol. */
  live?: boolean;
  /** In place of the plain symbol, when it says more (how long a message has waited). */
  symbol?: ReactNode;
  testId?: string;
}) {
  const mark = symbol ?? <Receipt state={state} label={label} live={live} />;
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const id = useId();
  if (rows.length === 0) {
    return (
      <MessageFoot testId={testId}>
        {time}
        {mark}
      </MessageFoot>
    );
  }
  const read = rows.filter((r) => r.state === "read");
  return (
    <div
      onKeyDown={(e) => {
        if (!open || e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        button.current?.focus();
      }}
    >
      <MessageFoot testId={testId}>
        {read.length > 0 && (
          <span className={styles.faces} aria-hidden="true" data-testid="read-faces">
            {read.slice(0, FACES_MAX).map((r) => (
              <span
                key={r.key}
                className={styles.face}
                data-bot={r.bot ? "" : undefined}
                style={r.bot ? undefined : { background: whoColor(r.name) }}
              >
                {whoInitial(r.name)}
              </span>
            ))}
            {read.length > FACES_MAX && <span>+{read.length - FACES_MAX}</span>}
          </span>
        )}
        {time}
        <button
          ref={button}
          type="button"
          className={styles.open}
          aria-expanded={open}
          aria-controls={open ? id : undefined}
          aria-label={`${label} · ${words.list}`}
          onClick={() => {
            setOpen((o) => !o);
            button.current?.focus(); // Safari does not focus a clicked button, and Escape needs it
          }}
          data-testid="read-by"
        >
          {mark}
        </button>
      </MessageFoot>
      {open && (
        <ul id={id} className={styles.list} aria-label={words.list} data-testid="readers">
          {rows.map((r) => (
            <li key={r.key} data-reader={r.name}>
              <Receipt state={r.state} />
              <span className={styles.name}>
                {r.name}
                {r.bot && <span className={styles.bot}>{words.bot}</span>}
              </span>
              <span className={styles.note}>{words.note(r)}</span>
            </li>
          ))}
          {more > 0 && <li className={styles.note}>{words.more(more)}</li>}
        </ul>
      )}
    </div>
  );
}
