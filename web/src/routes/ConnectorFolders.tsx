/** A mailbox connector's folders (#2869): which ones HQ may read.
 *
 *  **The Commander ticks each folder; none is ticked at first.** The list is what the mail server
 *  names now, so it is read when the card opens and can fail on its own: saved ticks stay visible
 *  and can still be removed then. Each tick is saved at once with the whole list and the
 *  generation the page showed; the server decides (`connectors/store.py` `set_folders`) and checks
 *  the folder again at every read. */
import { useEffect, useState } from "react";

import { useBrand } from "../app/brand";
import { ApiError, api } from "../lib/api";
import type { ConnectorInstance, MailFolder } from "../lib/connectors";
import { keep, said, type Said } from "../lib/i18n/said";
import { rich } from "../lib/i18n/rich";
import { useT } from "../lib/i18n/useT";

import styles from "./ConnectorsSettings.module.css";
import settings from "./Settings.module.css";

const words = (e: unknown, fallback: Said): Said =>
  e instanceof ApiError && e.message ? e.message : fallback;

export function ConnectorFolders({
  inst,
  busy,
  onChanged,
}: {
  inst: ConnectorInstance;
  busy: boolean;
  onChanged: () => Promise<void>;
}) {
  const t = useT();
  const product = useBrand().name;
  const [listed, setListed] = useState<MailFolder[] | null>(null);
  const [failed, setFailed] = useState<Said | null>(null);
  const [error, setError] = useState<Said | null>(null);
  /** The folder being saved, with the position asked for: the tick moves when tapped. */
  const [saving, setSaving] = useState<{ name: string; wake: boolean; on: boolean } | null>(null);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let live = true;
    api.connectorFolders(inst.id).then(
      (r) => {
        if (!live) return;
        setListed(r.folders);
        setFailed(null);
      },
      (e: unknown) => live && setFailed(words(e, keep("connectors.folders.loadFailed"))),
    );
    return () => {
      live = false;
    };
  }, [inst.id, inst.generation, tries]);

  const ticked = inst.folders ?? [];
  const names = new Set((listed ?? []).map((f) => f.name));
  const rows = [
    ...(listed ?? []).map((f) => ({ ...f, missing: false })),
    ...ticked
      .filter((f) => !names.has(f.name))
      .map((f) => ({ name: f.name, label: f.label, missing: listed !== null })),
  ];

  /** One box moved: a folder's own tick, or (`wake`) whether new mail there wakes HQ. */
  const toggle = async (name: string, wake: boolean, on: boolean) => {
    setSaving({ name, wake, on });
    setError(null);
    const now = ticked.map((f) => ({ name: f.name, wake: f.wake }));
    const next = wake
      ? now.map((f) => (f.name === name ? { ...f, wake: on } : f))
      : [...now.filter((f) => f.name !== name), ...(on ? [{ name, wake: false }] : [])];
    try {
      await api.setConnectorFolders(inst.id, next, inst.generation);
    } catch (e) {
      setError(words(e, keep("connectors.common.failed")));
    } finally {
      await onChanged();
      setSaving(null);
    }
  };

  return (
    <div className={styles.read} data-testid="connector-folders">
      <h4 className={settings.subhead} id={`${inst.id}-folders-h`}>
        {t("connectors.folders.title")}
      </h4>
      <p className={`${settings.callout} ${settings.calloutWarn}`} role="note">
        {rich(t("connectors.folders.advice"), [(s) => <b>{s}</b>])}
      </p>
      {error && (
        <p className={settings.err} role="alert">
          {said(t, error)}
        </p>
      )}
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
            {t("connectors.folders.again")}
          </button>
        </div>
      ) : (
        listed === null && (
          <p className={settings.hint} role="status">
            {t("connectors.folders.loading")}
          </p>
        )
      )}
      {listed !== null && rows.length === 0 && (
        <p className={settings.hint}>{t("connectors.folders.none")}</p>
      )}
      {rows.length > 0 && (
        <ul className={styles.recipients} aria-labelledby={`${inst.id}-folders-h`}>
          {rows.map((f) => {
            const tick = ticked.find((x) => x.name === f.name);
            const shown = (wake: boolean, now: boolean) =>
              saving?.name === f.name && saving.wake === wake ? saving.on : now;
            return (
              <li key={f.name} className={styles.recipient}>
                <label className={settings.aiToggle}>
                  <input
                    type="checkbox"
                    checked={shown(false, tick !== undefined)}
                    disabled={busy || saving !== null}
                    onChange={(e) => void toggle(f.name, false, e.target.checked)}
                  />
                  <span className={styles.addressText}>
                    {f.label}
                    {f.missing && (
                      <span className={styles.meta}> · {t("connectors.folders.missing")}</span>
                    )}
                  </span>
                </label>
                {tick && (
                  <label className={settings.aiToggle}>
                    <input
                      type="checkbox"
                      checked={shown(true, tick.wake)}
                      disabled={busy || saving !== null}
                      onChange={(e) => void toggle(f.name, true, e.target.checked)}
                      aria-label={t("connectors.folders.wakeFor", { folder: f.label })}
                    />
                    <span className={styles.meta}>{t("connectors.folders.wake")}</span>
                  </label>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {ticked.length > 0 && <p className={settings.hint}>{t("connectors.folders.wakeNote")}</p>}
      <p className={settings.hint}>
        {ticked.length > 0 ? t("connectors.folders.leaves", { product }) : t("connectors.folders.noneTicked")}
      </p>
    </div>
  );
}
