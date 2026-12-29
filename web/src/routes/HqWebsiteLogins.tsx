/** The websites HQ may sign in to (#2909, epic #2494 P9), part of Settings → AI → HQ → Websites.
 *  The server owns the list and seals each password for the address of its sign-in page; no answer
 *  ever holds one, so changing a website shows an empty field that keeps the saved one. Not shown
 *  while the server's version doesn't offer signing in. */
import { useCallback, useEffect, useRef, useState } from "react";
import { useBrand } from "../app/brand";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import { ApiError, api } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { HqWebsiteLogin, HqWebsiteLoginDraft, HqWebsiteLogins as Logins } from "../types/hq";
import styles from "./Settings.module.css";

type Offered = Extract<Logins, { approved: true }>;

function offered(v: unknown): Offered | null {
  const a = v as Offered | null;
  return a && typeof a === "object" && a.approved === true && Array.isArray(a.sites) ? a : null;
}

/** The host a password typed for `url` goes to, "" while that isn't an address yet. */
function hostOf(url: string): string {
  try {
    const u = new URL(url.includes("://") ? url.trim() : `https://${url.trim()}`);
    return u.protocol === "https:" ? u.host : "";
  } catch {
    return "";
  }
}

function Editor({
  site,
  busy,
  onSave,
  onCancel,
}: {
  site: HqWebsiteLogin | null;
  busy: boolean;
  onSave: (draft: HqWebsiteLoginDraft) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const product = useBrand().name;
  const [name, setName] = useState(site?.name ?? "");
  const [url, setUrl] = useState(site?.url ?? "");
  const [account, setAccount] = useState(site?.account ?? "");
  const [password, setPassword] = useState("");
  const [also, setAlso] = useState(site?.also.join("\n") ?? "");
  const host = hostOf(url);
  // The saved one stays only for the address it was saved for.
  const kept = site !== null && !site.needs_password && host !== "" && host === hostOf(site.url);
  const ready = name.trim() !== "" && host !== "" && account.trim() !== "" && (password !== "" || kept);
  return (
    <form
      className={styles.initiativeEditor}
      data-testid="hq-login-editor"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        if (!ready || busy) return;
        onSave({
          name: name.trim(),
          url: url.trim(),
          account: account.trim(),
          password: password === "" ? null : password,
          also: also.split(/[\s,]+/).filter(Boolean),
        });
      }}
    >
      <label className={styles.aiField}>
        <span className={styles.aiFieldLabel}>{t("hqSettings.logins.name")}</span>
        <input className={styles.aiInput} value={name} maxLength={80} autoFocus
          onChange={(e) => setName(e.currentTarget.value)} />
      </label>
      <label className={styles.aiField}>
        <span className={styles.aiFieldLabel}>{t("hqSettings.logins.url")}</span>
        <input className={styles.aiInput} value={url} maxLength={500} inputMode="url" spellCheck={false}
          autoCapitalize="none" onChange={(e) => setUrl(e.currentTarget.value)} />
      </label>
      <label className={styles.aiField}>
        <span className={styles.aiFieldLabel}>{t("hqSettings.logins.account")}</span>
        <input className={styles.aiInput} value={account} maxLength={200} spellCheck={false}
          autoCapitalize="none" autoComplete="off" data-1p-ignore="true" data-lpignore="true"
          data-bwignore="true" onChange={(e) => setAccount(e.currentTarget.value)} />
      </label>
      <label className={styles.aiField}>
        <span className={styles.aiFieldLabel}>{t("hqSettings.logins.password")}</span>
        <input className={styles.aiInput} type="password" value={password} maxLength={512}
          autoComplete="new-password" data-1p-ignore="true" data-lpignore="true" data-bwignore="true"
          data-form-type="other" onChange={(e) => setPassword(e.currentTarget.value)} />
        <span className={styles.fieldNote}>
          {kept ? t("hqSettings.logins.passwordKept") : t("hqSettings.logins.passwordNote")}
        </span>
      </label>
      <label className={styles.aiField}>
        <span className={styles.aiFieldLabel}>{t("hqSettings.logins.also")}</span>
        <textarea className={styles.aiInput} value={also} rows={2} spellCheck={false} autoCapitalize="none"
          onChange={(e) => setAlso(e.currentTarget.value)} />
        <span className={styles.fieldNote}>{t("hqSettings.logins.alsoNote")}</span>
      </label>
      <p className={styles.hint}>
        {host === ""
          ? t("hqSettings.logins.goesTo", { product })
          : rich(t("hqSettings.logins.goesToHost", { product, host }), [(s) => <b>{s}</b>])}
      </p>
      <div className={styles.twofaActions}>
        <button type="submit" className={styles.secBtn} disabled={!ready || busy}>
          {t("hqSettings.logins.save")}
        </button>
        <button type="button" className={styles.secBtnGhost} disabled={busy} onClick={onCancel}>
          {t("hqSettings.logins.cancel")}
        </button>
      </div>
    </form>
  );
}

export function HqWebsiteLogins() {
  const t = useT();
  const product = useBrand().name;
  const live = useRef(true);
  const [state, setState] = useState<Offered | null>(null);
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [stale, setStale] = useState(false);
  const [editing, setEditing] = useState<HqWebsiteLogin | "new" | null>(null);
  const [removing, setRemoving] = useState<{ site: HqWebsiteLogin; from: HTMLElement } | null>(null);

  const load = useCallback(async () => {
    try {
      const next = offered(await api.hqWebsiteLogins());
      if (!live.current) return;
      setState(next);
      setReadError(false);
    } catch (e) {
      // An older server has no such route; that is "not offered", not a failure.
      if (live.current && e instanceof ApiError && e.status >= 500) setReadError(true);
    }
  }, []);

  useEffect(() => {
    live.current = true;
    // The first read of a server setting: every setState in it lands after an await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    return () => {
      live.current = false;
    };
  }, [load]);

  const reload = () => {
    setError(null);
    setStale(false);
    setEditing(null);
    void load();
  };

  const write = (send: () => Promise<Logins>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        const next = offered(await send());
        if (!live.current) return;
        if (next) setState(next);
        setEditing(null);
      } catch (e) {
        if (!live.current) return;
        if (e instanceof ApiError && e.status === 409) {
          setStale(true);
          setError(keep("hqSettings.logins.stale"));
        } else setError(e instanceof Error ? e.message : keep("hqSettings.logins.saveFailed"));
      } finally {
        if (live.current) {
          setBusy(false);
          setRemoving(null);
        }
      }
    })();
  };

  if (!state && !readError) return null;
  const off = busy || stale || !state || state.unreadable || editing !== null;
  const save = (site: HqWebsiteLogin | null, draft: HqWebsiteLoginDraft) => {
    if (!state) return;
    const sent = { ...draft, revision: state.revision };
    write(() => (site ? api.changeHqWebsiteLogin(site.id, sent) : api.addHqWebsiteLogin(sent)));
  };

  return (
    <div data-testid="hq-logins" role="group" aria-labelledby="hq-logins-h">
      <h3 id="hq-logins-h" className={styles.aiFieldLabel}>{t("hqSettings.logins.title")}</h3>
      {(readError || state?.unreadable) && (
        <div role="alert" className={styles.err}>
          <p>{t("hqSettings.logins.readFailed")}</p>
          <button type="button" className={styles.secBtnGhost} onClick={reload}>
            {t("hqSettings.logins.reload")}
          </button>
        </div>
      )}
      {state && !state.unreadable && (
        <>
          <p className={styles.hint}>{rich(t("hqSettings.logins.hint", { product }), [(s) => <b>{s}</b>])}</p>
          <p className={styles.hint}>{t("hqSettings.logins.goesOut")}</p>
          {state.sites.length === 0 && <p className={styles.hint}>{t("hqSettings.logins.empty")}</p>}
          <ul className={styles.initiativeList} aria-label={t("hqSettings.logins.title")}>
            {state.sites.map((s) => (
              <li key={s.id} className={styles.initiativeItem} data-testid="hq-login">
                <span className={styles.authorityName}>{s.name}</span>
                <span className={styles.initiativeMeta}>{[s.url, s.account].join(" · ")}</span>
                {s.also.length > 0 && (
                  <span className={styles.initiativeMeta}>
                    {t("hqSettings.logins.alsoList", { addresses: s.also.join(", ") })}
                  </span>
                )}
                {s.needs_password && (
                  <p role="alert" className={styles.err}>{t("hqSettings.logins.needsPassword")}</p>
                )}
                {editing !== null && editing !== "new" && editing.id === s.id ? (
                  <Editor site={s} busy={busy} onSave={(d) => save(s, d)} onCancel={() => setEditing(null)} />
                ) : (
                  <div className={styles.twofaActions}>
                    <button type="button" className={styles.secBtnGhost} disabled={off}
                      aria-label={t("hqSettings.logins.editNamed", { name: s.name })}
                      onClick={() => setEditing(s)}>
                      {t("hqSettings.logins.edit")}
                    </button>
                    <button type="button" className={styles.secBtnGhost} disabled={off}
                      aria-label={t("hqSettings.logins.removeNamed", { name: s.name })}
                      onClick={(e) => setRemoving({ site: s, from: e.currentTarget })}>
                      {t("hqSettings.logins.remove")}
                    </button>
                  </div>
                )}
              </li>
            ))}
          </ul>
          {editing === "new" ? (
            <Editor site={null} busy={busy} onSave={(d) => save(null, d)} onCancel={() => setEditing(null)} />
          ) : (
            <div className={styles.twofaActions}>
              <button type="button" className={styles.secBtn} disabled={off} onClick={() => setEditing("new")}>
                {t("hqSettings.logins.add")}
              </button>
            </div>
          )}
        </>
      )}
      {error && (
        <div role="alert" className={styles.err} data-testid="hq-logins-error">
          <p>{said(t, error)}</p>
          {stale && (
            <button type="button" className={styles.secBtnGhost} onClick={reload}>
              {t("hqSettings.logins.reload")}
            </button>
          )}
        </div>
      )}
      {removing && state && (
        <ConfirmDialog
          tag={t("hqSettings.logins.removeTag")}
          title={t("hqSettings.logins.removeTitle", { name: removing.site.name })}
          confirmLabel={t("hqSettings.logins.remove")}
          danger
          busy={busy}
          onCancel={() => setRemoving(null)}
          onConfirm={() => write(() => api.removeHqWebsiteLogin(removing.site.id, state.revision))}
          returnFocusTo={removing.from}
          fallbackFocusSelector="[data-testid='hq-logins'] button"
        >
          <p className={styles.hint}>{t("hqSettings.logins.removeBody")}</p>
        </ConfirmDialog>
      )}
    </div>
  );
}
