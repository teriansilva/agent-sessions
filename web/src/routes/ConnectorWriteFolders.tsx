/** Where HQ may file in a storage connector (#2875): the folders the Commander chose, and a small
 *  browser of the account's own folders to choose from.
 *
 *  **None is chosen at first, and the account is named first**: a file written with a helper
 *  account lands where the Commander never sees it. Each choice is saved at once with the whole
 *  list and the generation the page showed; the server decides (`connectors/store.py`
 *  `set_write_folders`) and asks again at every write. Whether others see a folder, or it is gone,
 *  is read from the server when the card opens; that can fail on its own, and chosen folders can
 *  still be removed then. */
import { useEffect, useRef, useState } from "react";

import { ApiError, api } from "../lib/api";
import type { ConnectorInstance, WriteFolder, WriteFolderState } from "../lib/connectors";
import { keep, said, type Said } from "../lib/i18n/said";
import { protect, rich } from "../lib/i18n/rich";
import { useT } from "../lib/i18n/useT";

import styles from "./ConnectorsSettings.module.css";
import settings from "./Settings.module.css";

const words = (e: unknown, fallback: Said): Said =>
  e instanceof ApiError && e.message ? e.message : fallback;

const spaced = (path: string) => path.split("/").join(" / ");
const parent = (path: string) => path.split("/").slice(0, -1).join("/");
const last = (path: string) => path.split("/").at(-1) ?? "";

type Open = { path: string; shared: boolean; folders: WriteFolder[]; complete: boolean };

export function ConnectorWriteFolders({
  inst,
  busy,
  onChanged,
}: {
  inst: ConnectorInstance;
  busy: boolean;
  onChanged: () => Promise<void>;
}) {
  const t = useT();
  const chosen = inst.write_folders ?? [];
  const [path, setPath] = useState("");
  const [got, setGot] = useState<Open | null>(null);
  /** The folder on screen; null while the one just opened is still being read. */
  const open = got?.path === path ? got : null;
  const [states, setStates] = useState<Record<string, WriteFolderState>>({});
  const [failed, setFailed] = useState<Said | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [saving, setSaving] = useState(false);
  const [tries, setTries] = useState(0);
  const head = useRef<HTMLHeadingElement>(null);
  const here = useRef<HTMLParagraphElement>(null);

  useEffect(() => {
    let live = true;
    api.connectorWriteFolders(inst.id, path).then(
      (r) => {
        if (!live) return;
        setGot(r);
        setFailed(null);
      },
      (e: unknown) => live && setFailed(words(e, keep("connectors.write.loadFailed"))),
    );
    return () => {
      live = false;
    };
  }, [inst.id, inst.generation, path, tries]);

  const chosenKey = chosen.join("\n");
  useEffect(() => {
    if (!chosenKey) return;
    let live = true;
    api.connectorWriteFolderStates(inst.id).then(
      (r) => live && setStates(Object.fromEntries(r.chosen.map((s) => [s.path, s]))),
      (e: unknown) => live && setFailed(words(e, keep("connectors.write.loadFailed"))),
    );
    return () => {
      live = false;
    };
  }, [inst.id, inst.generation, chosenKey, tries]);

  const save = async (next: string[]) => {
    setSaving(true);
    setError(null);
    try {
      await api.setConnectorWriteFolders(inst.id, next, inst.generation);
    } catch (e) {
      setError(words(e, keep("connectors.common.failed")));
    } finally {
      await onChanged();
      setSaving(false);
      head.current?.focus(); // the button that was pressed is gone
    }
  };
  const go = (to: string) => {
    setFailed(null);
    setPath(to);
    here.current?.focus();
  };

  const locked = busy || saving;
  const note = (gone: boolean, shared: boolean) =>
    gone ? t("connectors.write.gone") : shared ? t("connectors.write.shared") : null;
  const row = (name: string, meta: string | null, button: React.ReactNode) => (
    <li key={name} className={styles.address}>
      <span className={styles.addressText}>
        {name}
        {meta && <span className={`${styles.meta} ${styles.under}`}>{meta}</span>}
      </span>
      {button}
    </li>
  );

  return (
    <div className={styles.read} data-testid="connector-write-folders">
      <h4 className={settings.subhead} id={`${inst.id}-write-h`} ref={head} tabIndex={-1}>
        {t("connectors.write.title")}
      </h4>
      <p className={`${settings.callout} ${settings.calloutWarn}`} role="note">
        {rich(t("connectors.write.account", protect({ account: inst.account ?? "" })), [
          (s) => <b>{s}</b>,
        ])}
      </p>
      {error && (
        <p className={settings.err} role="alert">
          {said(t, error)}
        </p>
      )}
      {chosen.length === 0 ? (
        <p className={settings.hint}>{t("connectors.write.none")}</p>
      ) : (
        <ul className={styles.recipients} aria-labelledby={`${inst.id}-write-h`}>
          {chosen.map((p) =>
            row(
              spaced(p),
              note(states[p]?.gone ?? false, states[p]?.shared ?? false),
              <button
                type="button"
                className={settings.secBtnGhost}
                disabled={locked}
                aria-label={t("connectors.write.removeOne", { folder: spaced(p) })}
                onClick={() => void save(chosen.filter((x) => x !== p))}
              >
                {t("connectors.common.remove")}
              </button>,
            ),
          )}
        </ul>
      )}
      <p className={settings.hint}>{t("connectors.write.what")}</p>

      <h4 className={settings.subhead} id={`${inst.id}-browse-h`}>
        {t("connectors.write.add")}
      </h4>
      <p className={styles.addressText} ref={here} tabIndex={-1} data-testid="write-folders-here">
        {path ? `${t("connectors.write.top")} / ${spaced(path)}` : t("connectors.write.top")}
        {open?.shared && (
          <span className={`${styles.meta} ${styles.under}`}>{t("connectors.write.shared")}</span>
        )}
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
        open === null && (
          <p className={settings.hint} role="status">
            {t("connectors.write.loading")}
          </p>
        )
      )}
      {open !== null && open.folders.length === 0 && (
        <p className={settings.hint}>{t("connectors.write.empty")}</p>
      )}
      {open !== null && open.folders.length > 0 && (
        <ul className={styles.recipients} aria-labelledby={`${inst.id}-browse-h`}>
          {open.folders.map((f) =>
            row(
              f.name,
              [
                chosen.includes(f.path) ? t("connectors.write.added") : null,
                f.shared ? t("connectors.write.shared") : null,
              ]
                .filter(Boolean)
                .join(" · ") || null,
              <button
                type="button"
                className={settings.secBtnGhost}
                disabled={locked}
                aria-label={t("connectors.write.openOne", { folder: f.name })}
                onClick={() => go(f.path)}
              >
                {t("connectors.write.open")}
              </button>,
            ),
          )}
        </ul>
      )}
      {open !== null && !open.complete && (
        <p className={settings.hint}>{t("connectors.write.more")}</p>
      )}
      {path && (
        <div className={styles.actions}>
          <button
            type="button"
            className={settings.secBtnGhost}
            disabled={locked}
            onClick={() => go(parent(path))}
          >
            {t("connectors.write.back")}
          </button>
          {open !== null &&
            (chosen.includes(path) ? (
              <p className={settings.hint}>{t("connectors.write.hereAdded")}</p>
            ) : (
              <button
                type="button"
                className={settings.secBtn}
                disabled={locked}
                onClick={() => void save([...chosen, path])}
              >
                {t("connectors.write.choose", { folder: last(path) })}
              </button>
            ))}
        </div>
      )}
    </div>
  );
}
