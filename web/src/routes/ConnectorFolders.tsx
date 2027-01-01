/** A mailbox connector's folders (#2869, #3039). **HQ reads all of them; there is nothing to pick.**
 *  The one choice is whose new mail wakes HQ, because that decides when HQ starts by itself. The
 *  list is what the mail server names now, so it is read when the card opens and can fail on its
 *  own: folders that wake HQ stay visible and can still be switched off then. Each switch is saved
 *  at once with the whole list and the generation the page showed (`connectors/store.py`
 *  `set_wake_folders`). */
import { useEffect, useState } from "react";

import { useBrand } from "../app/brand";
import { ApiError, api } from "../lib/api";
import type { ConnectorInstance, MailFolder } from "../lib/connectors";
import { keep, said, type Said } from "../lib/i18n/said";
import { rich } from "../lib/i18n/rich";
import { useT } from "../lib/i18n/useT";

import styles from "./ConnectorsSettings.module.css";
import settings from "./Settings.module.css";

/** How many folders the card shows before *Show all*. */
const SHOWN = 8;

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
  const [saving, setSaving] = useState<{ name: string; on: boolean } | null>(null);
  const [all, setAll] = useState(false);
  const [cut, setCut] = useState(false);
  const [tries, setTries] = useState(0);

  useEffect(() => {
    let live = true;
    api.connectorFolders(inst.id).then(
      (r) => {
        if (!live) return;
        setListed(r.folders);
        setCut(r.cut === true);
        setFailed(null);
      },
      (e: unknown) => live && setFailed(words(e, keep("connectors.folders.loadFailed"))),
    );
    return () => {
      live = false;
    };
  }, [inst.id, inst.generation, tries]);

  const waking = inst.folders ?? [];
  const names = new Set((listed ?? []).map((f) => f.name));
  const wakes = (name: string) => waking.some((f) => f.name === name);
  // Those that wake HQ first, so none hides behind *Show all*.
  const rows = [
    ...waking.map((f) => ({ ...f, missing: listed !== null && !names.has(f.name) })),
    ...(listed ?? []).filter((f) => !wakes(f.name)).map((f) => ({ ...f, missing: false })),
  ];
  const shown = all ? rows : rows.slice(0, Math.max(SHOWN, waking.length));

  const toggle = async (name: string, on: boolean) => {
    setSaving({ name, on });
    setError(null);
    const rest = waking.map((f) => f.name).filter((n) => n !== name);
    try {
      await api.setConnectorWake(inst.id, on ? [...rest, name] : rest, inst.generation);
    } catch (e) {
      setError(words(e, keep("connectors.common.failed")));
    } finally {
      await onChanged();
      setSaving(null);
    }
  };

  return (
    <div className={styles.read} data-testid="connector-folders">
      <p className={settings.hint}>
        {rich(t("connectors.folders.all"), [(s) => <b>{s}</b>])}
      </p>
      <h4 className={settings.subhead} id={`${inst.id}-folders-h`}>
        {t("connectors.folders.title")}
      </h4>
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
          {shown.map((f) => (
            <li key={f.name} className={styles.recipient}>
              <label className={settings.aiToggle}>
                <input
                  type="checkbox"
                  checked={saving?.name === f.name ? saving.on : wakes(f.name)}
                  disabled={busy || saving !== null}
                  onChange={(e) => void toggle(f.name, e.target.checked)}
                  aria-label={t("connectors.folders.wakeFor", { folder: f.label })}
                />
                <span className={styles.addressText}>
                  {f.label}
                  {f.missing && (
                    <span className={styles.meta}> · {t("connectors.folders.missing")}</span>
                  )}
                </span>
              </label>
            </li>
          ))}
        </ul>
      )}
      {shown.length < rows.length && (
        <div className={styles.actions}>
          <button type="button" className={settings.secBtnGhost} onClick={() => setAll(true)}>
            {t("connectors.folders.showAll", { count: rows.length })}
          </button>
        </div>
      )}
      {cut && all && <p className={settings.hint}>{t("connectors.folders.cut")}</p>}
      <p className={settings.hint}>{t("connectors.folders.wakeNote")}</p>
      <p className={settings.hint}>{t("connectors.folders.leaves", { product })}</p>
    </div>
  );
}
