import { useRef, useState } from "react";
import { useConfig, useConfigReload } from "../../app/config";
import { useStructuredModels } from "../../app/useStructuredModels";
import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { levelsOf, resolveSessionDefault } from "../../lib/sessionDefaults";
import { structuredModelsStore } from "../../lib/structuredModelsStore";
import button from "../ui/actionButton.module.css";
import s from "./SessionDefaults.module.css";

/** "New sessions" on an API client's agent page (#1407): the model and reasoning level a new
 *  session of this client starts with. They only PRESELECT the new-session screen; each session
 *  can still choose for itself, and a running session keeps what it started with.
 *
 *  Both choices come from the client's OWN list (`/api/structured/clients/{id}/models`), the same
 *  list the server validates the save and every create against. A level belongs to a model, so
 *  none can be saved beside the client's default. The list is the New session form's cached one
 *  (#1503): painted at once, revalidated behind it. */
export function SessionDefaults({
  engine,
  label,
  source,
}: {
  engine: string;
  label: string;
  /** The console agent this client drives — the owner of the model list. */
  source: string;
}) {
  const t = useT();
  const config = useConfig();
  const reloadConfig = useConfigReload();
  const saved = config?.agent_defaults?.session_defaults?.[engine] ?? null;
  const { list } = useStructuredModels(engine);

  const resolved = resolveSessionDefault(saved, list);
  // The form: null = untouched (shows the resolved default). A draft and a status belong to the
  // client they were made for (#1412 review): on another client's page they read as absent, so
  // an unsaved choice can never be submitted — or a late save announced — for the wrong client.
  const [draft, setForm] = useState<{ engine: string; model: string; effort: string } | null>(null);
  const form = draft?.engine === engine ? draft : null;
  const model = form?.model ?? resolved.model ?? "default";
  const levels = levelsOf(list, model);
  const effort =
    form?.effort ?? (model === resolved.model ? resolved.effort : null) ?? "default";
  const [busy, setBusy] = useState(false);
  const [shown, setShown] = useState<{ engine: string; ok: boolean; text: Said } | null>(null);
  const status = shown?.engine === engine ? shown : null;
  const setStatus = (v: { ok: boolean; text: Said } | null) =>
    setShown(v && { engine: savingFor.current, ...v });
  // The client a save in flight was made for; its result is filed under it, never the page's
  // current one.
  const savingFor = useRef(engine);

  const listOk = list?.status === "ok";
  const dirty =
    form !== null &&
    (model !== (saved?.model ?? "default") ||
      (model !== "default" && effort !== (saved?.effort ?? "default")));

  const save = async (clear = false) => {
    if (busy) return;
    savingFor.current = engine;
    setBusy(true);
    setStatus(null);
    try {
      await api.setAgentDefaults({
        session_defaults: {
          [engine]:
            clear || model === "default"
              ? null
              : { model, effort: effort === "default" ? null : effort },
        },
      });
      // The new-session screen reads these through the config: "Saved" is announced only once
      // the app reads the new defaults (#1407 PR review), one retry for a superseded/failed read.
      const ok = (await reloadConfig()) || (await reloadConfig());
      setForm(null);
      setStatus(
        ok
          ? {
              ok: true,
              text: clear
                ? keep("agents.defaults.session.cleared", { label, source })
                : keep("agents.defaults.session.saved", { label }),
            }
          : {
              ok: false,
              text: keep("agents.defaults.session.reloadFailed"),
            },
      );
    } catch (e) {
      setStatus({
        ok: false,
        text: e instanceof ApiError && e.message ? e.message : keep("agents.defaults.session.saveFailed"),
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={s.root} data-testid="session-defaults">
      <p className={s.lead}>{t("agents.defaults.session.lead", { label })}</p>
      {resolved.modelStale && (
        <p className={s.warn} role="status" data-testid="session-defaults-stale">
          {rich(t("agents.defaults.session.modelStale", protect({ model: resolved.modelStale, source })), [
            (x) => <code>{x}</code>,
          ])}
        </p>
      )}
      {resolved.effortStale && (
        <p className={s.warn} role="status" data-testid="session-defaults-stale">
          {rich(t("agents.defaults.session.effortStale", protect({ effort: resolved.effortStale, model })), [
            (x) => <b>{x}</b>,
            (x) => <code>{x}</code>,
          ])}
        </p>
      )}
      {list && !listOk && (
        <div className={s.error} role="alert" data-testid="session-defaults-unavailable">
          <span>
            {t("agents.defaults.session.listFailed", {
              source,
              reason: list.reason ?? t("agents.defaults.session.noAnswer"),
            })}
          </span>
          <button
            type="button"
            className={button.ghost}
            onClick={() => void structuredModelsStore.revalidate(engine, { force: true })}
          >
            {t("agents.defaults.session.retry")}
          </button>
        </div>
      )}
      <label className={s.field}>
        <span>{t("agents.defaults.session.model")}</span>
        <select
          aria-label={t("agents.defaults.session.model")}
          data-testid="session-defaults-model"
          value={model}
          disabled={busy || list === null}
          onChange={(e) => {
            const next = e.target.value;
            // A level belongs to a model: keep it only if the new model offers it.
            const keep = levelsOf(list, next).includes(effort) ? effort : "default";
            setForm({ engine, model: next, effort: keep });
            setStatus(null);
          }}
        >
          <option value="default">{t("agents.defaults.session.sourceDefault", { source })}</option>
          {(list?.models ?? []).map((m) => (
            <option key={m.id} value={m.id}>
              {m.label && m.label !== m.id ? `${m.label} (${m.id})` : m.id}
            </option>
          ))}
          {/* An unsaved choice the list has since dropped (a background revalidation landed
              under the draft) stays visible, so the select shows what Save would send — and the
              server would refuse — never a different option (#1503 PR review). */}
          {model !== "default" && !(list?.models ?? []).some((m) => m.id === model) && (
            <option value={model}>
              {model} {list === null ? t("agents.defaults.session.checking") : t("agents.defaults.session.notOffered")}
            </option>
          )}
        </select>
        <span className={s.hint}>
          {list === null
            ? t("agents.defaults.session.asking", { source })
            : listOk
              ? t("agents.defaults.session.fromList", { source, n: String(list.models.length) })
              : ""}
        </span>
      </label>
      {listOk && (
        <label className={s.field}>
          <span>{t("agents.defaults.session.effort")}</span>
          <select
            aria-label={t("agents.defaults.session.effortLabel")}
            data-testid="session-defaults-effort"
            value={effort}
            disabled={busy || model === "default" || (levels.length === 0 && effort === "default")}
            onChange={(e) => {
              setForm({ engine, model, effort: e.target.value });
              setStatus(null);
            }}
          >
            <option value="default">{t("agents.defaults.session.modelDefault")}</option>
            {levels.map((l) => (
              <option key={l} value={l}>
                {l}
              </option>
            ))}
            {effort !== "default" && !levels.includes(effort) && (
              <option value={effort}>{t("agents.defaults.session.effortNotOffered", { effort })}</option>
            )}
          </select>
          <span className={s.hint}>
            {model === "default"
              ? t("agents.defaults.session.pickModel")
              : levels.length
                ? t("agents.defaults.session.offered", { levels: levels.join(" · ") })
                : t("agents.defaults.session.noLevels")}
          </span>
        </label>
      )}
      <div className={s.actions}>
        <button
          type="button"
          className={button.primary}
          disabled={busy || !dirty}
          onClick={() => void save()}
        >
          {busy ? t("agents.defaults.session.saving") : t("agents.defaults.session.save")}
        </button>
        {/* Clearing needs no model list (the server admits it without one), so it stays available
            while the list is loading or unavailable — the select alone could not express it then. */}
        {saved && (
          <button
            type="button"
            className={button.ghost}
            disabled={busy}
            onClick={() => void save(true)}
            data-testid="session-defaults-clear"
          >
            {t("agents.defaults.session.clear")}
          </button>
        )}
        {status && (
          <span
            className={status.ok ? s.ok : s.bad}
            role={status.ok ? "status" : "alert"}
            data-testid="session-defaults-status"
          >
            {said(t, status.text)}
          </span>
        )}
      </div>
    </div>
  );
}
