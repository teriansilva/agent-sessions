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
  const product = useBrand().name;
  const live = useRef(true);
  const [state, setState] = useState<HqProactive | null>(null);
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
          setError("This was changed elsewhere. Reload to see the current setting.");
        } else setError(e instanceof Error ? e.message : "That didn’t save. Try again.");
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
      <h2 id="hq-proactive-h">Looks for ways to help</h2>
      <p className={styles.hint}>
        HQ keeps an eye on {product} without being told what to watch. When it finds something it
        can do, it does it, the way it would if you had asked: start a session to look into it,
        file it into a project, send what needs sending. It acts under your Authority setting.
        When it is unsure, it asks you in plain words.
      </p>
      {readError && (
        <div role="alert" className={styles.err}>
          <p>This could not be read. HQ does not look on its own until it can be.</p>
          <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
            Reload
          </button>
        </div>
      )}
      {state?.unreadable && (
        <p role="alert" className={styles.err} data-testid="hq-proactive-unreadable">
          The stored setting could not be read, so HQ does not look on its own and nothing can be
          saved here.
        </p>
      )}
      {state && (
        <>
          <label
            className={`${styles.authorityUntrusted} ${on ? styles.authorityUntrustedOn : ""}`}
            data-testid="hq-proactive-switch"
          >
            <span className={styles.authorityUntrustedText} id="hq-proactive-switch-hint">
              <b>HQ looks for ways to help</b>
              {state.state === "on" && ": on. Turning it off stops a running turn at its next step."}
              {state.state === "off" &&
                (state.last_wake === null
                  ? ": off. Turning it on is your consent. HQ first looks after the quiet period below, or when something happens."
                  : ": off. Turning it on is your consent.")}
              {state.state === "needs_consent" &&
                ": your password changed since you turned this on, so HQ does not look on its own. Turn it off and on again to agree once more."}
            </span>
            <Stamp tone={on ? "down" : undefined}>{on ? "ON" : state.state === "off" ? "OFF" : "HELD"}</Stamp>
            <input
              type="checkbox"
              role="switch"
              className={styles.authoritySwitch}
              checked={state.enabled}
              disabled={off}
              aria-describedby="hq-proactive-switch-hint"
              aria-label="HQ looks for ways to help"
              onChange={(e) => save({ enabled: e.currentTarget.checked })}
            />
          </label>
          <h3 className={styles.subhead}>What wakes it</h3>
          <ul className={styles.hint} data-testid="hq-proactive-wakes">
            <li>A notification, or a session that finished or asks for you</li>
            <li>A next look HQ sets itself, with its reason</li>
          </ul>
          <div className={styles.initiativeLimits}>
            <label className={styles.aiField}>
              <span className={styles.aiFieldLabel}>Let things settle for (minutes)</span>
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
              <span className={styles.aiFieldLabel}>Look again after this many quiet hours</span>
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
              <span className={styles.aiFieldLabel}>Stop a turn after (minutes)</span>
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
              Save
            </button>
          </div>
          <p className={styles.hint} data-testid="hq-proactive-status">
            {state.next_look
              ? `Next look ${when(state.next_look.at)}${state.next_look.reason ? `: “${state.next_look.reason}”` : " (after the quiet period)"}. `
              : ""}
            {state.last_wake !== null ? `Last woke ${when(state.last_wake)}. ` : "HQ has not looked on its own yet. "}
            {`Turns today: ${state.today}. `}
            Pause now under &ldquo;On its own&rdquo; stops this too.
          </p>
          {state.conversation && (
            <div className={styles.twofaActions}>
              <Link
                className={styles.secBtnGhost}
                to={hqConversationPath(state.conversation)}
                data-testid="hq-proactive-open"
              >
                Open the conversation
              </Link>
            </div>
          )}
          {error && (
            <div role="alert" className={styles.err} data-testid="hq-proactive-error">
              <p>{error}</p>
              {stale && (
                <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
                  Reload
                </button>
              )}
            </div>
          )}
        </>
      )}
    </section>
  );
}
