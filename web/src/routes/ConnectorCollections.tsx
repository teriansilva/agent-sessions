/** A calendar connector's calendars and address books (#2881): which ones HQ reads, and in which it
 *  may also add and change entries.
 *
 *  **The Commander picks each one; none is picked at first, and the account is named first**: a
 *  helper account has calendars of its own. The list is what the server names now, read when the
 *  card opens; that can fail on its own, and what was picked stays visible and can still be taken
 *  back then. Each box is saved at once with the whole choice and the generation the page showed;
 *  the server decides (`connectors/store.py` `set_collections`) and asks again at every request. */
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

type Row = Collection & { gone: boolean };

export function ConnectorCollections({
  inst,
  busy,
  onChanged,
}: {
  inst: ConnectorInstance;
  busy: boolean;
  onChanged: () => Promise<void>;
}) {
  const t = useT();
  const [listed, setListed] = useState<Collection[] | null>(null);
  const [failed, setFailed] = useState<Said | null>(null);
  const [error, setError] = useState<Said | null>(null);
  /** The box being saved, with the position asked for: it moves when tapped. */
  const [saving, setSaving] = useState<{ path: string; change: boolean; on: boolean } | null>(null);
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

  const picked = inst.collections ?? [];
  const there = new Set((listed ?? []).map((c) => c.path));
  const rows: Row[] = [
    ...(listed ?? []).map((c) => ({ ...c, gone: false })),
    ...picked
      .filter((c) => !there.has(c.path))
      .map((c) => ({ ...c, shared: false, gone: listed !== null })),
  ];

  const toggle = async (path: string, change: boolean, on: boolean) => {
    setSaving({ path, change, on });
    setError(null);
    const rest = picked.map((c) => ({ path: c.path, write: c.write })).filter((c) => c.path !== path);
    // Changing needs reading; no longer reading is no longer anything.
    const next = change || on ? [...rest, { path, write: change && on }] : rest;
    try {
      await api.setConnectorCollections(inst.id, next, inst.generation);
    } catch (e) {
      setError(words(e, keep("connectors.common.failed")));
    } finally {
      await onChanged();
      setSaving(null);
    }
  };

  const list = (kind: "calendars" | "books") => {
    const of = rows.filter((c) => c.path.startsWith(`${kind}/`));
    const head = `${inst.id}-${kind}-h`;
    return (
      <>
        <h4 className={settings.subhead} id={head}>
          {t(`connectors.calendar.${kind}`)}
        </h4>
        {listed !== null && of.length === 0 && (
          <p className={settings.hint}>{t(`connectors.calendar.${kind}None`)}</p>
        )}
        {of.length > 0 && (
          <ul className={styles.recipients} aria-labelledby={head}>
            {of.map((c) => {
              const tick = picked.find((x) => x.path === c.path);
              const readOnly = !c.write && !c.gone && there.has(c.path);
              const shown = (change: boolean, now: boolean) =>
                saving?.path === c.path && saving.change === change ? saving.on : now;
              const box = (change: boolean, off: boolean) => (
                <label className={settings.aiToggle}>
                  <input
                    type="checkbox"
                    checked={shown(change, change ? !!tick?.write : !!tick)}
                    disabled={busy || saving !== null || off}
                    onChange={(e) => void toggle(c.path, change, e.target.checked)}
                    aria-label={t(change ? "connectors.calendar.changeOne" : "connectors.calendar.readOne", {
                      name: c.name,
                    })}
                  />
                  <span>{t(change ? "connectors.calendar.change" : "connectors.calendar.read")}</span>
                </label>
              );
              const note = c.gone
                ? t("connectors.calendar.gone")
                : readOnly
                  ? t("connectors.calendar.readOnly")
                  : c.shared
                    ? t("connectors.calendar.shared")
                    : null;
              return (
                <li key={c.path} className={`${styles.address} ${styles.pick}`}>
                  <span className={styles.addressText}>
                    {c.name}
                    {note && <span className={`${styles.meta} ${styles.under}`}>{note}</span>}
                  </span>
                  <span className={styles.boxes}>
                    {box(false, false)}
                    {inst.may_change && !c.gone && box(true, !tick?.write && readOnly)}
                  </span>
                </li>
              );
            })}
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
      {picked.length === 0 && <p className={settings.hint}>{t("connectors.calendar.none")}</p>}
      {list("calendars")}
      {list("books")}
      <p className={settings.hint}>{t("connectors.calendar.what")}</p>
      {inst.may_change && <p className={settings.hint}>{t("connectors.calendar.whatChange")}</p>}
    </div>
  );
}
