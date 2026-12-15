/** "Run a playbook" per item (#2221 P3): the items this automation ran for.
 *
 *  An item whose last run was interrupted has an unknown outcome: nothing was replayed, and nothing
 *  starts for it again until the operator has looked and allows it here. Every other item is one
 *  line: whether a run is going, how its last one ended, and how many it has had. */
import { useState } from "react";
import { Link } from "react-router-dom";

import { api } from "../../lib/api";
import { errorWords, ledgerWords } from "../../lib/automations";
import { missionLink } from "../../lib/missionLink";
import type { LedgerItem } from "../../types/automations";
import styles from "./automations.module.css";

export function LedgerPanel({
  id,
  items,
  onChanged,
}: {
  id: string;
  items: LedgerItem[];
  onChanged: () => void;
}) {
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  if (!items.length) return null;
  const unknown = items.filter((i) => i.state === "unknown");
  const rest = items.filter((i) => i.state !== "unknown");

  async function clear(item: string) {
    setBusy(item);
    setError("");
    try {
      await api.clearLedgerItem(id, item);
    } catch (e) {
      setError(errorWords(e, "That didn’t work."));
    } finally {
      setBusy("");
      onChanged();
    }
  }

  return (
    <section className={styles.panel} aria-labelledby="ledger-title" data-testid="ledger">
      <h2 className={styles.panelTitle} id="ledger-title">
        Items
      </h2>
      {error && (
        <div className={`${styles.notice} ${styles.noticeBad}`} role="alert" data-testid="ledger-error">
          <strong>Couldn’t clear it</strong>
          <span>{error}</span>
        </div>
      )}
      {unknown.map((i) => (
        <div
          key={i.item}
          className={`${styles.notice} ${styles.noticeWarn}`}
          role="status"
          data-testid="ledger-unknown"
        >
          <strong>{capital(i.label || i.item)}: its last run was interrupted</strong>
          <span>
            Nobody knows how far it got. Nothing was started again, and nothing starts for it until you allow it.
            Look at what it left first.
          </span>
          <div className={styles.noticeRow}>
            {i.mission_id && (
              <Link className={styles.ghost} to={missionLink(i.mission_id)}>
                Open mission
              </Link>
            )}
            <button
              type="button"
              className={styles.ghost}
              disabled={busy === i.item}
              onClick={() => void clear(i.item)}
              data-testid="ledger-clear"
            >
              Allow it again
            </button>
          </div>
        </div>
      ))}
      {rest.length > 0 && (
        <ul className={styles.scopeLines} aria-label="Items it ran for" data-testid="ledger-items">
          {rest.map((i) => (
            <li key={i.item} className={styles.noticeRow} data-testid="ledger-item" data-state={i.state}>
              <span>
                {capital(i.label || i.item)} · {ledgerWords(i)}
              </span>
              {i.mission_id && (
                <Link className={styles.ghost} to={missionLink(i.mission_id)}>
                  Open mission
                </Link>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function capital(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}
