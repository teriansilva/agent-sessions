import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, type EditableCustomProvider, type ProvidersOverview } from "../../lib/api";
import { useBrand } from "../../app/brand";
import { useT } from "../../lib/i18n/useT";
import button from "../ui/actionButton.module.css";
import p from "../plugins/PluginSetup.module.css";
import acc from "./AgentAccounts.module.css";
import s from "./AgentProviders.module.css";
import { type DraftModel, limitProblem, originOf, providerId } from "./customProvider";

/** Settings → Agents → agent → Providers → Custom provider (#2865): an OpenAI-compatible server the
 *  agent's own list doesn't know. The key goes to a private file on the host and is never read
 *  back; a saved one is only ever used at the server it was saved for. */

const SHOWN = 40;
type KeyAction = "keep" | "replace" | "remove";

function message(e: unknown): string {
  return e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e);
}

export function CustomProviderForm({
  engine,
  label,
  provider,
  editable,
  onSaved,
  onBack,
}: {
  engine: string;
  label: string;
  provider?: EditableCustomProvider;
  editable: boolean;
  onSaved: (r: ProvidersOverview) => void;
  onBack: () => void;
}) {
  const t = useT();
  const product = useBrand().name;
  const [name, setName] = useState(provider?.name ?? "");
  const [url, setUrl] = useState(provider?.base_url ?? "");
  const [key, setKey] = useState("");
  const [picked, setPicked] = useState<KeyAction>("keep");
  const [models, setModels] = useState<DraftModel[]>(
    () =>
      provider?.models.map((m) => ({
        id: m.id,
        context: m.context === null ? "" : String(m.context),
        output: m.output === null ? "" : String(m.output),
      })) ?? [],
  );
  const [offered, setOffered] = useState<{ models: string[]; truncated: boolean } | null>(null);
  const [filter, setFilter] = useState("");
  const [manual, setManual] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const load = useRef<AbortController | null>(null);
  useEffect(() => () => load.current?.abort(), []);

  const hadKey = !!provider && provider.key !== "none";
  const moved = !!provider && originOf(url) !== originOf(provider.base_url);
  const canKeep = provider?.key === "saved" && !moved;
  // A key that can't be kept must be entered again or given up, never dropped silently.
  const action: KeyAction = !hadKey ? "replace" : picked === "keep" && !canKeep ? "replace" : picked;
  const typed = action === "replace" ? key.trim() : "";
  const id = provider?.id ?? providerId(name);

  // Another address or key makes a list on its way, or already here, someone else's.
  const forget = () => {
    load.current?.abort();
    load.current = null;
    setLoading(false);
    setOffered(null);
    setError("");
  };

  const loadModels = async () => {
    forget();
    const ctl = new AbortController();
    load.current = ctl;
    setLoading(true);
    try {
      const r = await api.agentCustomProviderModels(
        engine,
        {
          base_url: url.trim(),
          ...(typed ? { key: typed } : action === "keep" && provider ? { provider: provider.id } : {}),
        },
        ctl.signal,
      );
      if (load.current === ctl) setOffered(r);
    } catch (e) {
      if (load.current === ctl) setError(message(e));
    } finally {
      if (load.current === ctl) setLoading(false);
    }
  };

  const add = (mid: string) => {
    if (mid && !models.some((m) => m.id === mid)) setModels([...models, { id: mid, context: "", output: "" }]);
  };
  const addManual = () => {
    add(manual.trim());
    setManual("");
  };
  const drop = (mid: string) => setModels(models.filter((m) => m.id !== mid));
  const change = (mid: string, part: Partial<DraftModel>) =>
    setModels(models.map((m) => (m.id === mid ? { ...m, ...part } : m)));

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const all = (offered?.models ?? []).filter((m) => m.toLowerCase().includes(f));
    return { list: all.slice(0, SHOWN), more: Math.max(0, all.length - SHOWN) };
  }, [offered, filter]);

  const needsKey = hadKey && action === "replace" && !typed;
  const ready =
    !!id && !!originOf(url) && models.length > 0 && !needsKey && models.every((m) => !limitProblem(m));

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || saving) return;
    setSaving(true);
    setError("");
    const draft = {
      name: name.trim(),
      base_url: url.trim(),
      models: models.map((m) => ({
        id: m.id,
        ...(m.context ? { context: Number(m.context), output: Number(m.output) } : {}),
      })),
    };
    try {
      const r = provider
        ? await api.agentCustomProviderUpdate(engine, provider.id, {
            ...draft,
            key_action: typed ? "replace" : hadKey ? action : "remove",
            ...(typed ? { key: typed } : {}),
          })
        : await api.agentCustomProviderCreate(engine, { ...draft, ...(typed ? { key: typed } : {}) });
      setKey("");
      onSaved(r);
    } catch (err) {
      setError(message(err));
      setSaving(false);
    }
  };

  const title = provider
    ? t("agents.providers.custom.editTitle", { provider: provider.name })
    : t("agents.providers.custom.title");

  if (!editable) {
    return (
      <div className={acc.card} data-testid="custom-provider-form">
        <span className={acc.name}>{title}</span>
        <p className={`${p.note} ${p.error}`} role="alert">
          {t("agents.providers.custom.blocked", { label, product })}
        </p>
        <div className={acc.actions}>
          <button type="button" className={button.ghost} onClick={onBack}>
            {t("agents.providers.back")}
          </button>
        </div>
      </div>
    );
  }

  return (
    <form className={acc.card} onSubmit={save} data-testid="custom-provider-form">
      <span className={acc.name}>{title}</span>
      <label className={p.field}>
        <span>{t("agents.providers.custom.name")}</span>
        <input
          className={p.input}
          value={name}
          maxLength={80}
          autoFocus
          onChange={(e) => setName(e.target.value)}
          placeholder={t("agents.providers.custom.namePlaceholder")}
        />
      </label>
      {id && (
        <p className={acc.meta}>
          {provider
            ? t("agents.providers.custom.idFixed", { id })
            : t("agents.providers.custom.idNew", { id })}
        </p>
      )}
      <label className={p.field}>
        <span>{t("agents.providers.custom.url")}</span>
        <input
          className={p.input}
          value={url}
          maxLength={500}
          inputMode="url"
          autoCapitalize="none"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setUrl(e.target.value);
            forget();
          }}
          placeholder={t("agents.providers.custom.urlPlaceholder")}
        />
      </label>
      <p className={acc.meta}>{t("agents.providers.custom.urlHint")}</p>
      {hadKey && (
        <fieldset className={acc.pick}>
          <legend>{t("agents.providers.apiKeyLabel")}</legend>
          {(["keep", "replace", "remove"] as const)
            .filter((a) => a !== "keep" || canKeep)
            .map((a) => (
              <label key={a} className={p.check}>
                <input
                  type="radio"
                  name="custom-key-action"
                  checked={action === a}
                  onChange={() => {
                    setPicked(a);
                    forget();
                  }}
                />
                <span>
                  {a === "keep"
                    ? t("agents.providers.custom.keepKey")
                    : a === "replace"
                      ? t("agents.providers.custom.replaceKey")
                      : t("agents.providers.custom.removeKey")}
                </span>
              </label>
            ))}
        </fieldset>
      )}
      {hadKey && !canKeep && action === "replace" && (
        <p className={p.note} data-testid="custom-provider-key-needed">
          {moved ? t("agents.providers.custom.moved") : t("agents.providers.custom.keyMissing")}
        </p>
      )}
      {action === "replace" && (
        <>
          <label className={p.field}>
            <span>
              {hadKey ? t("agents.providers.custom.newKey") : t("agents.providers.custom.keyOptional")}
            </span>
            <input
              className={p.input}
              type="password"
              autoComplete="off"
              spellCheck={false}
              value={key}
              onChange={(e) => {
                setKey(e.target.value);
                forget();
              }}
            />
          </label>
          <p className={acc.meta}>{t("agents.providers.custom.keyNote", { label })}</p>
        </>
      )}

      <div className={p.row}>
        <button
          type="button"
          className={button.ghost}
          disabled={loading || saving || !originOf(url) || needsKey}
          onClick={() => void loadModels()}
        >
          {loading ? t("agents.providers.custom.loading") : t("agents.providers.custom.load")}
        </button>
      </div>
      {offered && (
        <>
          <p className={acc.meta} role="status">
            {offered.truncated
              ? t("agents.providers.custom.truncated")
              : t("agents.providers.custom.answered", {
                  count: offered.models.length,
                  n: String(offered.models.length),
                })}
          </p>
          {offered.models.length > 0 && (
            <>
              <label className={p.field}>
                <span>{t("agents.providers.custom.search")}</span>
                <input className={p.input} value={filter} onChange={(e) => setFilter(e.target.value)} />
              </label>
              <ul className={s.picker} aria-label={t("agents.providers.custom.offered")}>
                {shown.list.map((m) => {
                  const on = models.some((x) => x.id === m);
                  return (
                    <li key={m}>
                      <button
                        type="button"
                        className={s.pick}
                        aria-pressed={on}
                        onClick={() => (on ? drop(m) : add(m))}
                      >
                        <span>{m}</span>
                        <small>{on ? t("agents.providers.custom.picked") : t("agents.providers.custom.notPicked")}</small>
                      </button>
                    </li>
                  );
                })}
              </ul>
              {shown.more > 0 && (
                <p className={acc.meta}>{t("agents.providers.connect.more", { n: String(shown.more) })}</p>
              )}
            </>
          )}
        </>
      )}
      <div className={p.row}>
        <label className={p.field}>
          <span>{t("agents.providers.custom.manual")}</span>
          <input
            className={p.input}
            value={manual}
            maxLength={192}
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setManual(e.target.value)}
            onKeyDown={(e) => {
              if (e.key !== "Enter") return;
              e.preventDefault(); // adds the model; the form saves with its own button
              addManual();
            }}
          />
        </label>
        <button type="button" className={button.ghost} disabled={!manual.trim()} onClick={addManual}>
          {t("agents.providers.custom.addModel")}
        </button>
      </div>

      {models.length > 0 && (
        <>
          <ul className={s.models} aria-label={t("agents.providers.custom.models")}>
            {models.map((m) => {
              const problem = limitProblem(m);
              return (
                <li key={m.id} className={s.model}>
                  <div className={s.modelHead}>
                    <span className={s.mono}>{m.id}</span>
                    <button
                      type="button"
                      className={button.ghost}
                      aria-label={t("agents.providers.custom.dropModel", { model: m.id })}
                      onClick={() => drop(m.id)}
                    >
                      {t("agents.common.remove")}
                    </button>
                  </div>
                  <div className={p.row}>
                    <label className={p.field}>
                      <span>{t("agents.providers.custom.context")}</span>
                      <input
                        className={p.input}
                        inputMode="numeric"
                        value={m.context}
                        aria-invalid={!!problem}
                        onChange={(e) => change(m.id, { context: e.target.value.trim() })}
                      />
                    </label>
                    <label className={p.field}>
                      <span>{t("agents.providers.custom.output")}</span>
                      <input
                        className={p.input}
                        inputMode="numeric"
                        value={m.output}
                        aria-invalid={!!problem}
                        onChange={(e) => change(m.id, { output: e.target.value.trim() })}
                      />
                    </label>
                  </div>
                  {problem && (
                    <p className={`${p.note} ${p.error}`} role="alert">
                      {problem === "both"
                        ? t("agents.providers.custom.limitBoth")
                        : problem === "number"
                          ? t("agents.providers.custom.limitNumber")
                          : t("agents.providers.custom.limitOrder")}
                    </p>
                  )}
                </li>
              );
            })}
          </ul>
          <p className={acc.meta}>{t("agents.providers.custom.limitHint", { label })}</p>
        </>
      )}
      {error && (
        <p className={`${p.note} ${p.error}`} role="alert">
          {error}
        </p>
      )}
      {models.length === 0 && <p className={acc.meta}>{t("agents.providers.custom.needModel")}</p>}
      <div className={acc.actions}>
        <button type="button" className={button.ghost} disabled={saving} onClick={onBack}>
          {provider ? t("agents.providers.cancel") : t("agents.providers.back")}
        </button>
        <button type="submit" className={button.primary} disabled={!ready || saving}>
          {provider ? t("agents.providers.custom.saveChanges") : t("agents.providers.custom.save")}
        </button>
      </div>
    </form>
  );
}
