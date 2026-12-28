import { PushDevices } from "../components/pulse/PushDevices";
import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { useConfig, useConfigRefresh, useConfigReload } from "../app/config";
import { api, ApiError } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { t as tr } from "../lib/i18n/runtime";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { AutomationPolicy, AutomationScope, OrchestratorConfig, OrchestratorTier } from "../types/api";
import styles from "./Settings.module.css";
import { promptPath } from "./settingsTabs";
import { asIs } from "../lib/i18n/asIs";

const FALLBACK: OrchestratorConfig = {
  enabled: false,
  autonomy: "suggest",
  allowed_verbs: ["continue"],
  auto_verbs_ceiling: ["continue"],
  confidence_min: 0.75,
  interval_minutes: 10,
  max_actions_per_pass: 4,
  proposal_ttl_minutes: 30,
  stale_hours: 24,
  nudge_template: "",
  notify: "escalations",
  configured: false,
  default_nudge_template: "",
  auto_ai_directions: false,
  ai_direction_confidence_min: 0.9,
  ai_direction_confidence_floor: 0.9,
  ai_direction_confidence_max: 1,
  judge_confidence_min: 0.9,
  judge_confidence_floor: 0.9,
  judge_confidence_max: 1,
};

/** Idle-window presets (#768). The useful values are few and the units need saying, so a
 *  select beats a free number field — but the stored value is not restricted to these. Each
 *  label is read when it is shown. */
const STALE_PRESETS: [number, () => string][] = [
  [6, () => tr("aiSettings.orch.stale6h")],
  [12, () => tr("aiSettings.orch.stale12h")],
  [24, () => tr("aiSettings.orch.stale1d")],
  [48, () => tr("aiSettings.orch.stale2d")],
  [168, () => tr("aiSettings.orch.stale1w")],
];

const TIER_LABELS: Record<OrchestratorTier, string> = {
  get off() { return tr("aiSettings.orch.tierOff"); },
  get suggest() { return tr("aiSettings.orch.tierSuggest"); },
  get yolo() { return tr("aiSettings.orch.tierYolo"); },
};

const readable = (policy: AutomationPolicy | undefined) =>
  typeof policy?.revision === "string" && policy.revision !== "" && policy.revision !== "invalid";

/** HQ autonomy (#2037): one editor and one accepted revision per server scope. Only one write
 * may be in flight in an editor. A conflict reloads without replay; unreadable authority disables
 * editing. The legacy combined orchestrator endpoint is never a fallback. */
export function OrchestratorSettings({ scope = "session" }: { scope?: AutomationScope }) {
  const t = useT();
  const config = useConfig();
  const cfgBlock = config?.automation?.version === 1 ? config.automation[scope] : undefined;
  const available = readable(cfgBlock);
  const mission = scope === "mission";
  const title = mission ? t("aiSettings.orch.titleMission") : t("aiSettings.orch.titleSession");
  const refreshConfig = useConfigRefresh();
  const reloadConfig = useConfigReload();
  // Rides on the in-app prompt link so the #155 "Back to sessions" target survives the hop.
  const location = useLocation();
  const [block, setBlock] = useState<OrchestratorConfig & { revision: string }>(
    { ...FALLBACK, revision: "invalid", ...cfgBlock },
  );
  const [synced, setSynced] = useState(cfgBlock);
  if (cfgBlock !== synced) {
    setSynced(cfgBlock);
    setBlock({ ...FALLBACK, revision: "invalid", ...cfgBlock });
  }

  const [intervalDraft, setIntervalDraft] = useState(
    String(block.interval_minutes),
  );
  const [confDraft, setConfDraft] = useState(block.confidence_min);
  const [aiConfDraft, setAiConfDraft] = useState(block.ai_direction_confidence_min);
  /** The judgment threshold (#1088). An older server may not send it: the floor is the answer. */
  const judgeFloor = block.judge_confidence_floor ?? 0.9;
  const judgeMax = block.judge_confidence_max ?? 1;
  const judgeMin = block.judge_confidence_min ?? judgeFloor;
  const [judgeDraft, setJudgeDraft] = useState(judgeMin);
  const [nudgeDraft, setNudgeDraft] = useState(block.nudge_template);
  const [seeded, setSeeded] = useState(block);
  if (seeded !== block) {
    setSeeded(block);
    setIntervalDraft(String(block.interval_minutes));
    setConfDraft(block.confidence_min);
    setAiConfDraft(block.ai_direction_confidence_min);
    setJudgeDraft(block.judge_confidence_min ?? block.judge_confidence_floor ?? 0.9);
    setNudgeDraft(block.nudge_template);
  }

  const [error, setError] = useState<Said | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const busy = useRef(false);
  const [readFailed, setReadFailed] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  // #922: cancel an existing toast timer and fence async continuations after unmount.
  // Re-arm in the effect body for StrictMode's mount/unmount/mount cycle.
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      clearTimeout(savedTimer.current);
    };
  }, []);

  // Serialize writes so the next edit uses the revision the preceding response actually accepted.
  // The fieldset disables interaction; the ref also fences blur/pointer events in the same frame.
  const save = async (partial: Record<string, unknown>) => {
    if (busy.current || !available || readFailed) return;
    busy.current = true;
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const r = await api.setAutomationPolicy(scope, block.revision, partial);
      if (r.version !== 1 || r.scope !== scope || !readable(r.policy)) {
        if (alive.current) setReadFailed(true);
        throw new Error(asIs("The accepted policy could not be read.")); // internal: the catch shows a catalog line
      }
      if (alive.current) setBlock({ ...FALLBACK, ...r.policy });
      // Shared, and deliberately ungated: the save succeeded server-side and `ConfigCtx` is
      // owned by a provider above this panel. Gating it would reintroduce the stale-config
      // failure for the operator who navigated away. Only component-local work is gated.
      refreshConfig();
      if (!alive.current) return;
      clearTimeout(savedTimer.current);
      setSaved(true);
      savedTimer.current = setTimeout(() => setSaved(false), 1500);
    } catch (e) {
      if (!alive.current) return;
      setBlock((current) => ({ ...current })); // Reset any unsaved slider/text draft too.
      if (e instanceof ApiError && e.status === 409) {
        setReadFailed(true);
        const loaded = await reloadConfig().catch(() => false);
        if (!alive.current) return;
        setReadFailed(!loaded);
        setError(loaded
          ? keep("aiSettings.orch.conflictLoaded")
          : keep("aiSettings.orch.conflictUnread"));
        return;
      }
      if (e instanceof ApiError && e.status === 503) setReadFailed(true);
      setError(
        e instanceof ApiError && e.status === 422
          ? e.message
          : e instanceof ApiError && e.status === 503
            ? keep("aiSettings.orch.unavailable")
            : keep("aiSettings.orch.saveFailed"),
      );
    } finally {
      busy.current = false;
      if (alive.current) setSaving(false);
    }
  };

  const reload = async () => {
    if (busy.current) return;
    busy.current = true;
    setSaving(true);
    const loaded = await reloadConfig().catch(() => false);
    busy.current = false;
    if (!alive.current) return;
    setSaving(false);
    setReadFailed(!loaded);
    setError(loaded ? null : keep("aiSettings.orch.reloadFailed"));
  };

  const commitConf = () => {
    // Nothing to write when the drag ended where it started — a click on the track that lands
    // on the current value should not cost a round trip.
    if (confDraft === block.confidence_min) return;
    void save({ confidence_min: confDraft });
  };

  // Same drag-then-save rule as `commitConf` (#776): `onChange` fires per pixel, and a locked
  // read-modify-write of prefs.json per pixel is what made the panel feel stuck.
  const commitAiConf = () => {
    if (aiConfDraft === block.ai_direction_confidence_min) return;
    void save({ ai_direction_confidence_min: aiConfDraft });
  };

  // Same drag-then-save rule (#776): ONE write on release, never one per pixel.
  const commitJudge = () => {
    if (judgeDraft === judgeMin) return;
    void save({ judge_confidence_min: judgeDraft });
  };

  const commitInterval = () => {
    const n = Number(intervalDraft);
    if (!Number.isInteger(n) || n < 5 || n > 1440) {
      setIntervalDraft(String(block.interval_minutes));
      setError(keep("aiSettings.orch.intervalInvalid"));
      return;
    }
    setError(null);
    if (n !== block.interval_minutes) void save({ interval_minutes: n });
  };

  const commitNudge = () => {
    if (nudgeDraft !== block.nudge_template)
      void save({ nudge_template: nudgeDraft });
  };

  const blurOnEnter = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") e.currentTarget.blur();
  };

  // The manual pass (#929). It used to live on the Pulse route inside the orchestrator panel,
  // which that issue removes — but it is the one control the degraded badge tells the operator
  // to reach for, so it moves here beside the configuration rather than going away with the
  // chrome. Without this the badge would name a recovery with nothing to press.
  const [running, setRunning] = useState(false);
  const [passNote, setPassNote] = useState<Said | null>(null);
  const runNow = async () => {
    if (running) return;
    setRunning(true);
    setPassNote(null);
    try {
      const s = await api.orchestrate();
      // The assessment is the pass's own words; falling back to a fixed string would claim a
      // result the server never reported.
      setPassNote(s.assessment || keep("aiSettings.orch.passComplete"));
    } catch (e) {
      setPassNote(
        e instanceof ApiError ? e.message : keep("aiSettings.orch.passFailed"),
      );
    } finally {
      setRunning(false);
    }
  };

  return (
    <section className={styles.section} aria-labelledby={`${scope}-orch-h`}>
      <h2 id={`${scope}-orch-h`}>{title}</h2>
      <p className={styles.hint}>
        {mission ? t("aiSettings.orch.introMission") : t("aiSettings.orch.introSession")}
        {" "}{t("aiSettings.orch.introEndpoint")}
      </p>
      {!block.configured && (
        <p className={styles.hint}>
          {t("aiSettings.orch.notConfigured")}
        </p>
      )}
      {(error || !available || readFailed) && (
        <div className={styles.err} role="alert">
          <p>{error ? said(t, error) : t("aiSettings.orch.unreadable")}</p>
          {(!available || readFailed) && (
            <button type="button" className={styles.secBtn} disabled={saving} onClick={() => void reload()}>
              {t("aiSettings.orch.reload")}
            </button>
          )}
        </div>
      )}
      {saved && (
        <p className={styles.ok} role="status">
          {t("aiSettings.orch.saved")}
        </p>
      )}

      <fieldset className={styles.policyFields} disabled={saving || !available || readFailed}>
      <label className={styles.aiToggle}>
        <input
          type="checkbox"
          checked={block.enabled}
          onChange={(e) => void save({ enabled: e.currentTarget.checked })}
        />
        <span>{mission ? t("aiSettings.orch.allowMission") : t("aiSettings.orch.allowSession")}</span>
      </label>
      <p className={styles.hint}>
        {mission
          ? t("aiSettings.orch.allowMissionHint")
          : t("aiSettings.orch.allowSessionHint")}
      </p>

      {!mission && <div className={styles.aiField} data-testid="orchestrator-run">
        <div className={styles.aiActions}>
          <button
            type="button"
            className={`${styles.secBtn} shine`}
            onClick={() => void runNow()}
            disabled={running || !block.configured}
          >
            {running ? t("aiSettings.orch.thinking") : t("aiSettings.orch.runNow")}
          </button>
        </div>
        <p className={styles.hint}>{t("aiSettings.orch.runNowHint")}</p>
        {passNote && (
          <p className={styles.hint} role="status">
            {said(t, passNote)}
          </p>
        )}
      </div>}

      <div className={styles.aiField}>
        <label className={styles.aiFieldLabel} htmlFor={`${scope}-orch-tier`}>
          {t("aiSettings.orch.autonomy")}
        </label>
        <select
          id={`${scope}-orch-tier`}
          className={styles.aiInput}
          value={block.autonomy}
          onChange={(e) => void save({ autonomy: e.target.value })}
        >
          {(Object.keys(TIER_LABELS) as OrchestratorTier[]).map((tier) => (
            <option key={tier} value={tier}>
              {tier === "off" && mission ? t("aiSettings.orch.tierOffMission") : TIER_LABELS[tier]}
            </option>
          ))}
        </select>
        {/* The tier alone doesn't tell the whole story, and implying it does would be the
            dangerous reading. Say plainly what YOLO can type on its own (#983): only operator
            text, the objective's direction or the default nudge, never words the AI wrote. */}
        <p className={`${styles.hint} ${styles.callout}`} data-testid="orchestrator-yolo-copy">
          {rich(mission ? t("aiSettings.orch.yoloMission") : t("aiSettings.orch.yoloSession"), [
            (s) => <strong>{s}</strong>,
            (s) => <strong>{s}</strong>,
          ])}
          {/* …UNLESS THE OPERATOR TURNED ON THE ONE EXCEPTION (#983 P4). With the toggle off this
              paragraph is exactly P3's, and it is true; with it on, the sentence above would be a
              flat untruth, so the exception is stated here rather than only next to the toggle. */}
          {mission && block.auto_ai_directions ? (
            <>
              {" "}
              {rich(
                t(
                  "aiSettings.orch.yoloException",
                  protect({ confidence: block.ai_direction_confidence_min.toFixed(2) }),
                ),
                [(s) => <strong>{s}</strong>],
              )}
            </>
          ) : null}
        </p>
      </div>

      {mission && <div className={styles.aiField} data-testid="orchestrator-mission-bypass">
        <p className={styles.hint}>{t("aiSettings.orch.missionBypass")}</p>
      </div>}

      <div className={styles.aiField}>
        <label className={styles.aiFieldLabel} htmlFor={`${scope}-orch-conf`}>
          {t("aiSettings.orch.confidence")}
        </label>
        <div className={styles.aiIntervalRow}>
          {/* Drag updates LOCAL state only; the save happens once, on release. `onChange` fires
              continuously while dragging, so saving there issued a full locked read-modify-write
              of prefs.json per pixel — 43 in one second, measured — which serialized into the
              "stuck and slow" and painted a false "Couldn't save" (#776). */}
          <input
            id={`${scope}-orch-conf`}
            type="range"
            min={0.5}
            max={0.95}
            step={0.05}
            value={confDraft}
            onChange={(e) => setConfDraft(Number(e.target.value))}
            onPointerUp={commitConf}
            onKeyUp={commitConf}
            onBlur={commitConf}
          />
          <span>{confDraft.toFixed(2)}</span>
        </div>
        <p className={styles.hint}>{t("aiSettings.orch.confidenceHint")}</p>
      </div>

      {/* THE SUPERVISOR'S JUDGMENT FLOOR (#1088). What judging is, that the floor cannot be lowered,
          and that confidence is the model's own opinion — beside the control, never in a tooltip. */}
      {mission && <div className={styles.aiField} data-testid="orchestrator-judge">
        <label className={styles.aiFieldLabel} htmlFor={`${scope}-orch-judge-conf`}>
          {t("aiSettings.orch.judge")}
        </label>
        <div className={styles.aiIntervalRow}>
          <input
            id={`${scope}-orch-judge-conf`}
            type="range"
            min={judgeFloor}
            max={judgeMax}
            step={0.01}
            value={judgeDraft}
            onChange={(e) => setJudgeDraft(Number(e.target.value))}
            onPointerUp={commitJudge}
            onKeyUp={commitJudge}
            onBlur={commitJudge}
            data-testid="judge-threshold"
          />
          <span data-testid="judge-threshold-value">{judgeDraft.toFixed(2)}</span>
        </div>
        <p className={styles.hint}>
          {rich(t("aiSettings.orch.judgeHint"), [
            (s) => <strong>{s}</strong>,
            (s) => <strong>{s}</strong>,
          ])}
        </p>
        <p className={styles.hint}>
          {rich(t("aiSettings.orch.judgeFloor", protect({ floor: judgeFloor.toFixed(2) })), [
            (s) => <strong>{s}</strong>,
          ])}
        </p>
      </div>}

      {/* AUTONOMOUS AI-WRITTEN DIRECTIONS (#983 P4). The one mode in which a model authors the
          bytes typed into a permission-bypassed agent. The honest-limits warning sits BESIDE the
          control, never in a tooltip: a caveat you have to hover to discover is not a disclosure. */}
      {mission && <div className={styles.aiField} data-testid="orchestrator-auto-ai">
        <label className={styles.aiToggle}>
          <input
            type="checkbox"
            checked={block.auto_ai_directions}
            disabled={block.autonomy !== "yolo"}
            onChange={(e) =>
              void save({ auto_ai_directions: e.currentTarget.checked })
            }
            data-testid="auto-ai-toggle"
          />
          <span>{t("aiSettings.orch.autoAi")}</span>
        </label>
        <p className={`${styles.hint} ${styles.callout} ${styles.calloutWarn}`} data-testid="auto-ai-warning">
          {rich(t("aiSettings.orch.autoAiWarning"), [(s) => <strong>{s}</strong>])}
        </p>
        {block.autonomy !== "yolo" ? (
          <p className={styles.hint} data-testid="auto-ai-tier-note">
            {rich(t("aiSettings.orch.autoAiTierNote"), [(s) => <strong>{s}</strong>])}
          </p>
        ) : null}
        {mission && block.auto_ai_directions ? (
          <>
            <label className={styles.aiFieldLabel} htmlFor={`${scope}-orch-ai-conf`}>
              {t("aiSettings.orch.autoAiThreshold")}
            </label>
            <div className={styles.aiIntervalRow}>
              <input
                id={`${scope}-orch-ai-conf`}
                type="range"
                min={block.ai_direction_confidence_floor}
                max={block.ai_direction_confidence_max}
                step={0.01}
                value={aiConfDraft}
                onChange={(e) => setAiConfDraft(Number(e.target.value))}
                onPointerUp={commitAiConf}
                onKeyUp={commitAiConf}
                onBlur={commitAiConf}
                data-testid="auto-ai-threshold"
              />
              <span data-testid="auto-ai-threshold-value">
                {aiConfDraft.toFixed(2)}
              </span>
            </div>
            <p className={styles.hint}>
              {t("aiSettings.orch.autoAiFloor", { floor: block.ai_direction_confidence_floor.toFixed(2) })}
            </p>
          </>
        ) : null}
      </div>}

      {!mission && <div className={styles.aiField}>
        <label className={styles.aiFieldLabel} htmlFor={`${scope}-orch-interval`}>
          {t("aiSettings.orch.interval")}
        </label>
        <div className={styles.aiIntervalRow}>
          <input
            id={`${scope}-orch-interval`}
            className={`${styles.aiInput} ${styles.aiIntervalInput}`}
            type="number"
            min={5}
            max={1440}
            value={intervalDraft}
            onChange={(e) => setIntervalDraft(e.target.value)}
            onBlur={commitInterval}
            onKeyDown={blurOnEnter}
          />
          <span>{t("aiSettings.orch.minutes")}</span>
        </div>
        <p className={styles.hint}>{t("aiSettings.orch.intervalHint")}</p>
      </div>}

      <div className={styles.aiField}>
        <label className={styles.aiFieldLabel} htmlFor={`${scope}-orch-notify`}>
          {t("aiSettings.orch.notify")}
        </label>
        <select
          id={`${scope}-orch-notify`}
          className={styles.aiInput}
          value={block.notify}
          onChange={(e) => void save({ notify: e.target.value })}
        >
          <option value="none">{t("aiSettings.orch.notifyNone")}</option>
          <option value="escalations">{t("aiSettings.orch.notifyEscalations")}</option>
          <option value="all">{t("aiSettings.orch.notifyAll")}</option>
        </select>
      </div>

      {!mission && <div className={styles.aiField}>
        <label className={styles.aiFieldLabel} htmlFor={`${scope}-orch-stale`}>
          {t("aiSettings.orch.stale")}
        </label>
        <select
          id={`${scope}-orch-stale`}
          className={styles.aiInput}
          value={String(block.stale_hours)}
          onChange={(e) => void save({ stale_hours: Number(e.target.value) })}
        >
          {/* The server accepts 1–720; these presets are a convenience, not the schema. A
              stored value outside them (set by hand, or by a preset a later version drops)
              would otherwise make the select render its FIRST option — silently showing a
              window the operator never chose, and saving it the moment they touch anything
              else. Carry the real value as its own option instead. */}
          {!STALE_PRESETS.some(([h]) => h === block.stale_hours) && (
            <option value={String(block.stale_hours)}>
              {t("aiSettings.orch.staleHours", { count: block.stale_hours, n: String(block.stale_hours) })}
            </option>
          )}
          {STALE_PRESETS.map(([h, label]) => (
            <option key={h} value={String(h)}>
              {label()}
            </option>
          ))}
        </select>
        <p className={styles.hint}>{t("aiSettings.orch.staleHint")}</p>
      </div>}

      {!mission && <div className={styles.aiField}>
        <p className={styles.hint}>
          {rich(t("aiSettings.orch.promptLink"), [
            (s) => (
              <Link
                className={styles.nameLink}
                to={promptPath("orchestrator_pass")}
                state={location.state}
              >
                {s}
              </Link>
            ),
          ])}
        </p>
      </div>}


      <div className={styles.aiField}>
        <label className={styles.aiFieldLabel} htmlFor={`${scope}-orch-nudge`}>
          {mission ? t("aiSettings.orch.nudgeMission") : t("aiSettings.orch.nudge")}
        </label>
        <textarea
          id={`${scope}-orch-nudge`}
          className={`${styles.aiInput} ${styles.aiPrompt}`}
          rows={2}
          maxLength={2000}
          value={nudgeDraft}
          onChange={(e) => setNudgeDraft(e.target.value)}
          onBlur={commitNudge}
        />
        <p className={styles.hint}>{t("aiSettings.orch.nudgeHint")}</p>
        <div className={styles.aiActions}>
          <button
            type="button"
            className={`${styles.secBtn} shine`}
            onClick={() => {
              setNudgeDraft(block.default_nudge_template);
              void save({ nudge_template: block.default_nudge_template });
            }}
          >
            {t("aiSettings.orch.nudgeReset")}
          </button>
        </div>
      </div>
      </fieldset>
      {!mission && <PushDevices />}
    </section>
  );
}
