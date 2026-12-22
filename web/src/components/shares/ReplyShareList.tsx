import { useCallback, useEffect, useState } from "react";
import { ApiError, api } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { createdLabel, expiryChip, nowSeconds, type ReplyShare } from "../../lib/shareFormat";
import dlg from "../HudDialog.module.css";
import styles from "./Shares.module.css";

type T = (id: string, values?: Record<string, unknown>) => string;

function message(e: unknown, fallback: Said): Said {
  return e instanceof ApiError && e.message ? e.message : fallback;
}

function opened(t: T, s: ReplyShare, now: number): string {
  if (!s.open_count) return t("sharing.replyList.notOpened");
  const ago = s.last_opened_at ? Math.max(0, Math.round((now - s.last_opened_at) / 60)) : null;
  const n = String(s.open_count);
  if (ago == null || ago >= 60) return t("sharing.replyList.opened", { n });
  return ago < 1
    ? t("sharing.replyList.openedJustNow", { n })
    : t("sharing.replyList.openedMinAgo", { n, ago: String(ago) });
}

/** Settings → Sharing: the live reply links (#1956), each with Revoke, and Revoke all. Never a
 *  link itself: its key exists only in the link the operator was shown once. */
export function ReplyShareList() {
  const t = useT();
  const [shares, setShares] = useState<ReplyShare[] | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState(nowSeconds);

  const reload = useCallback(
    () =>
      api
        .replyShares()
        .then((r) => {
          setShares(r.shares.filter((s) => s.live));
          setNow(nowSeconds());
        })
        .catch((e: unknown) => setError(message(e, keep("sharing.replyList.loadFailed")))),
    [],
  );
  useEffect(() => {
    void reload();
  }, [reload]);

  const run = async (id: string, fn: () => Promise<unknown>) => {
    setBusy(id);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(message(e, keep("sharing.replyList.revokeFailed")));
    } finally {
      setBusy(null);
      await reload();
    }
  };

  const live = shares ?? [];
  return (
    <section className={styles.listSection} aria-labelledby="reply-links-h" data-testid="reply-links">
      <div className={styles.settingsHead}>
        <h3 id="reply-links-h" className={dlg.label}>
          {shares ? t("sharing.replyList.heading", { n: String(live.length) }) : t("sharing.replyList.headingLoading")}
        </h3>
        {live.length > 0 && (
          <button
            type="button"
            className={styles.revoke}
            disabled={busy !== null}
            onClick={() => void run("*", () => api.revokeAllReplyShares())}
          >
            {busy === "*" ? t("sharing.revoking") : t("sharing.replyList.revokeAll")}
          </button>
        )}
      </div>
      {error && (
        <p className={dlg.error} role="alert">
          {said(t, error)}
        </p>
      )}
      {shares && live.length === 0 && (
        <p className={dlg.muted}>{t("sharing.replyList.empty")}</p>
      )}
      {live.length > 0 && (
        <ul className={styles.rows}>
          {live.map((s) => (
            <li key={s.share_id} className={styles.row} data-reply-share-row={s.share_id}>
              <span className="hud-led up" aria-hidden="true" />
              <div className={styles.rowMain}>
                <span className={styles.rowTitle}>
                  {t("sharing.replyList.rowTitle", { agent: s.agent, session: s.session_key })}
                </span>
                <span className={styles.chips}>
                  <span className={`${styles.chip} ${styles.chipMode}`}>{t("sharing.chip.readOnly")}</span>
                  <span className={s.has_password ? styles.chip : `${styles.chip} ${styles.chipWarn}`}>
                    {s.has_password ? t("sharing.chip.password") : t("sharing.chip.noPassword")}
                  </span>
                  <span className={styles.chip}>{expiryChip(s.expires_at, now)}</span>
                </span>
                <span className={styles.rowMeta}>
                  {createdLabel(s.created_at)} · {opened(t, s, now)}
                </span>
              </div>
              <button
                type="button"
                className={styles.revoke}
                disabled={busy !== null}
                aria-label={t("sharing.replyList.revokeAria", { agent: s.agent })}
                onClick={() => void run(s.share_id, () => api.revokeReplyShare(s.share_id))}
              >
                {busy === s.share_id ? t("sharing.revoking") : t("sharing.revoke")}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
