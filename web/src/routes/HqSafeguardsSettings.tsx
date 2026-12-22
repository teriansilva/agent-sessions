/** Settings → AI → HQ → Safeguards (#2740, epic #2494 N5/N6 of comment 163551): Stop and Resume,
 *  the runaway pause's limits, and the optional "Ask me before …" list. None of them adds a card:
 *  they cover HQ's own work (the turns it starts itself), never what the Commander types, says or
 *  writes in their own Telegram chat. The server owns the settings and the revision every write is compared against
 *  (409 when stale); HQ itself can never change them (the routes refuse HQ's in-process calls). */
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { t as tr } from "../lib/i18n/runtime";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { HqLimit, HqSafeguards, HqSafeguardsPatch } from "../types/hq";
import styles from "./Settings.module.css";

// Labels are getters: read in the language active when shown, never frozen at import.
const LIMIT_LABELS: { readonly id: HqLimit; readonly label: string }[] = [
  { id: "turns_hour", get label() { return tr("hqSettings.safeguards.limit.turnsHour"); } },
  { id: "sends_hour", get label() { return tr("hqSettings.safeguards.limit.sendsHour"); } },
  { id: "starts_hour", get label() { return tr("hqSettings.safeguards.limit.startsHour"); } },
  { id: "acts_10min", get label() { return tr("hqSettings.safeguards.limit.acts10min"); } },
  { id: "repeats_hour", get label() { return tr("hqSettings.safeguards.limit.repeatsHour"); } },
  { id: "model_calls_day", get label() { return tr("hqSettings.safeguards.limit.modelCallsDay"); } },
];

const clock = (at: number) =>
  new Date(at * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

const isSafeguards = (v: unknown): v is HqSafeguards => {
  if (!v || typeof v !== "object") return false;
  const s = v as HqSafeguards;
  return (
    typeof s.revision === "number" &&
    !!s.limits &&
    Array.isArray(s.ask_before) &&
    typeof s.limit_max === "number" &&
    typeof s.ask_before_max === "number"
  );
};

export function HqSafeguardsSettings() {
  const t = useT();
  const live = useRef(true);
  const [state, setState] = useState<HqSafeguards | null>(null);
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [stale, setStale] = useState(false);
  const [saved, setSaved] = useState(false);
  const [limits, setLimits] = useState<Partial<Record<HqLimit, string>>>({});
  const [item, setItem] = useState("");

  const load = useCallback(async () => {
    try {
      const next = await api.hqSafeguards();
      if (!isSafeguards(next)) throw new Error("unreadable");
      if (live.current) {
        setState(next);
        setLimits({});
        setReadError(false);
        setError(null);
        setStale(false);
      }
    } catch {
      if (live.current) setReadError(true);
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

  const run = async (call: (s: HqSafeguards) => Promise<HqSafeguards>): Promise<boolean> => {
    if (busy || !state) return false;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await call(state);
      if (!isSafeguards(next)) {
        if (live.current) setError(keep("hqSettings.safeguards.savedUnreadable"));
        return false;
      }
      if (live.current) {
        setState(next);
        setLimits({});
        setSaved(true);
      }
      return true;
    } catch (e) {
      if (!live.current) return false;
      if (e instanceof ApiError && e.status === 409) {
        setStale(true);
        setError(keep("hqSettings.safeguards.stale"));
      } else setError(e instanceof Error ? e.message : keep("hqSettings.safeguards.saveFailed"));
      return false;
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const save = (patch: Omit<HqSafeguardsPatch, "revision">) =>
    run((s) => api.setHqSafeguards({ revision: s.revision, ...patch }));

  const max = state?.limit_max ?? 5000;
  const limitPatch: Partial<Record<HqLimit, number>> = {};
  let limitsOk = true;
  for (const [k, v] of Object.entries(limits) as [HqLimit, string][]) {
    const n = Number(v);
    if (!/^\d+$/.test(v.trim()) || n > max) limitsOk = false;
    else if (state && n !== state.limits[k]) limitPatch[k] = n;
  }
  const limitsChanged = limitsOk && Object.keys(limitPatch).length > 0;

  const off = busy || stale || !state;
  const addItem = async () => {
    const text = item.trim();
    if (!text || !state) return;
    if (await save({ ask_before: [...state.ask_before, text] })) setItem("");
  };

  return (
    <section className={styles.section} aria-labelledby="hq-safeguards-h" data-testid="hq-safeguards">
      <h2 id="hq-safeguards-h">{t("hqSettings.safeguards.title")}</h2>
      <p className={styles.hint}>{t("hqSettings.safeguards.hint")}</p>
      {readError && (
        <div role="alert" className={styles.err}>
          <p>{t("hqSettings.safeguards.readFailed")}</p>
          <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
            {t("hqSettings.safeguards.reload")}
          </button>
        </div>
      )}
      {state?.unreadable && (
        <p role="alert" className={styles.err} data-testid="hq-safeguards-unreadable">
          {t("hqSettings.safeguards.unreadable")}
        </p>
      )}
      {state && (
        <>
          {state.paused && (
            <div role="alert" className={styles.guardPaused} data-testid="hq-safeguards-paused">
              <p>
                {rich(
                  state.paused.at
                    ? t("hqSettings.safeguards.pausedAt", protect({ time: clock(state.paused.at), reason: state.paused.reason }))
                    : t("hqSettings.safeguards.paused", protect({ reason: state.paused.reason })),
                  [(s) => <b>{s}</b>],
                )}
              </p>
              <button
                type="button"
                className={styles.secBtn}
                disabled={off}
                onClick={() => void run(() => api.resumeHq())}
                data-testid="hq-safeguards-resume"
              >
                {t("hqSettings.safeguards.resume")}
              </button>
            </div>
          )}
          <h3 className={styles.subhead} id="hq-safeguards-stop-h">
            {t("hqSettings.safeguards.stopTitle")}
          </h3>
          <div className={styles.guardBar}>
            <button
              type="button"
              className={styles.guardStop}
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await api.stopHq();
                  return api.hqSafeguards();
                })
              }
              data-testid="hq-safeguards-stop"
            >
              {t("hqSettings.safeguards.stop")}
            </button>
          </div>
          <p className={styles.hint}>
            {rich(t("hqSettings.safeguards.stopHint"), [(s) => <b>{s}</b>])}
          </p>

          <h3 className={styles.subhead} id="hq-safeguards-limits-h">
            {t("hqSettings.safeguards.limitsTitle")}
          </h3>
          <p className={styles.hint}>{t("hqSettings.safeguards.limitsHint")}</p>
          <form
            className={styles.guardLimits}
            onSubmit={(e) => {
              e.preventDefault();
              if (limitsChanged) void save({ limits: limitPatch });
            }}
          >
            {LIMIT_LABELS.map(({ id, label }) => (
              <label key={id} className={styles.guardLimit} htmlFor={`hq-safeguards-limit-${id}`}>
                <span>
                  {label}
                  {typeof state.usage?.[id] === "number" && (
                    <span className={styles.guardNow}> · {t("hqSettings.safeguards.now", { n: state.usage[id] })}</span>
                  )}
                </span>
                <input
                  id={`hq-safeguards-limit-${id}`}
                  className={`${styles.aiInput} ${styles.guardNumber}`}
                  inputMode="numeric"
                  value={limits[id] ?? String(state.limits[id])}
                  disabled={off}
                  onChange={(e) => {
                    const v = e.currentTarget.value;
                    setLimits((b) => ({ ...b, [id]: v }));
                  }}
                  data-testid={`hq-safeguards-limit-${id}`}
                />
              </label>
            ))}
            {limitsChanged && (
              <button
                type="submit"
                className={styles.secBtn}
                disabled={off}
                data-testid="hq-safeguards-limits-save"
              >
                {t("hqSettings.safeguards.saveLimits")}
              </button>
            )}
            {!limitsOk && (
              <p className={styles.err} role="alert">
                {t("hqSettings.safeguards.limitsInvalid", { max })}
              </p>
            )}
          </form>

          <h3 className={styles.subhead} id="hq-safeguards-ask-h">
            {t("hqSettings.safeguards.askTitle")}
          </h3>
          <p className={styles.hint}>{t("hqSettings.safeguards.askHint")}</p>
          {state.ask_before.length > 0 && (
            <ul className={styles.guardList} data-testid="hq-safeguards-ask-list">
              {state.ask_before.map((entry) => (
                <li key={entry} className={styles.guardRow}>
                  <span className={styles.guardValue}>{entry}</span>
                  <button
                    type="button"
                    className={styles.secBtnGhost}
                    disabled={off}
                    aria-label={t("hqSettings.safeguards.removeLabel", { entry })}
                    onClick={() => void save({ ask_before: state.ask_before.filter((x) => x !== entry) })}
                  >
                    {t("hqSettings.safeguards.remove")}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {state.ask_before.length < state.ask_before_max && (
            <form
              className={styles.guardBar}
              onSubmit={(e) => {
                e.preventDefault();
                void addItem();
              }}
            >
              <input
                className={`${styles.aiInput} ${styles.guardValue}`}
                aria-label={t("hqSettings.safeguards.askLabel")}
                placeholder={t("hqSettings.safeguards.askPlaceholder")}
                maxLength={state.ask_before_chars}
                value={item}
                disabled={off}
                onChange={(e) => setItem(e.currentTarget.value)}
                data-testid="hq-safeguards-ask-input"
              />
              <button
                type="submit"
                className={styles.secBtn}
                disabled={off || !item.trim()}
                data-testid="hq-safeguards-ask-add"
              >
                {t("hqSettings.safeguards.add")}
              </button>
            </form>
          )}

          {error && (
            <p role="alert" className={styles.err}>
              {said(t, error)}
            </p>
          )}
          {saved && !error && (
            <p className={styles.ok} role="status">
              {t("hqSettings.safeguards.saved")}
            </p>
          )}
        </>
      )}
    </section>
  );
}
