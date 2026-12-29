import { useId } from "react";
import { useConfig } from "../../app/config";
import { engineColor, engineInfo, engineLabel, offeredModels, resolveDefault, useEngineRoster } from "../../app/engineRoster";
import { useStructuredModels } from "../../app/useStructuredModels";
import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { levelsOf } from "../../lib/sessionDefaults";
import { cleanLaunchDefaults, describeLaunchDefaults } from "../../lib/launchDefaults";
import type { LaunchDefaults } from "../../types/api";
import styles from "./ProjectSessionDefaults.module.css";

/** THE project session-defaults editor (#1508), shared by the New project wizard and HQ →
 *  Projects. Agent and permission prompts can each stay on the global default. A model and its
 *  effort belong to ONE agent, so they are only offered once the project names its own agent —
 *  a model never floats free of it when the global default agent changes. An API client's models
 *  come from #1503's cached store (painted at once, revalidated behind); a terminal agent's from
 *  the roster; an agent that takes no model at launch says so. Native radios throughout. */
export function ProjectSessionDefaults({
  value,
  onChange,
  disabled = false,
}: {
  value: LaunchDefaults;
  onChange: (next: LaunchDefaults) => void;
  disabled?: boolean;
}) {
  const t = useT();
  const id = useId();
  const config = useConfig();
  const roster = useEngineRoster();
  const engines = config?.new_session_engines ?? [];
  const runtimeOf = (e: string) => engineInfo(e)?.runtime;
  const apiEngines = engines.filter((e) => runtimeOf(e) === "api" || runtimeOf(e) === "chat");
  const consoleEngines = engines.filter((e) => !apiEngines.includes(e));
  const globalEngine = resolveDefault(
    roster.engines.filter((e) => engines.includes(e.id)),
    config?.agent_defaults?.default_engine,
    "new",
  ).engine;
  const globalBypass = config?.agent_defaults?.bypass ?? true;

  const engine = value.engine ?? "";
  const isApi = !!engine && runtimeOf(engine) === "api";
  const apiModels = useStructuredModels(isApi ? engine : null);
  const apiList = isApi ? apiModels.list : null;
  const consoleModels = !isApi && engine ? offeredModels(engine) : [];
  const takesModel = isApi || (!!engine && engineInfo(engine)?.model_select?.supported === true);
  const models: { id: string; text: string }[] = isApi
    ? (apiList?.status === "ok" ? apiList.models : []).map((m) => ({
        id: m.id,
        text: m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id,
      }))
    : consoleModels.map((m) => ({
        id: m.id,
        text: m.aliases.length ? `${m.aliases[0]} · ${m.id}` : m.id,
      }));
  const model = value.model ?? "";
  const levels = isApi && model ? levelsOf(apiList, model) : [];
  const canBypass = !isApi || engineInfo(engine)?.api?.can_bypass === true;

  const set = (patch: Partial<LaunchDefaults>) => onChange(cleanLaunchDefaults({ ...value, ...patch }));
  const tile = (e: string, label: string, sub?: string) => (
    <label key={e || "global"} className={styles.tile}>
      <input
        type="radio"
        name={`${id}-agent`}
        checked={engine === e}
        disabled={disabled}
        onChange={() => set({ engine: e || undefined, model: undefined, effort: undefined })}
      />
      <span className={styles.tileName}>
        {e && (
          <span className={styles.swatch} style={{ background: engineColor(e) }} aria-hidden="true" />
        )}
        {label}
      </span>
      {sub && <span className={styles.tileSub}>{sub}</span>}
    </label>
  );

  return (
    <div className={styles.root} data-testid="project-session-defaults">
      <div role="radiogroup" aria-label={t("projectSettings.sessionDefaults.agentGroup")} className={styles.group}>
        <div className={styles.tiles}>
          {tile(
            "",
            t("projectSettings.sessionDefaults.globalDefault"),
            globalEngine
              ? t("projectSettings.sessionDefaults.globalNow", { engine: engineLabel(globalEngine) })
              : t("projectSettings.sessionDefaults.globalNowNone"),
          )}
        </div>
        {consoleEngines.length > 0 && (
          <>
            <span className={styles.groupHead}>{t("projectSettings.sessionDefaults.terminal")}</span>
            <div className={styles.tiles}>{consoleEngines.map((e) => tile(e, engineLabel(e)))}</div>
          </>
        )}
        {apiEngines.length > 0 && (
          <>
            <span className={styles.groupHead}>{t("projectSettings.sessionDefaults.api")}</span>
            <div className={styles.tiles}>
              {apiEngines.map((e) => {
                const source = engineInfo(e)?.api?.source;
                return tile(
                  e,
                  engineLabel(e),
                  runtimeOf(e) === "chat"
                    ? t("projectSettings.sessionDefaults.chat")
                    : source
                      ? t("projectSettings.sessionDefaults.via", { engine: engineLabel(source) })
                      : undefined,
                );
              })}
            </div>
          </>
        )}
        {/* A stored agent this host no longer offers stays named, so saving cannot drop it
            silently; the New session form falls back to the global default for it. */}
        {engine && !engines.includes(engine) && (
          <p className={styles.note} role="status">
            {t("projectSettings.sessionDefaults.unavailable", { engine: engineLabel(engine) })}
          </p>
        )}
      </div>

      <div className={styles.row2}>
        {!engine ? (
          <p className={styles.note} data-testid="project-defaults-model-needs-agent">
            {t("projectSettings.sessionDefaults.modelNeedsAgent")}
          </p>
        ) : !takesModel ? (
          <p className={styles.note} data-testid="project-defaults-model-elsewhere">
            {t("projectSettings.sessionDefaults.modelElsewhere", { engine: engineLabel(engine) })}
          </p>
        ) : (
          <label className={styles.field}>
            <span>{t("projectSettings.sessionDefaults.model")}</span>
            <select
              aria-label={t("projectSettings.sessionDefaults.modelLabel")}
              value={model}
              disabled={disabled}
              onChange={(e) => set({ model: e.target.value || undefined, effort: undefined })}
            >
              <option value="">{t("projectSettings.sessionDefaults.modelDefault", { engine: engineLabel(engine) })}</option>
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.text}
                </option>
              ))}
              {model && !models.some((m) => m.id === model) && (
                <option value={model}>
                  {isApi && apiList === null
                    ? t("projectSettings.sessionDefaults.checking", { model })
                    : t("projectSettings.sessionDefaults.noLongerOffered", { model })}
                </option>
              )}
            </select>
            {isApi && apiList === null && (
              <span className={styles.hint}>
                {t("projectSettings.sessionDefaults.asking", { engine: engineLabel(engine) })}
              </span>
            )}
            {isApi && apiList?.status === "unavailable" && (
              <span className={styles.hint}>
                {t("projectSettings.sessionDefaults.modelsUnavailable", {
                  reason: apiList.reason ?? t("projectSettings.sessionDefaults.noModels"),
                })}
              </span>
            )}
          </label>
        )}
        {isApi && model && levels.length > 0 && (
          <label className={styles.field}>
            <span>{t("projectSettings.sessionDefaults.effort")}</span>
            <select
              aria-label={t("projectSettings.sessionDefaults.effortLabel")}
              value={value.effort ?? ""}
              disabled={disabled}
              onChange={(e) => set({ effort: e.target.value || undefined })}
            >
              <option value="">{t("projectSettings.sessionDefaults.effortDefault")}</option>
              {levels.map((l) => (
                <option key={l} value={l}>
                  {l}
                </option>
              ))}
            </select>
          </label>
        )}
      </div>

      <div role="radiogroup" aria-label={t("projectSettings.sessionDefaults.permissionsLabel")} className={styles.group}>
        <span className={styles.groupHead}>{t("projectSettings.sessionDefaults.permissions")}</span>
        <div className={styles.seg}>
          {(
            [
              [
                undefined,
                globalBypass
                  ? t("projectSettings.sessionDefaults.globalSkip")
                  : t("projectSettings.sessionDefaults.globalAsk"),
              ],
              [false, t("projectSettings.sessionDefaults.askEveryTime")],
              [true, t("projectSettings.sessionDefaults.skipPrompts")],
            ] as const
          ).map(([v, label]) => (
            <label key={String(v)} className={styles.segOpt}>
              <input
                type="radio"
                name={`${id}-bypass`}
                checked={value.bypass === v}
                disabled={disabled}
                onChange={() => set({ bypass: v })}
              />
              <span>{label}</span>
            </label>
          ))}
        </div>
        {engine && !canBypass && (
          <p className={styles.note}>
            {t("projectSettings.sessionDefaults.cantSkip", { engine: engineLabel(engine) })}
          </p>
        )}
      </div>

      <p className={styles.summary} data-testid="project-defaults-summary">
        {rich(
          t(
            "projectSettings.sessionDefaults.summary",
            protect({ summary: describeLaunchDefaults(value, { engine: globalEngine, bypass: globalBypass }) }),
          ),
          [(s) => <b>{s}</b>],
        )}
      </p>
    </div>
  );
}
