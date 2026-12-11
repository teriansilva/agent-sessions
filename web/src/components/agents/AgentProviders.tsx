import { type FormEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  ApiError,
  type ConnectedProvider,
  type ProviderCredential,
  type ProviderField,
  type ProviderIntegration,
  type ProviderMethod,
  type ProviderSignin,
  type ProvidersOverview,
} from "../../lib/api";
import button from "../ui/actionButton.module.css";
import p from "../plugins/PluginSetup.module.css";
import acc from "./AgentAccounts.module.css";
import s from "./AgentProviders.module.css";

/** Settings → Agents → agent → Providers (#2591): the agent's OWN provider configuration, read and
 *  written through its local server. Keys go to the agent's store and are never shown again; every
 *  read starts that server on the host, so the section loads once per visit, one load in flight. */

const PICK_LIMIT = 40;
const POLL_FIRST_MS = 2000;
const POLL_MAX_MS = 10000;

function message(e: unknown): string {
  return e instanceof ApiError ? e.message : e instanceof Error ? e.message : String(e);
}

type Panel =
  | { kind: "connect"; integration?: string }
  | { kind: "remove"; provider: ConnectedProvider; credential: ProviderCredential };

export function AgentProviders({ engine, label }: { engine: string; label: string }) {
  const [data, setData] = useState<ProvidersOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(null);
  const [nonce, setNonce] = useState(0);

  // A link to `#providers` (a failed turn's sign-in, #2591) lands on this section, once its first
  // read is in: the sections above have laid out by then, so the landing does not drift.
  const landed = useRef(false);
  const ready = data !== null || (!loading && !!error);
  useEffect(() => {
    if (!ready || landed.current) return;
    landed.current = true;
    if (window.location.hash === "#providers") document.getElementById("providers")?.scrollIntoView({ block: "start" });
  }, [ready]);

  // One load in flight per view: a reload aborts the previous one (each starts a host process).
  useEffect(() => {
    const ctl = new AbortController();
    api
      .agentProviders(engine, ctl.signal)
      .then((r) => {
        setData(r);
        setError("");
      })
      .catch((e) => {
        if (!ctl.signal.aborted) setError(message(e));
      })
      .finally(() => {
        if (!ctl.signal.aborted) setLoading(false);
      });
    return () => ctl.abort();
  }, [engine, nonce]);

  const load = () => {
    setLoading(true);
    setError("");
    setNonce((n) => n + 1);
  };

  const write = async (fn: () => Promise<ProvidersOverview>) => {
    setBusy(true);
    setError("");
    try {
      setData(await fn());
      setPanel(null);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={p.stack} data-testid="agent-providers">
      <div className={s.head}>
        <h2 id="agent-providers-h">Providers</h2>
        {data && panel?.kind !== "connect" && (
          <button
            type="button"
            className={button.primary}
            disabled={busy}
            onClick={() => setPanel({ kind: "connect" })}
          >
            Connect a provider
          </button>
        )}
      </div>
      <p className={acc.lede}>
        {label}&apos;s free models work without a provider. Connect one to use your own models and
        plans. Terminal and API sessions of {label} both use these. Keys go to {label}&apos;s own
        store; BattleLab does not keep, log or show them.
      </p>
      {error && (
        <p className={`${p.note} ${p.error}`} role="alert">
          {error}
        </p>
      )}
      {loading && !data && (
        <p className={acc.meta} role="status">
          Reading {label}&apos;s providers — this starts its local service and takes a few seconds…
        </p>
      )}
      {!loading && !data && error && (
        <div className={p.row}>
          <button type="button" className={button.ghost} onClick={load}>
            Try again
          </button>
        </div>
      )}
      {data && panel?.kind === "connect" && (
        <ConnectPanel
          engine={engine}
          label={label}
          integrations={data.integrations}
          initial={panel.integration}
          onKeyConnected={(r) => {
            setData(r);
            setPanel(null);
          }}
          onSignedIn={() => {
            setPanel(null);
            load();
          }}
          onCancel={() => setPanel(null)}
        />
      )}
      {data && panel?.kind === "remove" && (
        <div className={acc.card} data-testid="provider-remove">
          <span className={acc.name}>
            Remove the {panel.provider.name} key “{panel.credential.label ?? "unnamed"}”?
          </span>
          <p className={acc.meta}>
            {label} deletes it from its store.
            {panel.credential.active && panel.provider.credentials.length > 1
              ? " Another of its keys becomes the active one."
              : ""}
          </p>
          <div className={acc.actions}>
            <button type="button" className={button.ghost} disabled={busy} onClick={() => setPanel(null)}>
              Keep it
            </button>
            <button
              type="button"
              className={button.primary}
              disabled={busy}
              onClick={() => void write(() => api.agentProviderRemove(engine, panel.credential.id))}
            >
              Remove key
            </button>
          </div>
        </div>
      )}
      {data && data.providers.length === 0 && panel?.kind !== "connect" && (
        <p className={p.note} data-testid="providers-empty">
          No provider connected. New sessions use {label}&apos;s free models. Connect Anthropic,
          OpenRouter, GitHub Copilot or another provider to use your own.
        </p>
      )}
      {data && data.providers.length > 0 && (
        <ul className={acc.list} aria-label={`${label} providers`}>
          {data.providers.map((prov) => (
            <li key={prov.id} className={acc.row} data-testid={`provider-${prov.id}`}>
              <div className={acc.who}>
                <span className={acc.name}>
                  {prov.name}{" "}
                  <span className={s.chip}>
                    {prov.credentials.length} {prov.credentials.length === 1 ? "key" : "keys"}
                  </span>
                </span>
              </div>
              <div className={acc.actions}>
                <button
                  type="button"
                  className={button.ghost}
                  disabled={busy}
                  onClick={() => setPanel({ kind: "connect", integration: prov.id })}
                >
                  Add another
                </button>
              </div>
              <ul className={s.creds} aria-label={`${prov.name} keys`}>
                {prov.credentials.map((c) => (
                  <li key={c.id} className={s.cred}>
                    <span className={c.active ? s.bullet : s.bulletOff} aria-hidden="true" />
                    <span className={s.credName}>
                      <span>{c.label ?? "unnamed"}</span>
                      <span className={acc.meta}>
                        {c.active ? "Active" : "Not active"}
                        {c.method === "oauth" ? " · signed in" : c.method === "key" ? " · API key" : ""}
                      </span>
                    </span>
                    <span className={acc.actions}>
                      {!c.active && (
                        <button
                          type="button"
                          className={button.ghost}
                          disabled={busy}
                          onClick={() => void write(() => api.agentProviderActivate(engine, c.id))}
                        >
                          Make active
                        </button>
                      )}
                      <button
                        type="button"
                        className={button.ghost}
                        disabled={busy}
                        aria-label={`Remove ${prov.name} key ${c.label ?? "unnamed"}`}
                        onClick={() => setPanel({ kind: "remove", provider: prov, credential: c })}
                      >
                        Remove
                      </button>
                    </span>
                  </li>
                ))}
              </ul>
            </li>
          ))}
        </ul>
      )}
      {data && (
        <DefaultModel
          key={data.default_model ?? ""}
          data={data}
          label={label}
          busy={busy}
          onSave={(model) => void write(() => api.agentProviderDefaultModel(engine, model))}
        />
      )}
    </div>
  );
}

function DefaultModel({
  data,
  label,
  busy,
  onSave,
}: {
  data: ProvidersOverview;
  label: string;
  busy: boolean;
  onSave: (model: string) => void;
}) {
  const [filter, setFilter] = useState("");
  const [draft, setDraft] = useState(data.default_model ?? "");
  const models = data.models;
  const groups = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const byProvider = new Map<string, typeof models>();
    for (const m of models) {
      if (f && !m.id.toLowerCase().includes(f) && !m.name.toLowerCase().includes(f) && m.id !== draft)
        continue;
      byProvider.set(m.provider, [...(byProvider.get(m.provider) ?? []), m]);
    }
    return [...byProvider.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [models, filter, draft]);
  const known = data.models.some((m) => m.id === draft);
  return (
    <section className={p.stack} aria-labelledby="agent-providers-model-h" data-testid="provider-default-model">
      <h3 id="agent-providers-model-h" className={acc.name}>
        Default model
      </h3>
      {!data.default_model_editable ? (
        <p className={p.note}>
          {label}&apos;s configuration file has comments or there are two of them, so BattleLab
          leaves it alone. Set <code>model</code> there yourself.
          {data.default_model ? ` It is set to ${data.default_model}.` : ""}
        </p>
      ) : (
        <form
          className={p.stack}
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            if (known) onSave(draft);
          }}
        >
          <div className={p.row}>
            <label className={p.field}>
              <span>Search models</span>
              <input
                className={p.input}
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="claude, gpt, free…"
              />
            </label>
            <label className={p.field}>
              <span>New sessions use</span>
              <select
                className={p.input}
                value={known ? draft : ""}
                onChange={(e) => setDraft(e.target.value)}
                data-testid="provider-model-select"
              >
                <option value="" disabled>
                  {data.default_model ? data.default_model : `Not set — ${label} picks a free model`}
                </option>
                {groups.map(([provider, models]) => (
                  <optgroup key={provider} label={provider}>
                    {models.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name}
                        {m.free ? " (free)" : ""} — {m.id}
                      </option>
                    ))}
                  </optgroup>
                ))}
              </select>
            </label>
          </div>
          <div className={p.row}>
            <button
              type="submit"
              className={button.primary}
              disabled={busy || !known || draft === data.default_model}
            >
              Save default model
            </button>
            <span className={acc.meta}>
              From the connected providers, plus {label}&apos;s free models. A session started with
              a model picked keeps its own.
            </span>
          </div>
        </form>
      )}
    </section>
  );
}

function visible(field: ProviderField, answers: Record<string, string>): boolean {
  return field.when.every((w) => answers[w.key] === w.value);
}

function Fields({
  fields,
  answers,
  onChange,
}: {
  fields: ProviderField[];
  answers: Record<string, string>;
  onChange: (next: Record<string, string>) => void;
}) {
  return (
    <>
      {fields.filter((f) => visible(f, answers)).map((f) =>
        f.options.length > 0 ? (
          <fieldset key={f.key} className={acc.pick}>
            <legend>{f.title}</legend>
            {f.options.map((o) => (
              <label key={o.value} className={p.check}>
                <input
                  type="radio"
                  name={`field-${f.key}`}
                  value={o.value}
                  checked={answers[f.key] === o.value}
                  onChange={() => onChange({ ...answers, [f.key]: o.value })}
                />
                <span>
                  {o.label}
                  {o.description ? <span className={acc.meta}> · {o.description}</span> : null}
                </span>
              </label>
            ))}
          </fieldset>
        ) : (
          <label key={f.key} className={p.field}>
            <span>{f.title}</span>
            <input
              className={p.input}
              value={answers[f.key] ?? ""}
              placeholder={f.placeholder ?? undefined}
              required={f.required}
              onChange={(e) => onChange({ ...answers, [f.key]: e.target.value })}
            />
          </label>
        ),
      )}
    </>
  );
}

function shownAnswers(fields: ProviderField[], answers: Record<string, string>) {
  const out: Record<string, string> = {};
  for (const f of fields) if (visible(f, answers) && answers[f.key]) out[f.key] = answers[f.key];
  return Object.keys(out).length ? out : undefined;
}

function missing(fields: ProviderField[], answers: Record<string, string>) {
  return fields.some((f) => f.required && visible(f, answers) && !answers[f.key]?.trim());
}

function ConnectPanel({
  engine,
  label,
  integrations,
  initial,
  onKeyConnected,
  onSignedIn,
  onCancel,
}: {
  engine: string;
  label: string;
  integrations: { id: string; name: string }[];
  initial?: string;
  onKeyConnected: (r: ProvidersOverview) => void;
  onSignedIn: () => void;
  onCancel: () => void;
}) {
  const [filter, setFilter] = useState("");
  const [chosen, setChosen] = useState<string | null>(initial ?? null);
  const [loaded, setLoaded] = useState<{ id: string; value: ProviderIntegration } | null>(null);
  const [failed, setFailed] = useState<{ id: string; message: string } | null>(null);
  const [methodIx, setMethodIx] = useState(0);
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [keyLabel, setKeyLabel] = useState("");
  const [key, setKey] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setError] = useState("");
  const [signin, setSignin] = useState<ProviderSignin | null>(null);
  const detail = chosen && loaded?.id === chosen ? loaded.value : null;
  const error = actionError || (chosen && failed?.id === chosen ? failed.message : "");

  useEffect(() => {
    if (!chosen) return;
    let alive = true;
    api
      .agentProviderIntegration(engine, chosen)
      .then((d) => {
        if (!alive) return;
        setLoaded({ id: chosen, value: d });
        setMethodIx(0);
        setAnswers({});
      })
      .catch((e) => alive && setFailed({ id: chosen, message: message(e) }));
    return () => {
      alive = false;
    };
  }, [engine, chosen]);

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    const all = f
      ? integrations.filter((i) => i.name.toLowerCase().includes(f) || i.id.includes(f))
      : integrations;
    return { list: all.slice(0, PICK_LIMIT), more: Math.max(0, all.length - PICK_LIMIT) };
  }, [filter, integrations]);

  const method: ProviderMethod | undefined = detail?.methods[methodIx];

  const connectKey = async (e: FormEvent) => {
    e.preventDefault();
    if (!chosen || !method || method.type !== "key") return;
    setBusy(true);
    setError("");
    try {
      const r = await api.agentProviderConnectKey(engine, chosen, {
        key,
        ...(keyLabel.trim() ? { label: keyLabel.trim() } : {}),
        ...(shownAnswers(method.fields, answers) ? { answers: shownAnswers(method.fields, answers) } : {}),
      });
      setKey("");
      onKeyConnected(r);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  const startSignin = async (e: FormEvent) => {
    e.preventDefault();
    if (!chosen || !method || method.type !== "oauth") return;
    setBusy(true);
    setError("");
    try {
      setSignin(
        await api.agentProviderSignin(engine, chosen, {
          method: method.id,
          ...(keyLabel.trim() ? { label: keyLabel.trim() } : {}),
          ...(shownAnswers(method.fields, answers) ? { answers: shownAnswers(method.fields, answers) } : {}),
        }),
      );
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  if (signin && detail) {
    return (
      <SigninAttempt
        engine={engine}
        provider={detail.name}
        signin={signin}
        onComplete={onSignedIn}
        onRestart={() => setSignin(null)}
        onCancel={onCancel}
      />
    );
  }

  return (
    <div className={acc.card} data-testid="provider-connect">
      <span className={acc.name}>{detail ? `Connect ${detail.name}` : "Connect a provider"}</span>
      {error && (
        <p className={`${p.note} ${p.error}`} role="alert">
          {error}
        </p>
      )}
      {!chosen && (
        <>
          <label className={p.field}>
            <span>Search providers</span>
            <input
              className={p.input}
              value={filter}
              autoFocus
              onChange={(e) => setFilter(e.target.value)}
              placeholder="anthropic, openrouter, copilot…"
            />
          </label>
          <ul className={s.picker} aria-label="Providers">
            {shown.list.map((i) => (
              <li key={i.id}>
                <button type="button" className={s.pick} onClick={() => setChosen(i.id)}>
                  <span>{i.name}</span>
                  <small>{i.id}</small>
                </button>
              </li>
            ))}
          </ul>
          {shown.more > 0 && (
            <p className={acc.meta}>{shown.more} more — type to narrow the list.</p>
          )}
          <p className={acc.meta}>
            The list and each provider&apos;s form come from the installed {label}.
          </p>
        </>
      )}
      {chosen && !detail && !error && (
        <p className={acc.meta} role="status">
          Reading how {label} connects to it…
        </p>
      )}
      {detail && detail.methods.length === 0 && (
        <p className={p.note}>BattleLab can&apos;t connect {detail.name} for you.</p>
      )}
      {detail && detail.methods.length > 1 && (
        <fieldset className={acc.pick}>
          <legend>How to connect</legend>
          {detail.methods.map((m, i) => (
            <label key={m.type === "oauth" ? m.id : "key"} className={p.check}>
              <input
                type="radio"
                name="provider-method"
                checked={methodIx === i}
                onChange={() => {
                  setMethodIx(i);
                  setAnswers({});
                }}
              />
              <span>{m.type === "oauth" ? m.label : (m.label ?? "API key")}</span>
            </label>
          ))}
        </fieldset>
      )}
      {method && (
        <form className={p.stack} onSubmit={method.type === "key" ? connectKey : startSignin}>
          <Fields fields={method.fields} answers={answers} onChange={setAnswers} />
          <label className={p.field}>
            <span>Label (optional)</span>
            <input
              className={p.input}
              value={keyLabel}
              maxLength={80}
              onChange={(e) => setKeyLabel(e.target.value)}
              placeholder="work, personal…"
            />
          </label>
          {method.type === "key" && (
            <>
              <div className={p.row}>
                <label className={p.field}>
                  <span>API key</span>
                  <input
                    className={p.input}
                    type={showKey ? "text" : "password"}
                    autoComplete="off"
                    spellCheck={false}
                    value={key}
                    onChange={(e) => setKey(e.target.value)}
                  />
                </label>
                <button type="button" className={button.ghost} onClick={() => setShowKey((v) => !v)}>
                  {showKey ? "Hide" : "Show"}
                </button>
              </div>
              <p className={acc.meta}>
                Handed to {label} only. {label} saves a key without checking it with the provider; a
                wrong key shows up as an error in the first session that uses it.
              </p>
            </>
          )}
          <div className={acc.actions}>
            <button
              type="button"
              className={button.ghost}
              disabled={busy}
              onClick={initial || !chosen ? onCancel : () => {
                setChosen(null);
                setError("");
              }}
            >
              {initial || !chosen ? "Cancel" : "Back"}
            </button>
            <button
              type="submit"
              className={button.primary}
              disabled={busy || missing(method.fields, answers) || (method.type === "key" && !key.trim())}
            >
              {method.type === "key" ? "Connect" : "Start sign-in"}
            </button>
          </div>
        </form>
      )}
      {(!chosen || (detail && detail.methods.length === 0) || (error && !detail)) && (
        <div className={acc.actions}>
          {chosen && !initial && (
            <button
              type="button"
              className={button.ghost}
              onClick={() => {
                setChosen(null);
                setError("");
              }}
            >
              Back
            </button>
          )}
          <button type="button" className={button.ghost} onClick={onCancel}>
            Cancel
          </button>
        </div>
      )}
    </div>
  );
}

function SigninAttempt({
  engine,
  provider,
  signin,
  onComplete,
  onRestart,
  onCancel,
}: {
  engine: string;
  provider: string;
  signin: ProviderSignin;
  onComplete: () => void;
  onRestart: () => void;
  onCancel: () => void;
}) {
  const [state, setState] = useState<"pending" | "failed" | "expired">("pending");
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  const live = useRef(true);
  const finished = useRef(false);
  // The parent's callback changes identity on every render; the poller must not restart (and
  // cancel the attempt in its cleanup) because of it.
  const completed = useRef(onComplete);
  useEffect(() => {
    completed.current = onComplete;
  });

  useEffect(() => {
    live.current = true;
    finished.current = false;
    let delay = POLL_FIRST_MS;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (!live.current || finished.current) return;
      if (Date.now() / 1000 >= signin.expires_at) {
        setState("expired");
        return;
      }
      try {
        const r = await api.agentProviderSigninStatus(engine, signin.attempt);
        if (!live.current) return;
        if (r.status === "complete") {
          finished.current = true;
          completed.current();
          return;
        }
        if (r.status === "failed") {
          finished.current = true;
          setState("failed");
          return;
        }
      } catch (e) {
        if (!live.current) return;
        if (e instanceof ApiError && e.status === 410) {
          finished.current = true;
          setState("expired");
          return;
        }
      }
      delay = Math.min(POLL_MAX_MS, Math.round(delay * 1.5));
      timer = setTimeout(() => void tick(), delay);
    };
    timer = setTimeout(() => void tick(), delay);
    const clock = setInterval(() => setNow(Date.now()), 1000);
    return () => {
      live.current = false;
      clearTimeout(timer);
      clearInterval(clock);
      // Leaving the page ends the attempt: its server is the host's, and nothing could resume it.
      if (!finished.current) void api.agentProviderSigninCancel(engine, signin.attempt).catch(() => {});
    };
  }, [engine, signin]);

  const left = Math.max(0, Math.round(signin.expires_at - now / 1000));
  const clock = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;

  if (state !== "pending") {
    return (
      <div className={acc.card} data-testid="provider-signin-ended">
        <span className={acc.name}>Sign in to {provider}</span>
        <p className={`${p.note} ${p.error}`} role="alert">
          {state === "expired"
            ? "The sign-in expired before it finished. Nothing was saved. Start again to get a new link."
            : "The sign-in did not finish. Nothing was saved. Start again to get a new link."}
        </p>
        <div className={acc.actions}>
          <button type="button" className={button.ghost} onClick={onCancel}>
            Close
          </button>
          <button type="button" className={button.primary} onClick={onRestart}>
            Start again
          </button>
        </div>
      </div>
    );
  }

  const send = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const r = await api.agentProviderSigninComplete(engine, signin.attempt, code);
      if (r.status === "complete") {
        finished.current = true;
        onComplete();
      } else if (r.status === "failed") {
        finished.current = true;
        setState("failed");
      }
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={acc.card} data-testid="provider-signin">
      <span className={acc.name}>Sign in to {provider}</span>
      <p className={acc.meta}>
        Open the sign-in page and approve.
        {signin.mode === "auto"
          ? " This finishes on its own once you approve — from any device."
          : " Then paste the code it shows you."}
      </p>
      {signin.instructions && (
        <p className={s.code} data-testid="provider-signin-instructions">
          {signin.instructions}
        </p>
      )}
      <div className={acc.actions} style={{ justifyContent: "flex-start" }}>
        <a className={button.primary} href={signin.url} target="_blank" rel="noopener noreferrer">
          Open sign-in page
        </a>
        <button
          type="button"
          className={button.ghost}
          onClick={() =>
            void navigator.clipboard?.writeText(signin.url).then(
              () => setCopied(true),
              () => setCopied(false),
            )
          }
        >
          {copied ? "Link copied" : "Copy link"}
        </button>
      </div>
      <p className={s.mono}>{signin.url}</p>
      {error && (
        <p className={`${p.note} ${p.error}`} role="alert">
          {error}
        </p>
      )}
      {signin.mode === "code" && (
        <form className={p.row} onSubmit={send}>
          <label className={p.field}>
            <span>Code</span>
            <input
              className={p.input}
              value={code}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setCode(e.target.value)}
            />
          </label>
          <button type="submit" className={button.primary} disabled={busy || !code.trim()}>
            Send code
          </button>
        </form>
      )}
      <p className={acc.meta} role="status">
        Waiting for the sign-in to finish · ends in {clock}
      </p>
      <div className={acc.actions}>
        <button
          type="button"
          className={button.ghost}
          onClick={() => {
            finished.current = true;
            void api.agentProviderSigninCancel(engine, signin.attempt).catch(() => {});
            onCancel();
          }}
        >
          Cancel sign-in
        </button>
      </div>
    </div>
  );
}
