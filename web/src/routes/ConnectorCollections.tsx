/** A calendar connector's calendars and address books (#2881, #3039): what the account holds, so the
 *  operator sees what HQ reaches. **Nothing to pick:** HQ reads all of it and changes what the
 *  server lets the account change; limits are set at the server. The account is named first, since
 *  a helper account has calendars of its own. The list is what the server names now, read when the
 *  card opens; that can fail on its own. */
import { useEffect, useState } from "react";

import { ApiError, api } from "../lib/api";
import type { Collection, ConnectorInstance } from "../lib/connectors";
import { keep, said, type Said } from "../lib/i18n/said";
import { protect, rich } from "../lib/i18n/rich";
import { useT } from "../lib/i18n/useT";

import styles from "./ConnectorsSettings.module.css";
import settings from "./Settings.module.css";

const words = (e: unknown, fallback: Said): Said =>
  e instanceof ApiError && e.message ? e.message : fallback;

export function ConnectorCollections({ inst }: { inst: ConnectorInstance }) {
  const t = useT();
  const [listed, setListed] = useState<Collection[] | null>(null);
  const [failed, setFailed] = useState<Said | null>(null);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let live = true;
    api.connectorCollections(inst.id).then(
      (r) => {
        if (!live) return;
        setListed(r.collections);
        setFailed(null);
      },
      (e: unknown) => live && setFailed(words(e, keep("connectors.calendar.loadFailed"))),
    );
    return () => {
      live = false;
    };
  }, [inst.id, inst.generation, tries]);

  const list = (kind: "calendars" | "books") => {
    const of = (listed ?? []).filter((c) => c.path.startsWith(`${kind}/`));
    const head = `${inst.id}-${kind}-h`;
    if (listed === null) return null;
    return (
      <>
        <h4 className={settings.subhead} id={head}>
          {t(`connectors.calendar.${kind}`)}
        </h4>
        {of.length === 0 ? (
          <p className={settings.hint}>{t(`connectors.calendar.${kind}None`)}</p>
        ) : (
          <ul className={styles.names} aria-labelledby={head}>
            {of.map((c) => (
              <li key={c.path} className={styles.addressText}>
                {c.name}
                {(!c.write || c.shared) && (
                  <span className={`${styles.meta} ${styles.under}`}>
                    {t(c.write ? "connectors.calendar.shared" : "connectors.calendar.readOnly")}
                  </span>
                )}
              </li>
            ))}
          </ul>
        )}
      </>
    );
  };

  return (
    <div className={styles.read} data-testid="connector-collections">
      <p className={`${settings.callout} ${settings.calloutWarn}`} role="note">
        {rich(t("connectors.calendar.account", protect({ account: inst.account ?? "" })), [
          (s) => <b>{s}</b>,
        ])}
      </p>
      {failed ? (
        <div className={styles.actions}>
          <p className={settings.err} role="alert">
            {said(t, failed)}
          </p>
          <button
            type="button"
            className={settings.secBtnGhost}
            onClick={() => {
              setFailed(null);
              setTries((n) => n + 1);
            }}
          >
            {t("connectors.write.again")}
          </button>
        </div>
      ) : (
        listed === null && (
          <p className={settings.hint} role="status">
            {t("connectors.calendar.loading")}
          </p>
        )
      )}
      <p className={settings.hint}>{t(inst.may_change ? "connectors.calendar.all" : "connectors.calendar.allRead")}</p>
      {list("calendars")}
      {list("books")}
      <p className={settings.hint}>{t("connectors.calendar.what")}</p>
      {inst.may_change && <p className={settings.hint}>{t("connectors.calendar.whatChange")}</p>}
    </div>
  );
}
