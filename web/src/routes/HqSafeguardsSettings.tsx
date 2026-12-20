/** Settings → AI → HQ → Safeguards (#2740, epic #2494 N5/N6 of comment 163551): Stop and Resume,
 *  the runaway pause's limits, and the optional "Ask me before …" list. None of them adds a card:
 *  they cover HQ's own work (the turns it starts itself), never what the Commander types, says or
 *  writes in their own Telegram chat. The server owns the settings and the revision every write is compared against
 *  (409 when stale); HQ itself can never change them (the routes refuse HQ's in-process calls). */
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, api } from "../lib/api";
import type { HqLimit, HqSafeguards, HqSafeguardsPatch } from "../types/hq";
import styles from "./Settings.module.css";

const LIMIT_LABELS: { id: HqLimit; label: string }[] = [
  { id: "turns_hour", label: "Turns it starts itself in an hour" },
  { id: "sends_hour", label: "Messages it sends in an hour" },
  { id: "starts_hour", label: "Sessions it starts or sends to in an hour" },
  { id: "acts_10min", label: "Acts in 10 minutes" },
  { id: "repeats_hour", label: "The same act in an hour" },
  { id: "model_calls_day", label: "Model calls in a day" },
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
  const live = useRef(true);
  const [state, setState] = useState<HqSafeguards | null>(null);
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
      if (!isSafeguards(next)) throw new Error("The saved setting could not be read. Reload settings.");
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
        setError("The safeguards were changed elsewhere. Reload to see the current setting.");
      } else setError(e instanceof Error ? e.message : "That didn’t save. Try again.");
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
      <h2 id="hq-safeguards-h">Safeguards</h2>
      <p className={styles.hint}>
        These cover HQ&rsquo;s own work: the turns it starts itself. What you type here, say on a
        call or write in your Telegram chat with HQ is never counted or paused. None of them adds a
        card.
      </p>
      {readError && (
        <div role="alert" className={styles.err}>
          <p>The safeguards could not be read.</p>
          <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
            Reload
          </button>
        </div>
      )}
      {state?.unreadable && (
        <p role="alert" className={styles.err} data-testid="hq-safeguards-unreadable">
          The stored safeguards could not be read, so HQ does nothing on its own until they can be.
        </p>
      )}
      {state && (
        <>
          {state.paused && (
            <div role="alert" className={styles.guardPaused} data-testid="hq-safeguards-paused">
              <p>
                <b>Paused</b>
                {state.paused.at ? ` at ${clock(state.paused.at)}` : ""}: {state.paused.reason}.
                HQ does nothing on its own until you resume it.
              </p>
              <button
                type="button"
                className={styles.secBtn}
                disabled={off}
                onClick={() => void run(() => api.resumeHq())}
                data-testid="hq-safeguards-resume"
              >
                Resume
              </button>
            </div>
          )}
          <h3 className={styles.subhead} id="hq-safeguards-stop-h">
            Stop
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
              Stop HQ
            </button>
          </div>
          <p className={styles.hint}>
            Ends every running HQ turn and command and pauses HQ&rsquo;s own work until you resume.
            Writing just <b>stop</b> in your Telegram chat with HQ does the same.
          </p>

          <h3 className={styles.subhead} id="hq-safeguards-limits-h">
            Runaway pause
          </h3>
          <p className={styles.hint}>
            If HQ&rsquo;s own work goes past one of these, HQ pauses itself and tells you once. 0
            turns a limit off.
          </p>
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
                    <span className={styles.guardNow}> · now {state.usage[id]}</span>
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
                Save limits
              </button>
            )}
            {!limitsOk && (
              <p className={styles.err} role="alert">
                Each limit is a whole number from 0 to {max}.
              </p>
            )}
          </form>

          <h3 className={styles.subhead} id="hq-safeguards-ask-h">
            Ask me before …
          </h3>
          <p className={styles.hint}>
            Things HQ checks with you first, in plain words, in the conversation, on the call or in
            the messenger. Everything else it just does. Empty by default.
          </p>
          {state.ask_before.length > 0 && (
            <ul className={styles.guardList} data-testid="hq-safeguards-ask-list">
              {state.ask_before.map((t) => (
                <li key={t} className={styles.guardRow}>
                  <span className={styles.guardValue}>{t}</span>
                  <button
                    type="button"
                    className={styles.secBtnGhost}
                    disabled={off}
                    aria-label={`Remove “${t}”`}
                    onClick={() => void save({ ask_before: state.ask_before.filter((x) => x !== t) })}
                  >
                    Remove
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
                aria-label="Ask me before"
                placeholder="sending to people outside"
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
                Add
              </button>
            </form>
          )}

          {error && (
            <p role="alert" className={styles.err}>
              {error}
            </p>
          )}
          {saved && !error && (
            <p className={styles.ok} role="status">
              Saved.
            </p>
          )}
        </>
      )}
    </section>
  );
}
