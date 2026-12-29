import { useEffect, useRef, useState } from "react";
import { useConfigRefresh } from "../../app/config";
import { reloadRoster } from "../../app/reloadRoster";
import { ApiError, api } from "../../lib/api";
import { rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { AgentEndpoint, AgentEndpointPatch, AgentTools } from "../../types/api";
import styles from "./AgentEndpointCard.module.css";

type Status = { kind: "ok" | "err"; text: Said } | null;

/** An API agent's endpoint (#1209): where BattleLab sends its conversations. The key is written,
 *  never read back — the server only says whether one is stored. TEST checks the draft and saves
 *  nothing; SAVE stores it. A staged generation still needs verification and explicit enable. */
type Props = { engine: string; generation?: string; readOnly?: boolean; onSaved?: () => Promise<void> };
export function AgentEndpointCard(props: Props) {
  return <EndpointForm key={`${props.engine}:${props.generation ?? "live"}`} {...props} />;
}
function EndpointForm({ engine, generation, readOnly = false, onSaved }: Props) {
  const t = useT();
  const refreshConfig = useConfigRefresh();
  const [stored, setStored] = useState<AgentEndpoint | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [url, setUrl] = useState("");
  const [key, setKey] = useState("");
  const [model, setModel] = useState("");
  const [context, setContext] = useState("");
  const [output, setOutput] = useState("");
  const [tools, setTools] = useState<AgentTools>("none");
  const [models, setModels] = useState<string[]>([]);
  const [status, setStatus] = useState<Status>(null);
  const [busy, setBusy] = useState<"test" | "save" | null>(null);

  const draftEpoch = useRef(0);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; draftEpoch.current += 1; };
  }, []);
  const invalidateTest = () => {
    draftEpoch.current += 1;
    setModels([]); setStatus(null);
  };

  const adopt = (ep: AgentEndpoint) => {
    setStored(ep);
    setUrl(ep.base_url);
    setModel(ep.model);
    setContext(String(ep.context_window));
    setOutput(String(ep.max_output_tokens));
    setTools(ep.tools);
    setKey("");
  };

  useEffect(() => {
    let alive = true;
    (generation ? api.pluginEndpoint(engine, generation) : api.agentEndpoint(engine))
      .then((ep) => {
        if (!alive) return;
        setStored(ep);
        setUrl(ep.base_url);
        setModel(ep.model);
        setContext(String(ep.context_window));
        setOutput(String(ep.max_output_tokens));
        setTools(ep.tools);
      })
      .catch(() => alive && setLoadFailed(true));
    return () => {
      alive = false;
    };
  }, [engine, generation]);

  const reason = (e: unknown, fallback: Said): Said =>
    e instanceof ApiError && e.message ? e.message : fallback;

  const test = async () => {
    const epoch = draftEpoch.current;
    setBusy("test");
    setStatus(null); setModels([]);
    try {
      const draft = { base_url: url.trim(), ...(key.trim() ? { api_key: key.trim() } : {}) };
      const r = await (generation ? api.pluginEndpointTest(engine, generation, draft) : api.testAgentEndpoint(engine, draft));
      if (!mounted.current || epoch !== draftEpoch.current) return;
      setModels(r.models);
      setStatus({
        kind: "ok",
        text:
          r.listing === "ok"
            ? keep("aiEndpoint.card.testListed", { count: r.models.length, n: String(r.models.length) })
            : keep("aiEndpoint.card.testNoListing"),
      });
    } catch (e) {
      if (mounted.current && epoch === draftEpoch.current) setStatus({ kind: "err", text: reason(e, keep("aiEndpoint.card.testFailed")) });
    } finally {
      setBusy(null);
    }
  };

  // While a save is in flight the fields are read-only: its response is adopted as the stored
  // state, and edits made meanwhile would be silently replaced by it (Hermes on #1219).
  const save = async (patchOverride?: AgentEndpointPatch) => {
    if (!stored) return;
    const patch: AgentEndpointPatch = patchOverride ?? {};
    if (!patchOverride) {
      if (url.trim() !== stored.base_url) patch.base_url = url.trim();
      if (model.trim() !== stored.model) patch.model = model.trim();
      if (key.trim()) patch.api_key = key.trim();
      const cw = Number(context);
      if (Number.isInteger(cw) && cw !== stored.context_window) patch.context_window = cw;
      const mo = Number(output);
      if (Number.isInteger(mo) && mo !== stored.max_output_tokens) patch.max_output_tokens = mo;
      if (tools !== stored.tools) patch.tools = tools;
    }
    setBusy("save");
    invalidateTest();
    try {
      const ep = await (generation ? api.pluginEndpointSet(engine, generation, patch) : api.setAgentEndpoint(engine, patch));
      if (!mounted.current) return;
      adopt(ep);
      await onSaved?.();
      if (!generation) {
        await reloadRoster();
        refreshConfig();
      }
      setStatus({
        kind: "ok",
        text: ep.configured
          ? generation ? keep("aiEndpoint.card.savedStaged") : keep("aiEndpoint.card.savedLive")
          : keep("aiEndpoint.card.savedIncomplete"),
      });
    } catch (e) {
      setStatus({ kind: "err", text: reason(e, keep("aiEndpoint.card.saveFailed")) });
    } finally {
      setBusy(null);
    }
  };

  if (loadFailed) {
    return <p className={styles.note}>{t("aiEndpoint.card.loadFailed")}</p>;
  }

  if (readOnly) return <div className={styles.card} aria-label={t("aiEndpoint.card.savedLabel")}>
    <h3 className={styles.h}>{t("aiEndpoint.card.title")}</h3>
    {stored ? <>
      <p className={styles.note}>{stored.base_url} · {stored.model}</p>
      <p className={styles.note}>
        {stored.api_key_set
          ? t("aiEndpoint.card.fixedToolsKey", {
              tools: stored.tools === "write" ? t("aiEndpoint.card.fixedToolsWrite") : stored.tools,
            })
          : t("aiEndpoint.card.fixedToolsNoKey", {
              tools: stored.tools === "write" ? t("aiEndpoint.card.fixedToolsWrite") : stored.tools,
            })}
      </p>
    </> : <p>{t("aiEndpoint.card.loading")}</p>}
    <p className={styles.note}>{t("aiEndpoint.card.fixedNote")}</p>
  </div>;

  return (
    <form
      className={styles.card}
      aria-labelledby="agent-endpoint-h"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <h3 id="agent-endpoint-h" className={styles.h}>
        {t("aiEndpoint.card.title")}
      </h3>
      <label className={styles.field}>
        <span>{t("aiEndpoint.card.baseUrl")}</span>
        <input
          className={styles.input}
          readOnly={busy === "save"}
          type="url"
          inputMode="url"
          autoComplete="off"
          spellCheck={false}
          placeholder={t("aiEndpoint.card.baseUrlPlaceholder")}
          value={url}
          onChange={(e) => { invalidateTest(); setUrl(e.target.value); }}
        />
      </label>
      <label className={styles.field}>
        <span>{t("aiEndpoint.card.apiKey")}</span>
        <input
          className={styles.input}
          readOnly={busy === "save"}
          type="password"
          autoComplete="new-password"
          placeholder={
            stored?.api_key_set ? t("aiEndpoint.card.keyStored") : t("aiEndpoint.card.keyPlaceholder")
          }
          value={key}
          onChange={(e) => { invalidateTest(); setKey(e.target.value); }}
        />
      </label>
      <label className={styles.field}>
        <span>{t("aiEndpoint.card.model")}</span>
        <input
          className={styles.input}
          readOnly={busy === "save"}
          list={`agent-models-${engine}`}
          autoComplete="off"
          spellCheck={false}
          value={model}
          onChange={(e) => setModel(e.target.value)}
        />
        <datalist id={`agent-models-${engine}`}>
          {models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </label>
      <div className={styles.row}>
        <label className={styles.field}>
          <span>{t("aiEndpoint.card.context")}</span>
          <input
            className={styles.input}
            readOnly={busy === "save"}
            inputMode="numeric"
            value={context}
            onChange={(e) => setContext(e.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span>{t("aiEndpoint.card.maxReply")}</span>
          <input
            className={styles.input}
            readOnly={busy === "save"}
            inputMode="numeric"
            value={output}
            onChange={(e) => setOutput(e.target.value)}
          />
        </label>
      </div>
      <fieldset className={styles.tools}>
        <legend>{t("aiEndpoint.card.tools")}</legend>
        <label className={styles.choice}>
          <input
            type="radio"
            name={`agent-tools-${engine}`}
            value="none"
            checked={tools === "none"}
            onChange={() => setTools("none")}
          />
          <span>{rich(t("aiEndpoint.card.toolsNone"), [(s) => <b>{s}</b>])}</span>
        </label>
        <label className={styles.choice}>
          <input
            type="radio"
            name={`agent-tools-${engine}`}
            value="read"
            checked={tools === "read"}
            onChange={() => setTools("read")}
          />
          <span>
            {rich(t("aiEndpoint.card.toolsRead"), [
              (s) => <b>{s}</b>,
              (s) => <code>{s}</code>,
              (s) => <code>{s}</code>,
            ])}
          </span>
        </label>
        <label className={styles.choice}>
          <input type="radio" name={`agent-tools-${engine}`} value="write"
            checked={tools === "write"} onChange={() => setTools("write")} />
          <span>{rich(t("aiEndpoint.card.toolsWrite"), [(s) => <b>{s}</b>])}</span>
        </label>
      </fieldset>
      <p className={styles.note}>
        {rich(generation ? t("aiEndpoint.card.originNoteStaged") : t("aiEndpoint.card.originNote"), [
          (s) => <b>{s}</b>,
          (s) => <b>{s}</b>,
        ])}
      </p>
      {status && (
        <p
          className={status.kind === "err" ? styles.err : styles.ok}
          role={status.kind === "err" ? "alert" : "status"}
          data-testid="endpoint-status"
        >
          {said(t, status.text)}
        </p>
      )}
      <div className={styles.actions}>
        <button
          type="button"
          className={styles.ghost}
          disabled={busy !== null || !url.trim()}
          onClick={() => void test()}
        >
          {t("aiEndpoint.card.test")}
        </button>
        <button type="submit" className={styles.primary} disabled={busy !== null || !stored}>
          {t("aiEndpoint.card.save")}
        </button>
        {stored?.api_key_set && (
          <button
            type="button"
            className={styles.ghost}
            disabled={busy !== null}
            onClick={() => void save({ api_key: null })}
          >
            {t("aiEndpoint.card.removeKey")}
          </button>
        )}
      </div>
      <p className={styles.note}>
        {rich(
          stored?.tools === "write"
            ? t("aiEndpoint.card.runtimeWrite")
            : stored?.tools === "read"
              ? t("aiEndpoint.card.runtimeRead")
              : t("aiEndpoint.card.runtimeNone"),
          [(s) => <code>{s}</code>, (s) => <b>{s}</b>],
        )}
      </p>
    </form>
  );
}
