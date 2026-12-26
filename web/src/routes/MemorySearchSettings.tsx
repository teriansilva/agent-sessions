import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { MEMORY_PATH } from "../lib/routes";
import type { MemorySearchSettings as Saved } from "../types/memory";
import styles from "./Settings.module.css";
import buttons from "../components/ui/actionButton.module.css";

/** Shared by HQ and all project notebooks; testing a draft leaves the active index in use. */
export function MemorySearchSettings() {
  const t = useT();
  const [saved, setSaved] = useState<Saved | null>(null);
  const [url, setUrl] = useState("");
  const [model, setModel] = useState("");
  const [key, setKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said>("");
  const [message, setMessage] = useState<Said>("");
  const [tested, setTested] = useState(false);
  const [health, setHealth] = useState<Said>(keep("aiSettings.memory.healthLoading"));
  const generation = useRef(0);
  useEffect(() => {
    let live = true;
    api.memorySearchSettings().then(value => {
      if (live) { setSaved(value); setUrl(value.base_url); setModel(value.model); }
    }).catch(e => { if (live) setError(e instanceof Error ? e.message : keep("aiSettings.memory.loadFailed")); });
    const refreshHealth = () => api.memorySearchStatus().then(value => {
      if (live) setHealth(value.purge_overdue ? keep("aiSettings.memory.healthOverdue") : value.state === "ready" ? keep("aiSettings.memory.healthReady") : value.state === "keyword-only" ? keep("aiSettings.memory.healthKeyword") : keep("aiSettings.memory.healthState", { state: value.state }));
    }).catch(() => { if (live) setHealth(keep("aiSettings.memory.healthUnavailable")); });
    void refreshHealth();
    const timer = window.setInterval(() => { if (document.visibilityState !== "hidden") void refreshHealth(); }, 15_000);
    // Invalidate all request generations on unmount, including ones started after this effect.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    return () => { live = false; window.clearInterval(timer); generation.current++; };
  }, []);
  const changed = () => { generation.current++; setTested(false); setMessage(""); setError(""); };
  const body = () => ({ base_url: url, model, ...(clearKey ? { api_key: null } : key.trim() ? { api_key: key } : {}) });
  const run = async (action: "test" | "save") => {
    const id = ++generation.current;
    setBusy(true); setError(""); setMessage("");
    try {
      if (action === "test") {
        const value = await api.testMemorySearch(body());
        if (id === generation.current) { setMessage(value.detail); setTested(value.ok); }
      } else {
        const value = await api.setMemorySearchSettings(body());
        if (id === generation.current) {
          setSaved(value); setUrl(value.base_url); setModel(value.model); setKey(""); setClearKey(false);
          setMessage(value.configured && value.vectors?.available !== false ? keep("aiSettings.memory.savedSemantic") : keep("aiSettings.memory.savedKeyword"));
        }
      }
    } catch (e) { if (id === generation.current) setError(e instanceof Error ? e.message : keep("aiSettings.memory.requestFailed")); }
    finally { if (id === generation.current) setBusy(false); }
  };
  return <section className={styles.section} aria-labelledby="memory-search-h" data-testid="memory-search-settings">
    <h2 id="memory-search-h">{t("aiSettings.memory.title")}</h2>
    <p className={styles.hint}>{t("aiSettings.memory.intro")}</p>
    <p className={styles.hint} role="status">{said(t, health)}</p>
    {saved?.vectors?.available === false && <p className={styles.hint}>{t("aiSettings.memory.vectorsUnavailable")}</p>}
    <div className={styles.aiField}>
      <label className={styles.aiFieldLabel} htmlFor="memory-search-url">{t("aiSettings.memory.endpoint")}</label>
      <input id="memory-search-url" className={styles.aiInput} type="url" placeholder={t("aiSettings.memory.endpointPlaceholder")} value={url} disabled={!saved || busy} onChange={e => { changed(); setUrl(e.target.value); }} />
    </div>
    <div className={styles.aiField}>
      <label className={styles.aiFieldLabel} htmlFor="memory-search-model">{t("aiSettings.memory.model")}</label>
      <input id="memory-search-model" className={styles.aiInput} value={model} disabled={!saved || busy} onChange={e => { changed(); setModel(e.target.value); }} />
    </div>
    <div className={styles.aiField}>
      <label className={styles.aiFieldLabel} htmlFor="memory-search-key">{t("aiSettings.memory.key")}</label>
      <input id="memory-search-key" className={styles.aiInput} type="password" autoComplete="new-password" value={key} placeholder={saved?.api_key_set ? t("aiSettings.memory.keySaved") : t("aiSettings.memory.keyNone")} disabled={!saved || busy || clearKey} onChange={e => { changed(); setKey(e.target.value); }} />
    </div>
    {saved?.api_key_set && <label className={styles.aiToggle}><input type="checkbox" checked={clearKey} disabled={busy} onChange={e => { changed(); setClearKey(e.target.checked); }} /><span>{t("aiSettings.memory.clearKey")}</span></label>}
    {saved?.needs_reentry && <p className={styles.err} role="alert">{t("aiSettings.memory.reentry")}</p>}
    <p className={styles.hint}>{t("aiSettings.memory.egress")}</p>
    <div className={styles.aiActions}>
      <button type="button" className={buttons.ghost} disabled={!saved || busy || !url || !model || saved.vectors?.available === false} onClick={() => void run("test")}>{busy ? t("aiSettings.memory.working") : t("aiSettings.memory.test")}</button>
      <button type="button" className={buttons.primary} disabled={!saved || busy} onClick={() => void run("save")}>{t("aiSettings.memory.save")}</button>
    </div>
    {message && <p className={styles.hint} role="status">{said(t, message)}</p>}
    {!tested && (url !== saved?.base_url || model !== saved?.model || !!key || clearKey) && <p className={styles.hint}>{t("aiSettings.memory.draftChanged")}</p>}
    {error && <p className={styles.err} role="alert">{said(t, error)}</p>}
    <p className={styles.hint}><Link to={`${MEMORY_PATH}?project=_hq`}>{t("aiSettings.memory.manage")}</Link></p>
    <p className={styles.hint}>{t("aiSettings.memory.noTools")}</p>
  </section>;
}
