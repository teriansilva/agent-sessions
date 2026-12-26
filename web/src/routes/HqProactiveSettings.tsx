/** Settings → AI → HQ → Looks for ways to help (#2738, epic #2494 P16): a second switch beside
 *  "HQ acts on its own". When on, HQ wakes when something happens or at a next look it sets itself,
 *  and does what it finds directly, as the Commander's Authority setting lets a typed turn (#2494
 *  N1, approved in #2494 comment 164571), in the Commander's mode; no cards of its own. When unsure
 *  it asks in plain words.
 *  The server owns every value and the revision each write is compared against (409 when stale);
 *  HQ itself can never write any of it. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { useBrand } from "../app/brand";
import { Stamp } from "../components/hud/Meters";
import { ApiError, api } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { hqConversationPath } from "../lib/routes";
import type { HqProactive, HqProactivePatch } from "../types/hq";
import styles from "./Settings.module.css";

function isProactive(v: unknown): v is HqProactive {
  if (!v || typeof v !== "object") return false;
  const a = v as HqProactive;
  return typeof a.state === "string" && typeof a.revision === "number" && !!a.limits;
}

const when = (ts: number) =>
  new Date(ts * 1000).toLocaleString(undefined, {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
  });

export function HqProactiveSettings() {
  const t = useT();
  const product = useBrand().name;
  const live = useRef(true);
  const [state, setState] = useState<HqProactive | null>(null);
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [stale, setStale] = useState(false);
  const [settle, setSettle] = useState("");
  const [quiet, setQuiet] = useState("");
  const [turn, setTurn] = useState("");

  const take = useCallback((next: HqProactive) => {
    setState(next);
    setSettle(String(next.settle_min));
    setQuiet(String(next.quiet_look_h));
    setTurn(String(next.turn_min));
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await api.hqProactive();
      if (!isProactive(next)) throw new Error("unreadable");
      if (live.current) {
        take(next);
        setReadError(false);
        setError(null);
        setStale(false);
      }
    } catch {
      if (live.current) setReadError(true);
    }
  }, [take]);

  useEffect(() => {
    live.current = true;
    // The first read of a server setting: every setState in it lands after an await.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
    return () => {
      live.current = false;
    };
  }, [load]);

  const save = (patch: Omit<HqProactivePatch, "revision">) => {
    if (!state || busy) return;
    setBusy(true);
    setError(null);
    void (async () => {
      try {
        const next = await api.setHqProactive({ revision: state.revision, ...patch });
        if (live.current && isProactive(next)) take(next);
      } catch (e) {
        if (!live.current) return;
        if (e instanceof ApiError && e.status === 409) {
          setStale(true);
          setError(keep("hqSettings.proactive.stale"));
        } else setError(e instanceof Error ? e.message : keep("hqSettings.proactive.saveFailed"));
      } finally {
        if (live.current) setBusy(false);
      }
    })();
  };

  const off = busy || stale || !state || state.unreadable;
  const on = state?.state === "on";
  const whole = (v: string) => /^\d+$/.test(v);
  const changed =
    !!state &&
    (String(state.settle_min) !== settle ||
      String(state.quiet_look_h) !== quiet ||
      String(state.turn_min) !== turn);

  return (
    <section className={styles.section} aria-labelledby="hq-proactive-h" data-testid="hq-proactive">
      <h2 id="hq-proactive-h">{t("hqSettings.proactive.title")}</h2>
      <p className={styles.hint}>{t("hqSettings.proactive.hint", { product })}</p>
      {readError && (
        <div role="alert" className={styles.err}>
          <p>{t("hqSettings.proactive.readFailed")}</p>
          <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
            {t("hqSettings.proactive.reload")}
          </button>
        </div>
      )}
      {state?.unreadable && (
        <p role="alert" className={styles.err} data-testid="hq-proactive-unreadable">
          {t("hqSettings.proactive.unreadable")}
        </p>
      )}
      {state && (
        <>
          <label
            className={`${styles.authorityUntrusted} ${on ? styles.authorityUntrustedOn : ""}`}
            data-testid="hq-proactive-switch"
          >
            <span className={styles.authorityUntrustedText} id="hq-proactive-switch-hint">
              {rich(
                state.state === "on"
                  ? t("hqSettings.proactive.switchOn")
                  : state.state === "off"
                    ? state.last_wake === null
                      ? t("hqSettings.proactive.switchOffFirst")
                      : t("hqSettings.proactive.switchOff")
                    : state.state === "needs_consent"
                      ? t("hqSettings.proactive.switchNeedsConsent")
                      : t("hqSettings.proactive.switchName"),
                [(s) => <b>{s}</b>],
              )}
            </span>
            <Stamp tone={on ? "down" : undefined}>
              {on ? t("hqSettings.proactive.stampOn") : state.state === "off" ? t("hqSettings.proactive.stampOff") : t("hqSettings.proactive.stampHeld")}
            </Stamp>
            <input
              type="checkbox"
              role="switch"
              className={styles.authoritySwitch}
              checked={state.enabled}
              disabled={off}
              aria-describedby="hq-proactive-switch-hint"
              aria-label={t("hqSettings.proactive.switchLabel")}
              onChange={(e) => save({ enabled: e.currentTarget.checked })}
            />
          </label>
          <h3 className={styles.subhead}>{t("hqSettings.proactive.wakesTitle")}</h3>
          <ul className={styles.hint} data-testid="hq-proactive-wakes">
            <li>{t("hqSettings.proactive.wakeEvent")}</li>
            <li>{t("hqSettings.proactive.wakeLook")}</li>
          </ul>
          <div className={styles.initiativeLimits}>
            <label className={styles.aiField}>
              <span className={styles.aiFieldLabel}>{t("hqSettings.proactive.settle")}</span>
              <input
                type="number"
                min={1}
                max={state.limits.settle_min}
                className={styles.aiInput}
                value={settle}
                disabled={off}
                onChange={(e) => setSettle(e.currentTarget.value)}
                data-testid="hq-proactive-settle"
              />
            </label>
            <label className={styles.aiField}>
              <span className={styles.aiFieldLabel}>{t("hqSettings.proactive.quiet")}</span>
              <input
                type="number"
                min={1}
                max={state.limits.quiet_look_h}
                className={styles.aiInput}
                value={quiet}
                disabled={off}
                onChange={(e) => setQuiet(e.currentTarget.value)}
                data-testid="hq-proactive-quiet"
              />
            </label>
            <label className={styles.aiField}>
              <span className={styles.aiFieldLabel}>{t("hqSettings.proactive.turn")}</span>
              <input
                type="number"
                min={1}
                max={state.limits.turn_min}
                className={styles.aiInput}
                value={turn}
                disabled={off}
                onChange={(e) => setTurn(e.currentTarget.value)}
                data-testid="hq-proactive-turn"
              />
            </label>
            <button
              type="button"
              className={styles.secBtnGhost}
              disabled={off || !changed || !whole(settle) || !whole(quiet) || !whole(turn)}
              onClick={() =>
                save({ settle_min: Number(settle), quiet_look_h: Number(quiet), turn_min: Number(turn) })
              }
              data-testid="hq-proactive-limits-save"
            >
              {t("hqSettings.proactive.save")}
            </button>
          </div>
          <p className={styles.hint} data-testid="hq-proactive-status">
            {state.next_look
              ? `${
                  state.next_look.reason
                    ? t("hqSettings.proactive.nextLookReason", { when: when(state.next_look.at), reason: state.next_look.reason })
                    : t("hqSettings.proactive.nextLookQuiet", { when: when(state.next_look.at) })
                } `
              : ""}
            {`${state.last_wake !== null ? t("hqSettings.proactive.lastWoke", { when: when(state.last_wake) }) : t("hqSettings.proactive.notYet")} `}
            {`${t("hqSettings.proactive.today", { today: state.today })} `}
            {t("hqSettings.proactive.pauseNote")}
          </p>
          {state.conversation && (
            <div className={styles.twofaActions}>
              <Link
                className={styles.secBtnGhost}
                to={hqConversationPath(state.conversation)}
                data-testid="hq-proactive-open"
              >
                {t("hqSettings.proactive.open")}
              </Link>
            </div>
          )}
          {error && (
            <div role="alert" className={styles.err} data-testid="hq-proactive-error">
              <p>{said(t, error)}</p>
              {stale && (
                <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
                  {t("hqSettings.proactive.reload")}
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
