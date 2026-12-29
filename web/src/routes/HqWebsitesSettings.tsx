/** Settings → AI → HQ → Websites (#2909, epic #2494 P9): whether HQ may open public websites in its
 *  own browser. Turning it on is the consent and fetches the browser once; the server owns the value,
 *  the revision each write is compared against (409 when stale) and the download, which this page
 *  only watches. HQ itself can never write it. Not shown while the server's version doesn't offer
 *  HQ's browser. */
import { useCallback, useEffect, useRef, useState } from "react";
import { useBrand } from "../app/brand";
import { Stamp } from "../components/hud/Meters";
import { ApiError, api } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { HqWebsites } from "../types/hq";
import { HqWebsiteLogins } from "./HqWebsiteLogins";
import styles from "./Settings.module.css";

type Offered = Extract<HqWebsites, { approved: true }>;

/** How often a running download is looked at. */
const WATCH_MS = 2000;

function offered(v: unknown): Offered | null {
  const a = v as Offered | null;
  return a && typeof a === "object" && a.approved === true && typeof a.revision === "number" && a.browser
    ? a
    : null;
}

const mb = (bytes: number) => Math.round(bytes / 1_000_000);

export function HqWebsitesSettings({ onOffered }: { onOffered: (yes: boolean) => void }) {
  const t = useT();
  const product = useBrand().name;
  const live = useRef(true);
  const [state, setState] = useState<Offered | null>(null);
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [stale, setStale] = useState(false);
  // A look at the download that was under way when a write answered must not undo that answer.
  const writes = useRef(0);

  const load = useCallback(async () => {
    const began = writes.current;
    try {
      const next = offered(await api.hqWebsites());
      if (!live.current || began !== writes.current) return;
      setState(next);
      onOffered(next !== null);
      setReadError(false);
    } catch (e) {
      // An older server has no such route; that is "not offered", not a failure.
      if (live.current && e instanceof ApiError && e.status >= 500) setReadError(true);
    }
  }, [onOffered]);

  useEffect(() => {
    live.current = true;
    // The first read of a server setting: every setState in it lands after an await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    return () => {
      live.current = false;
    };
  }, [load]);

  const downloading = state?.browser.state === "downloading";
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(() => void load(), WATCH_MS);
    return () => clearInterval(timer);
  }, [downloading, load]);

  const reload = () => {
    setError(null);
    setStale(false);
    void load();
  };

  const save = (enabled: boolean) => {
    if (!state || busy) return;
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        const next = offered(await api.setHqWebsites({ revision: state.revision, enabled }));
        writes.current += 1;
        if (live.current && next) setState(next);
      } catch (e) {
        if (!live.current) return;
        if (e instanceof ApiError && e.status === 409) {
          setStale(true);
          setError(keep("hqSettings.websites.stale"));
        } else setError(e instanceof Error ? e.message : keep("hqSettings.websites.saveFailed"));
      } finally {
        if (live.current) setBusy(false);
      }
    })();
  };

  if (!state && !readError) return null;
  const off = busy || stale || !state || state.unreadable;
  const on = state?.state === "on";
  const ready = on && !state.blocked && state.browser.state === "ready";
  const size = state ? mb(state.browser.size) : 0;

  const browser = () => {
    if (!state) return null;
    const b = state.browser;
    if (b.state === "ready") return t("hqSettings.websites.browser.ready", { version: b.version, product });
    if (b.state === "unsupported") return t("hqSettings.websites.browser.unsupported");
    if (b.state === "downloading")
      return b.done >= b.size
        ? t("hqSettings.websites.browser.unpacking")
        : t("hqSettings.websites.browser.downloading", { done: mb(b.done), size });
    if (b.state === "none") return on && !state.blocked ? t("hqSettings.websites.browser.none") : null;
    if (b.error === "network") return t("hqSettings.websites.browser.error.network");
    if (b.error === "checksum") return t("hqSettings.websites.browser.error.checksum", { product });
    if (b.error === "space") return t("hqSettings.websites.browser.error.space");
    return t("hqSettings.websites.browser.error.failed");
  };
  const line = browser();
  const failed = state?.browser.state === "failed";
  // On, and nothing brings the browser here by itself any more.
  const retry = on && !state.blocked && (failed || state.browser.state === "none");

  return (
    <section className={styles.section} aria-labelledby="hq-websites-h" data-testid="hq-websites">
      <h2 id="hq-websites-h">{t("hqSettings.websites.title")}</h2>
      <p className={styles.hint}>{t("hqSettings.websites.hint")}</p>
      {readError && (
        <div role="alert" className={styles.err}>
          <p>{t("hqSettings.websites.readFailed")}</p>
          <button type="button" className={styles.secBtnGhost} onClick={reload}>
            {t("hqSettings.websites.reload")}
          </button>
        </div>
      )}
      {state?.unreadable && (
        <p role="alert" className={styles.err} data-testid="hq-websites-unreadable">
          {t("hqSettings.websites.unreadable")}
        </p>
      )}
      {state && (
        <>
          <p className={styles.hint}>{t("hqSettings.websites.goesOut", { product })}</p>
          <label
            className={`${styles.authorityUntrusted} ${on ? styles.authorityUntrustedOn : ""}`}
            data-testid="hq-websites-switch"
          >
            <span className={styles.authorityUntrustedText} id="hq-websites-switch-hint">
              {rich(
                on
                  ? t("hqSettings.websites.switchOn")
                  : state.state === "needs_consent"
                    ? t("hqSettings.websites.switchNeedsConsent")
                    : state.browser.state === "ready" || !size
                      ? t("hqSettings.websites.switchOffReady")
                      : t("hqSettings.websites.switchOff", { size }),
                [(s) => <b>{s}</b>],
              )}
            </span>
            <Stamp tone={ready ? "down" : undefined}>
              {ready
                ? t("hqSettings.websites.stampOn")
                : on
                  ? t("hqSettings.websites.stampWaiting")
                  : state.state === "off"
                    ? t("hqSettings.websites.stampOff")
                    : t("hqSettings.websites.stampHeld")}
            </Stamp>
            <input
              type="checkbox"
              role="switch"
              className={styles.authoritySwitch}
              checked={state.enabled}
              disabled={off}
              aria-describedby="hq-websites-switch-hint"
              aria-label={t("hqSettings.websites.switchLabel")}
              onChange={(e) => save(e.currentTarget.checked)}
            />
          </label>
          {state.blocked && (
            <p role="alert" className={styles.err} data-testid="hq-websites-blocked">
              {state.blocked === "bwrap"
                ? t("hqSettings.websites.blocked.bwrap")
                : t("hqSettings.websites.blocked.container")}
            </p>
          )}
          {line && (
            <p
              className={failed ? styles.err : styles.hint}
              role={failed ? "alert" : undefined}
              data-testid="hq-websites-browser"
            >
              {line}
            </p>
          )}
          {(retry || state.state === "needs_consent") && (
            <div className={styles.twofaActions}>
              <button
                type="button"
                className={styles.secBtnGhost}
                disabled={off}
                onClick={() => save(true)}
                data-testid="hq-websites-again"
              >
                {retry ? t("hqSettings.websites.retry") : t("hqSettings.websites.agree")}
              </button>
            </div>
          )}
          {error && (
            <div role="alert" className={styles.err} data-testid="hq-websites-error">
              <p>{said(t, error)}</p>
              {stale && (
                <button type="button" className={styles.secBtnGhost} onClick={reload}>
                  {t("hqSettings.websites.reload")}
                </button>
              )}
            </div>
          )}
          <HqWebsiteLogins />
        </>
      )}
    </section>
  );
}
