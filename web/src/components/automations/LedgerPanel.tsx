/** "Run a playbook" per item (#2221 P3): the items this automation ran for.
 *
 *  An item whose last run was interrupted has an unknown outcome: nothing was replayed, and nothing
 *  starts for it again until the operator has looked and allows it here. Every other item is one
 *  line: whether a run is going, how its last one ended, and how many it has had. */
import { useState } from "react";
import { Link } from "react-router-dom";

import { api } from "../../lib/api";
import { ledgerWords } from "../../lib/automations";
import { said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { missionLink } from "../../lib/missionLink";
import type { LedgerItem } from "../../types/automations";
import styles from "./automations.module.css";
import { errorSaid } from "./errorSaid";

export function LedgerPanel({
  id,
  items,
  onChanged,
}: {
  id: string;
  items: LedgerItem[];
  onChanged: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState<Said>("");
  if (!items.length) return null;
  const unknown = items.filter((i) => i.state === "unknown");
  const rest = items.filter((i) => i.state !== "unknown");

  async function clear(item: string) {
    setBusy(item);
    setError("");
    try {
      await api.clearLedgerItem(id, item);
    } catch (e) {
      setError(errorSaid(e));
    } finally {
      setBusy("");
      onChanged();
    }
  }

  return (
    <section className={styles.panel} aria-labelledby="ledger-title" data-testid="ledger">
      <h2 className={styles.panelTitle} id="ledger-title">
        {t("automations.ledger.title")}
      </h2>
      {error && (
        <div className={`${styles.notice} ${styles.noticeBad}`} role="alert" data-testid="ledger-error">
          <strong>{t("automations.ledger.clearFailed")}</strong>
          <span>{said(t, error)}</span>
        </div>
      )}
      {unknown.map((i) => (
        <div
          key={i.item}
          className={`${styles.notice} ${styles.noticeWarn}`}
          role="status"
          data-testid="ledger-unknown"
        >
          <strong>{t("automations.ledger.interrupted", { item: capital(i.label || i.item) })}</strong>
          <span>{t("automations.ledger.interruptedBody")}</span>
          <div className={styles.noticeRow}>
            {i.mission_id && (
              <Link className={styles.ghost} to={missionLink(i.mission_id)}>
                {t("automations.ledger.openMission")}
              </Link>
            )}
            <button
              type="button"
              className={styles.ghost}
              disabled={busy === i.item}
              onClick={() => void clear(i.item)}
              data-testid="ledger-clear"
            >
              {t("automations.ledger.allow")}
            </button>
          </div>
        </div>
      ))}
      {rest.length > 0 && (
        <ul className={styles.scopeLines} aria-label={t("automations.ledger.itemsLabel")} data-testid="ledger-items">
          {rest.map((i) => (
            <li key={i.item} className={styles.noticeRow} data-testid="ledger-item" data-state={i.state}>
              <span>
                {capital(i.label || i.item)} · {ledgerWords(i)}
              </span>
              {i.mission_id && (
                <Link className={styles.ghost} to={missionLink(i.mission_id)}>
                  {t("automations.ledger.openMission")}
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
