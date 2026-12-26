/** Settings → AI → HQ → Authority (#2390, epic #2070 §1): how much HQ does on its own. Under Ask,
 *  HQ stages a card and nothing happens until the Commander confirms it; under Act, HQ runs it at
 *  once and the conversation shows it as done by HQ. The server owns the classes, which of them
 *  can act in this version, and the revision every write is compared against (409 when stale).
 *  HQ itself can never change this page's setting (the route refuses HQ's in-process calls). The
 *  mode comes first (#2768): "HQ does it" acts on everything with no card, and the presets and
 *  the grid are its "Advanced" alternative. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Stamp } from "../components/hud/Meters";
import { ApiError, api } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { t as tr } from "../lib/i18n/runtime";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { opWord } from "../components/ask/opWords";
import type {
  HqAct,
  HqAuthority,
  HqAuthorityClass,
  HqAuthorityMode,
  HqAuthorityPatch,
  HqAuthorityPreset,
  HqAuthorityValue,
} from "../types/hq";
import styles from "./Settings.module.css";

type T = ReturnType<typeof useT>;

// Labels are getters: read in the language active when shown, never frozen at import.
/** The mode comes first (#2768, #2494 N1–N7). */
const MODES: { readonly id: HqAuthorityMode; readonly label: string; readonly detail: string }[] = [
  {
    id: "console",
    get label() { return tr("hqSettings.authority.mode.console"); },
    get detail() { return tr("hqSettings.authority.mode.consoleDetail"); },
  },
  {
    id: "advanced",
    get label() { return tr("hqSettings.authority.mode.advanced"); },
    get detail() { return tr("hqSettings.authority.mode.advancedDetail"); },
  },
];
/** What holds in "HQ does it" (#2494 N3, N6). */
const ALWAYS_IN_PLACE = (t: T) => [
  t("hqSettings.authority.inPlace.settings"),
  t("hqSettings.authority.inPlace.secrets"),
  t("hqSettings.authority.inPlace.stop"),
  t("hqSettings.authority.inPlace.acts"),
];

const PRESETS: { readonly id: Exclude<HqAuthorityPreset, "custom">; readonly label: string; readonly detail: string }[] = [
  {
    id: "ask_first",
    get label() { return tr("hqSettings.authority.preset.askFirst"); },
    get detail() { return tr("hqSettings.authority.preset.askFirstDetail"); },
  },
  {
    id: "standard",
    get label() { return tr("hqSettings.authority.preset.standard"); },
    get detail() { return tr("hqSettings.authority.preset.standardDetail"); },
  },
  {
    id: "full",
    get label() { return tr("hqSettings.authority.preset.full"); },
    get detail() { return tr("hqSettings.authority.preset.fullDetail"); },
  },
];

const CLASSES: { readonly id: HqAuthorityClass; readonly label: string; readonly examples: string }[] = [
  {
    id: "reversible",
    get label() { return tr("hqSettings.authority.class.reversible"); },
    get examples() { return tr("hqSettings.authority.class.reversibleExamples"); },
  },
  {
    id: "starts",
    get label() { return tr("hqSettings.authority.class.starts"); },
    get examples() { return tr("hqSettings.authority.class.startsExamples"); },
  },
  {
    id: "destructive",
    get label() { return tr("hqSettings.authority.class.destructive"); },
    get examples() { return tr("hqSettings.authority.class.destructiveExamples"); },
  },
  {
    id: "external",
    get label() { return tr("hqSettings.authority.class.external"); },
    get examples() { return tr("hqSettings.authority.class.externalExamples"); },
  },
  {
    id: "widens",
    get label() { return tr("hqSettings.authority.class.widens"); },
    get examples() { return tr("hqSettings.authority.class.widensExamples"); },
  },
  {
    id: "runs_commands",
    get label() { return tr("hqSettings.authority.class.runsCommands"); },
    get examples() { return tr("hqSettings.authority.class.runsCommandsExamples"); },
  },
];

const LOCKED = (t: T) => [
  t("hqSettings.authority.locked.authority"),
  t("hqSettings.authority.locked.prompt"),
  t("hqSettings.authority.locked.login"),
];
/** What stays a card whatever a row says (#2494): each such card says why it waits. */
const ALWAYS_CARD = (t: T) => [
  t("hqSettings.authority.alwaysCard.input"),
  t("hqSettings.authority.alwaysCard.mission"),
  t("hqSettings.authority.alwaysCard.terminal"),
  t("hqSettings.authority.alwaysCard.workflow"),
  t("hqSettings.authority.alwaysCard.stepList"),
  t("hqSettings.authority.alwaysCard.asked"),
];

/** An act's recorded outcome in words; an outcome this version doesn't know shows as recorded. */
function outcomeWords(t: T, state: string): string {
  switch (state) {
    case "done":
      return t("hqSettings.authority.outcome.done");
    case "partly_done":
      return t("hqSettings.authority.outcome.partlyDone");
    case "failed":
      return t("hqSettings.authority.outcome.failed");
    case "stale":
      return t("hqSettings.authority.outcome.stale");
    case "interrupted":
      return t("hqSettings.authority.outcome.interrupted");
    case "unconfirmed":
      return t("hqSettings.authority.outcome.unconfirmed");
    case "started":
      return t("hqSettings.authority.outcome.started");
    case "sent":
      return t("hqSettings.authority.outcome.sent");
    case "deciding":
      return t("hqSettings.authority.outcome.deciding");
    default:
      return state;
  }
}

const when = (ts: number) =>
  new Date(ts * 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

/** A response this page can draw; anything else reads as unreadable (it never crashes the page). */
function isAuthority(v: unknown): v is HqAuthority {
  if (!v || typeof v !== "object") return false;
  const a = v as HqAuthority;
  return (
    !!a.classes &&
    typeof a.classes === "object" &&
    typeof a.preset === "string" &&
    typeof a.revision === "number" &&
    Array.isArray(a.actable) &&
    Array.isArray(a.risky)
  );
}

/** What an "also after untrusted text" switch lets a hostile report do, per class (#2391, #2396,
 *  #2404), as the switch's sentence while it is on. */
function untrustedOn(t: T, id: HqAuthorityClass): string {
  switch (id) {
    case "starts":
      return t("hqSettings.authority.untrusted.onStarts");
    case "destructive":
      return t("hqSettings.authority.untrusted.onDestructive");
    case "runs_commands":
      return t("hqSettings.authority.untrusted.onRunsCommands");
    default:
      return t("hqSettings.authority.untrusted.onOther");
  }
}

/** D4 (#2391): "also after HQ read untrusted text" for one class. Off by default; on is RISKY and
 *  says what it allows. The whole row is the 44 px target; the switch is a real `role="switch"`. */
function UntrustedSwitch({
  id,
  label,
  on,
  disabled,
  onChange,
}: {
  id: HqAuthorityClass;
  label: string;
  on: boolean;
  disabled: boolean;
  onChange: (on: boolean) => void;
}) {
  const t = useT();
  const hint = `hq-authority-untrusted-${id}-hint`;
  return (
    <label
      className={`${styles.authorityUntrusted} ${on ? styles.authorityUntrustedOn : ""}`}
      data-testid={`hq-authority-untrusted-${id}`}
    >
      <span className={styles.authorityUntrustedText} id={hint}>
        {on ? rich(untrustedOn(t, id), [(s) => <b>{s}</b>]) : t("hqSettings.authority.untrusted.off")}
      </span>
      <Stamp tone="down">{on ? t("hqSettings.authority.riskyOn") : t("hqSettings.authority.risky")}</Stamp>
      <input
        type="checkbox"
        role="switch"
        className={styles.authoritySwitch}
        checked={on}
        disabled={disabled}
        aria-describedby={hint}
        aria-label={t("hqSettings.authority.untrusted.label", { label })}
        onChange={(e) => onChange(e.currentTarget.checked)}
      />
    </label>
  );
}

export function HqAuthoritySettings() {
  const t = useT();
  const live = useRef(true);
  const [state, setState] = useState<HqAuthority | null>(null);
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [stale, setStale] = useState(false);
  const [saved, setSaved] = useState(false);
  const [acts, setActs] = useState<HqAct[] | null>(null);
  const [actsError, setActsError] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await api.hqAuthority();
      if (!isAuthority(next)) throw new Error("unreadable");
      if (live.current) {
        setState(next);
        setReadError(false);
        setError(null);
        setStale(false);
      }
    } catch {
      if (live.current) setReadError(true);
    }
    try {
      const r = await api.hqActs();
      if (live.current) {
        setActs(Array.isArray(r?.acts) ? r.acts.filter((a) => a && typeof a === "object") : []);
        setActsError(false);
      }
    } catch {
      if (live.current) setActsError(true);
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

  const save = async (patch: HqAuthorityPatch) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setSaved(false);
    try {
      const next = await api.setHqAuthority(patch);
      if (!isAuthority(next)) {
        if (live.current) setError(keep("hqSettings.authority.savedUnreadable"));
        return;
      }
      if (live.current) {
        setState(next);
        setSaved(true);
      }
    } catch (e) {
      if (!live.current) return;
      if (e instanceof ApiError && e.status === 409) {
        setStale(true);
        setError(keep("hqSettings.authority.stale"));
      } else setError(e instanceof Error ? e.message : keep("hqSettings.authority.saveFailed"));
    } finally {
      if (live.current) setBusy(false);
    }
  };

  const mode: HqAuthorityMode = state?.mode === "console" ? "console" : "advanced";
  const setMode = (id: HqAuthorityMode) =>
    state && mode !== id && void save({ revision: state.revision, mode: id });
  const setPreset = (id: Exclude<HqAuthorityPreset, "custom">) =>
    state && state.preset !== id && void save({ revision: state.revision, preset: id });
  const setClass = (id: HqAuthorityClass, value: HqAuthorityValue) =>
    state &&
    state.classes[id] !== value &&
    void save({ revision: state.revision, classes: { [id]: value } });
  const setUntrusted = (id: HqAuthorityClass, on: boolean) =>
    state && void save({ revision: state.revision, untrusted: { [id]: on } });
  const off = busy || stale || !state;
  /** #2768: "HQ does it" is offered only once the Commander approved it for this install. */
  const consoleOff = state?.console_available === false && mode !== "console";

  return (
    <section className={styles.section} aria-labelledby="hq-authority-h" data-testid="hq-authority">
      <h2 id="hq-authority-h">{t("hqSettings.authority.title")}</h2>
      <p className={styles.hint}>
        {rich(t("hqSettings.authority.hint"), [(s) => <b>{s}</b>, (s) => <b>{s}</b>])}
      </p>
      {readError && (
        <div role="alert" className={styles.err}>
          <p>{t("hqSettings.authority.readFailed")}</p>
          <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
            {t("hqSettings.authority.reload")}
          </button>
        </div>
      )}
      {state && (
        <div className={styles.aiField}>
          <span className={styles.aiFieldLabel} id="hq-authority-mode-h">
            {t("hqSettings.authority.mode.title")}
          </span>
          <div
            className={styles.authorityPresets}
            role="radiogroup"
            aria-labelledby="hq-authority-mode-h"
          >
            {MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={mode === m.id}
                className={styles.authorityPreset}
                disabled={off || (m.id === "console" && consoleOff)}
                onClick={() => setMode(m.id)}
                data-testid={`hq-authority-mode-${m.id}`}
              >
                <span className={styles.authorityPresetName}>{m.label}</span>
                <span className={styles.authorityPresetDetail}>{m.detail}</span>
              </button>
            ))}
          </div>
          {consoleOff && (
            <p className={styles.hint} data-testid="hq-authority-mode-unavailable">
              {t("hqSettings.authority.mode.unavailable")}
            </p>
          )}
        </div>
      )}
      {state && mode === "console" && (
        <div className={styles.authorityLocked} data-testid="hq-authority-in-place">
          <span className={styles.authorityLockLabel}>{t("hqSettings.authority.inPlace.title")}</span>
          <ul>
            {ALWAYS_IN_PLACE(t).map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </div>
      )}
      {state && mode === "advanced" && (
        <>
          <div className={styles.aiField}>
            <span className={styles.aiFieldLabel} id="hq-authority-preset-h">
              {state.preset === "custom" ? t("hqSettings.authority.preset.titleCustom") : t("hqSettings.authority.preset.title")}
            </span>
            <div
              className={styles.authorityPresets}
              role="radiogroup"
              aria-labelledby="hq-authority-preset-h"
            >
              {PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  role="radio"
                  aria-checked={state.preset === p.id}
                  className={styles.authorityPreset}
                  disabled={off}
                  onClick={() => setPreset(p.id)}
                  data-testid={`hq-authority-preset-${p.id}`}
                >
                  <span className={styles.authorityPresetName}>{p.label}</span>
                  <span className={styles.authorityPresetDetail}>{p.detail}</span>
                </button>
              ))}
            </div>
            {state.preset === "custom" && (
              <p className={styles.hint} data-testid="hq-authority-custom">
                {t("hqSettings.authority.preset.custom")}
              </p>
            )}
          </div>

          <ul className={styles.authorityRows} aria-label={t("hqSettings.authority.rowsLabel")}>
            <li className={styles.authorityRow} data-testid="hq-authority-row-screen">
              <div className={styles.authorityMain}>
                <span className={styles.authorityName}>{t("hqSettings.authority.screen")}</span>
                <span className={styles.authorityExamples}>
                  {t("hqSettings.authority.screenExamples")}
                </span>
              </div>
              <span className={styles.authorityFixed}>{t("hqSettings.authority.alwaysActs")}</span>
            </li>
            {CLASSES.map((c) => {
              const value = state.classes[c.id] ?? "ask";
              const risky = state.risky.includes(c.id);
              const later = !state.actable.includes(c.id);
              const nameId = `hq-authority-${c.id}`;
              return (
                <li
                  key={c.id}
                  className={`${styles.authorityRow} ${risky ? styles.authorityRisky : ""}`}
                  data-testid={`hq-authority-row-${c.id}`}
                >
                  <div className={styles.authorityMain}>
                    <span className={styles.authorityName} id={nameId}>
                      {c.label}
                      {risky ? <Stamp tone="down">{t("hqSettings.authority.risky")}</Stamp> : null}
                    </span>
                    <span className={styles.authorityExamples}>{c.examples}</span>
                    {c.id === "runs_commands" && state.shell_host && !state.shell_host.available && (
                      <span className={styles.authorityUnavailable} data-testid="hq-authority-shell-unavailable">
                        {t("hqSettings.authority.shellUnavailable", { reason: state.shell_host.reason })}
                      </span>
                    )}
                    {later && (
                      <span className={styles.authorityLater} data-testid={`hq-authority-later-${c.id}`}>
                        {value === "act" ? t("hqSettings.authority.laterKept") : t("hqSettings.authority.later")}
                      </span>
                    )}
                    {state.untrusted_classes?.includes(c.id) && (
                      <UntrustedSwitch
                        id={c.id}
                        label={c.label}
                        on={state.untrusted?.[c.id] === true}
                        disabled={off}
                        onChange={(on) => setUntrusted(c.id, on)}
                      />
                    )}
                  </div>
                  <div className={styles.aiSeg} role="radiogroup" aria-labelledby={nameId}>
                    {(["ask", "act"] as const).map((v) => (
                      <button
                        key={v}
                        type="button"
                        role="radio"
                        aria-checked={value === v}
                        disabled={off}
                        onClick={() => setClass(c.id, v)}
                      >
                        {v === "ask" ? t("hqSettings.authority.ask") : t("hqSettings.authority.act")}
                      </button>
                    ))}
                  </div>
                </li>
              );
            })}
          </ul>
          <p className={styles.hint}>{t("hqSettings.authority.untrustedNote")}</p>
        </>
      )}
      {error && (
        <div role="alert" className={styles.err}>
          <p>{said(t, error)}</p>
          {stale && (
            <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
              {t("hqSettings.authority.reload")}
            </button>
          )}
        </div>
      )}
      {saved && (
        <p role="status" className={styles.ok}>
          {t("hqSettings.authority.saved")}
        </p>
      )}

      {mode === "advanced" && (
        <div className={styles.authorityLocked} data-testid="hq-authority-always-card">
          <span className={styles.authorityLockLabel}>{t("hqSettings.authority.alwaysCard.title")}</span>
          <p>{t("hqSettings.authority.alwaysCard.intro")}</p>
          <ul>
            {ALWAYS_CARD(t).map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ul>
        </div>
      )}

      <div className={styles.authorityLocked} data-testid="hq-authority-locked">
        <span className={styles.authorityLockLabel}>{t("hqSettings.authority.locked.title")}</span>
        <p>{t("hqSettings.authority.locked.intro")}</p>
        <ul>
          {LOCKED(t).map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
        <p className={styles.hint}>{t("hqSettings.authority.yours")}</p>
      </div>

      <h3 className={styles.subhead} id="hq-acts-h">
        {t("hqSettings.authority.acts.title")}
      </h3>
      {actsError ? (
        <p className={styles.hint} role="status">
          {t("hqSettings.authority.acts.readFailed")}
        </p>
      ) : acts && acts.length === 0 ? (
        <p className={styles.hint} data-testid="hq-acts-empty">
          {t("hqSettings.authority.acts.empty")}
        </p>
      ) : acts ? (
        <ul className={styles.activityList} aria-labelledby="hq-acts-h" data-testid="hq-acts">
          {acts.slice(0, 20).map((a, n) => (
            <li key={`${a.ts}-${n}`} className={styles.authorityAct}>
              <span className={styles.authorityActName}>
                {opWord(t, a.op, "label", a.label)}
                {a.title ? ` · ${a.title}` : ""}
              </span>
              <span className={styles.authorityActMeta}>
                {t("hqSettings.authority.acts.meta", {
                  outcome: outcomeWords(t, a.state),
                  via:
                    a.via === "call"
                      ? t("hqSettings.authority.acts.viaCall")
                      : a.proactive
                        ? t("hqSettings.authority.acts.viaProactive")
                        : a.via === "initiative"
                          ? t("hqSettings.authority.acts.viaInitiative")
                          : t("hqSettings.authority.acts.viaTyped"),
                  when: when(a.ts),
                })}
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
