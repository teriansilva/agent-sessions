/** The HQ model rows retain their existing save APIs and independent field inheritance. */
import { useCallback, useEffect, useRef, useState } from "react";
import { useConfigRefresh } from "../app/config";
import { api } from "../lib/api";
import { t as tr } from "../lib/i18n/runtime";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { HqModelChoice, HqThinking } from "../types/hq";
import styles from "./Settings.module.css";

// Labels are getters: read in the language active when shown, never frozen at import.
const THINKING: { readonly value: HqThinking; readonly label: string }[] = [
  { value: "hq", get label() { return tr("hqSettings.models.thinking.hq"); } },
  { value: "auto", get label() { return tr("hqSettings.models.thinking.auto"); } },
  { value: "off", get label() { return tr("hqSettings.models.thinking.off"); } },
  { value: "low", get label() { return tr("hqSettings.models.thinking.low"); } },
  { value: "medium", get label() { return tr("hqSettings.models.thinking.medium"); } },
  { value: "high", get label() { return tr("hqSettings.models.thinking.high"); } },
];
const ROWS = [
  {
    id: "typed",
    get label() { return tr("hqSettings.models.typed.label"); },
    get detail() { return tr("hqSettings.models.typed.detail"); },
    get modelLabel() { return tr("hqSettings.models.typed.model"); },
    get thinkingLabel() { return tr("hqSettings.models.typed.thinking"); },
  },
  {
    id: "route",
    get label() { return tr("hqSettings.models.route.label"); },
    get detail() { return tr("hqSettings.models.route.detail"); },
    get modelLabel() { return tr("hqSettings.models.route.model"); },
    get thinkingLabel() { return tr("hqSettings.models.route.thinking"); },
  },
  {
    id: "call",
    get label() { return tr("hqSettings.models.call.label"); },
    get detail() { return tr("hqSettings.models.call.detail"); },
    get modelLabel() { return tr("hqSettings.models.call.model"); },
    get thinkingLabel() { return tr("hqSettings.models.call.thinking"); },
  },
  {
    id: "mission",
    get label() { return tr("hqSettings.models.mission.label"); },
    get detail() { return tr("hqSettings.models.mission.detail"); },
    get modelLabel() { return tr("hqSettings.models.mission.model"); },
    get thinkingLabel() { return tr("hqSettings.models.mission.thinking"); },
  },
  {
    id: "second",
    get label() { return tr("hqSettings.models.second.label"); },
    get detail() { return tr("hqSettings.models.second.detail"); },
    get modelLabel() { return tr("hqSettings.models.second.model"); },
    get thinkingLabel() { return tr("hqSettings.models.second.thinking"); },
  },
] as const;
type Row = typeof ROWS[number]["id"];
type Choices = Partial<Record<Row, HqModelChoice>>;
const isChoice = (v: unknown): v is HqModelChoice => {
  if (!v || typeof v !== "object") return false;
  const c = v as HqModelChoice;
  return typeof c.model === "string" && THINKING.some((o) => o.value === c.thinking);
};
const levelLabel = (value: string) => THINKING.find((o) => o.value === value)?.label ?? value;

export function HqModelsSettings() {
  const t = useT();
  const refresh = useConfigRefresh();
  const live = useRef(false);
  const settingsRead = useRef(0);
  const catalogRead = useRef(0);
  const writing = useRef(new Set<Row>());
  const [choices, setChoices] = useState<Choices>({});
  const [busy, setBusy] = useState<Partial<Record<Row, boolean>>>({});
  const [errors, setErrors] = useState<Partial<Record<Row, Said>>>({});
  const [saved, setSaved] = useState<Partial<Record<Row, boolean>>>({});
  const [loading, setLoading] = useState(true);
  const [readError, setReadError] = useState<Said | null>(null);
  const [endpoint, setEndpoint] = useState<{ model: string; thinking: string } | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [catalogError, setCatalogError] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);

  const loadSettings = useCallback(async () => {
    if (writing.current.size) return;
    const generation = ++settingsRead.current;
    setLoading(true);
    const [cfg, call] = await Promise.allSettled([api.config(), api.voiceSettings()]);
    if (!live.current || generation !== settingsRead.current) return;
    const next: Choices = {};
    if (cfg.status === "fulfilled" && cfg.value) {
      const c = cfg.value;
      for (const row of ["typed", "mission", "second"] as const) {
        const choice = c.hq_models?.[row];
        if (isChoice(choice)) next[row] = choice;
      }
      if (isChoice(c.hq_route)) next.route = { model: c.hq_route.model, thinking: c.hq_route.thinking };
      // "" stands for "no model configured", named at render.
      setEndpoint({ model: c.ai_review?.model || "", thinking: c.ai_review?.thinking || "auto" });
    } else setEndpoint(null);
    if (call.status === "fulfilled") {
      const c = { model: call.value?.hq_model, thinking: call.value?.thinking };
      if (isChoice(c)) next.call = c;
    }
    setChoices(next);
    setErrors({});
    setSaved({});
    setReadError(ROWS.every((row) => next[row.id]) ? null : keep("hqSettings.models.readFailed"));
    setLoading(false);
  }, []);

  const loadModels = useCallback(async (fresh = false) => {
    const generation = ++catalogRead.current;
    setCatalogLoading(true);
    try {
      const result = await api.aiReviewModels(fresh ? { refresh: true } : undefined);
      if (!Array.isArray(result?.models)) throw new Error("no model list");
      if (live.current && generation === catalogRead.current) {
        setModels(result.models.filter((m) => typeof m === "string" && m));
        setCatalogError(false);
      }
    } catch {
      if (live.current && generation === catalogRead.current) setCatalogError(true);
    } finally {
      if (live.current && generation === catalogRead.current) setCatalogLoading(false);
    }
  }, []);

  useEffect(() => {
    live.current = true;
    void loadSettings();
    void loadModels();
    // A new mount/read advances its generation; an unmount suppresses every late response.
    return () => { live.current = false; };
  }, [loadSettings, loadModels]);

  const save = async (row: Row, patch: Partial<HqModelChoice>) => {
    if (writing.current.has(row) || loading || !choices[row]) return;
    writing.current.add(row);
    setBusy((c) => ({ ...c, [row]: true }));
    setErrors((c) => ({ ...c, [row]: "" }));
    setSaved((c) => ({ ...c, [row]: false }));
    try {
      let accepted: unknown;
      if (row === "call") {
        const response = await api.saveVoiceSettings({
          ...(patch.model !== undefined ? { hq_model: patch.model } : {}),
          ...(patch.thinking !== undefined ? { thinking: patch.thinking } : {}),
        });
        accepted = { model: response.hq_model, thinking: response.thinking };
      } else {
        const response = await api.setPrefs(row === "route"
          ? { hq_route: patch } : { hq_models: { [row]: patch } });
        accepted = row === "route" ? response.hq_route
          : (response.hq_models as Choices | undefined)?.[row];
      }
      if (!isChoice(accepted)) {
        if (live.current) setErrors((c) => ({ ...c, [row]: keep("hqSettings.models.savedUnreadable") }));
        return;
      }
      if (live.current) {
        const choice = accepted;
        setChoices((c) => ({ ...c, [row]: choice }));
        setSaved((c) => ({ ...c, [row]: true }));
      }
      refresh();
    } catch (e) {
      if (live.current) setErrors((c) => ({ ...c, [row]: e instanceof Error ? e.message : keep("hqSettings.models.saveFailed") }));
    } finally {
      writing.current.delete(row);
      if (live.current) setBusy((c) => ({ ...c, [row]: false }));
    }
  };

  const source = (row: Row, field: keyof HqModelChoice) => {
    const own = choices[row]?.[field];
    if (row === "second" && field === "model" && !own) return t("hqSettings.models.second.noneSource");
    if (own && (field === "model" || own !== "hq")) return t("hqSettings.models.own", { value: field === "thinking" ? levelLabel(own) : own });
    const root = !endpoint ? t("hqSettings.models.rootUnavailable")
      : field === "thinking" ? levelLabel(endpoint.thinking) : endpoint.model || t("hqSettings.models.configuredModel");
    if (row === "route" || row === "mission") {
      const call = choices.call?.[field];
      const inherited = call && (field === "model" || call !== "hq") ? (field === "thinking" ? levelLabel(call) : call) : root;
      return t("hqSettings.models.fromCall", { inherited, root });
    }
    return t("hqSettings.models.fromEndpoint", { root });
  };

  return (
    <section className={styles.section} aria-labelledby="hq-models-h" data-testid="hq-models-settings">
      <h2 id="hq-models-h">{t("hqSettings.models.title")}</h2>
      <p className={styles.hint}>{t("hqSettings.models.hint")}</p>
      {readError && <div role="alert" className={styles.err}>
        <p>{said(t, readError)}</p>
        <button className={styles.secBtnGhost} disabled={loading || Object.values(busy).some(Boolean)} onClick={() => void loadSettings()}>{t("hqSettings.models.reloadSettings")}</button>
      </div>}
      {catalogError && <p className={styles.hint}>{t("hqSettings.models.catalogError")}</p>}
      <button type="button" className={styles.secBtnGhost} disabled={catalogLoading} onClick={() => void loadModels(true)}>
        {catalogLoading ? t("hqSettings.models.readingList") : t("hqSettings.models.reloadList")}
      </button>
      <div className={styles.modelRows}>
        {ROWS.map(({ id, label, detail, modelLabel, thinkingLabel }) => {
          const value = choices[id];
          return <fieldset key={id} className={styles.modelRow} disabled={loading || busy[id] || !value}>
            <legend>{label}</legend>
            <p className={styles.hint}>{detail}</p>
            <div className={styles.modelGrid}>
              <div className={styles.aiField}>
                <label className={styles.aiFieldLabel} htmlFor={`hq-model-${id}`}>{modelLabel}</label>
                <select id={`hq-model-${id}`} className={styles.aiInput} value={value?.model ?? ""}
                  onChange={(e) => void save(id, { model: e.currentTarget.value })}
                  data-testid={id === "route" ? "hq-route-model" : id === "call" ? "hq-calls-model" : undefined}>
                  <option value="">{t(id === "second" ? "hqSettings.models.second.none" : "hqSettings.models.inherit")}</option>
                  {[...new Set([...(value?.model ? [value.model] : []), ...models])].map((model) => <option key={model} value={model}>{model}</option>)}
                </select>
                <p className={styles.modelSource}>{source(id, "model")}</p>
              </div>
              <div className={styles.aiField}>
                <label className={styles.aiFieldLabel} htmlFor={`hq-thinking-${id}`}>{thinkingLabel}</label>
                <select id={`hq-thinking-${id}`} className={styles.aiInput} value={value?.thinking ?? "hq"}
                  onChange={(e) => void save(id, { thinking: e.currentTarget.value as HqThinking })}
                  data-testid={id === "route" ? "hq-route-thinking" : id === "call" ? "hq-calls-thinking" : undefined}>
                  {THINKING.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
                <p className={styles.modelSource}>{source(id, "thinking")}</p>
              </div>
            </div>
            {errors[id] && <div role="alert" className={styles.err}>
              <p>{said(t, errors[id])}</p>
              <button type="button" className={styles.secBtnGhost} disabled={Object.values(busy).some(Boolean)} onClick={() => void loadSettings()}>{t("hqSettings.models.reloadSettings")}</button>
            </div>}
            {saved[id] && <p role="status" className={styles.ok}>{t("hqSettings.models.saved")}</p>}
          </fieldset>;
        })}
      </div>
    </section>
  );
}
