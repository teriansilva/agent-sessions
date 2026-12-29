import { useCallback, useEffect, useState } from "react";
import { useBrand } from "../../app/brand";
import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { nowSeconds, type ShareList } from "../../lib/shareFormat";
import settingsCss from "../../routes/Settings.module.css";
import dlg from "../HudDialog.module.css";
import { ReplyShareList } from "./ReplyShareList";
import { ShareRow } from "./ShareRow";
import styles from "./Shares.module.css";

function message(e: unknown, fallback: Said): Said {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

/** Settings → Sharing (#1404 P4, mockup A3): every live public link, with Revoke and Revoke all.
 *  Links are made from a session's **Share publicly…**; this page only lists and ends them. In
 *  `AUTH_MODE=none` nothing new can be made, but links from before the switch are still listed
 *  here so they can be ended. */
export function SharingSettings() {
  const t = useT();
  const brand = useBrand();
  const [list, setList] = useState<ShareList | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmAll, setConfirmAll] = useState(false);
  const [now, setNow] = useState(nowSeconds);

  const reload = useCallback(
    () =>
      api
        .shares()
        .then((r) => {
          setList(r);
          setNow(nowSeconds());
        })
        .catch((e: unknown) => setError(message(e, keep("sharing.settings.loadFailed")))),
    [],
  );
  useEffect(() => {
    void reload();
  }, [reload]);

  const revoke = async (shareId: string) => {
    setBusy(shareId);
    setError(null);
    try {
      await api.revokeShare(shareId);
    } catch (e) {
      setError(message(e, keep("sharing.revokeOneFailed")));
    } finally {
      setBusy(null);
      await reload();
    }
  };

  const revokeAll = async () => {
    setBusy("*");
    setError(null);
    try {
      await api.revokeAllShares();
      setConfirmAll(false);
    } catch (e) {
      setError(message(e, keep("sharing.settings.revokeAllFailed")));
    } finally {
      setBusy(null);
      await reload();
    }
  };

  const shares = list?.shares ?? [];
  return (
    <section className={settingsCss.section} aria-labelledby="sharing-h" data-testid="sharing-settings">
      <div className={styles.settingsHead}>
        <h2 id="sharing-h">
          {list
            ? t("sharing.settings.heading", { n: String(shares.length) })
            : t("sharing.settings.headingLoading")}
        </h2>
        {shares.length > 0 && !confirmAll && (
          <button type="button" className={styles.revoke} onClick={() => setConfirmAll(true)}>
            {t("sharing.settings.revokeAll")}
          </button>
        )}
      </div>
      {confirmAll && (
        <div className={styles.confirm} role="group" aria-label={t("sharing.settings.confirmAria")}>
          <span>
            {t("sharing.settings.confirm", { count: shares.length, n: String(shares.length) })}
          </span>
          <button
            type="button"
            className={styles.revoke}
            disabled={busy === "*"}
            onClick={() => void revokeAll()}
          >
            {busy === "*" ? t("sharing.revoking") : t("sharing.settings.revokeAllLinks")}
          </button>
          <button type="button" className={dlg.cancel} onClick={() => setConfirmAll(false)}>
            {t("sharing.settings.keep")}
          </button>
        </div>
      )}
      <p className={settingsCss.hint}>
        {rich(t("sharing.settings.hint", protect({ product: brand.name })), [(x) => <b>{x}</b>])}
      </p>
      {list?.available === false && (
        <p className={dlg.error} role="note">
          {list.reason}
        </p>
      )}
      {error && (
        <p className={dlg.error} role="alert">
          {said(t, error)}
        </p>
      )}
      {list && shares.length === 0 && <p className={dlg.muted}>{t("sharing.settings.empty")}</p>}
      {shares.length > 0 && (
        <ul className={styles.rows}>
          {shares.map((s) => (
            <ShareRow
              key={s.share_id}
              share={s}
              now={now}
              showTitle
              busy={busy === s.share_id || busy === "*"}
              onRevoke={() => void revoke(s.share_id)}
              onGuardrailsSaved={() => void reload()}
            />
          ))}
        </ul>
            )}
      <ReplyShareList />
    </section>
  );
}
