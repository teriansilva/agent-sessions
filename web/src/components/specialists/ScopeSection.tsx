/** The specialist editor's Scope section (#2715): which MCP servers and which of its agent's
 *  built-in tool classes a launch gets. Two independent switches; off = not limited. Enforced when
 *  the specialist starts; an agent that can't enforce a scope is named before Save. */
import { useBrand } from "../../app/brand";
import { useT } from "../../lib/i18n/useT";
import type { SpecialistScope, ToolClass } from "../../types/specialists";
import {
  BUILTIN_HINT,
  CLASS_LABEL,
  CLASS_ORDER,
  scopeSummary,
} from "./scope";
import styles from "./specialists.module.css";

export function ScopeSection({
  scope,
  onChange,
  library,
  builtins,
  refused,
}: {
  scope: SpecialistScope | undefined;
  onChange: (next: SpecialistScope | undefined) => void;
  /** The Library's MCP server names (`/api/mcp/servers`). */
  library: string[];
  /** BattleLab's own servers a scope may allow, by server name. */
  builtins: string[];
  /** The agent's name when it can't enforce a scope; null otherwise. */
  refused: string | null;
}) {
  const t = useT();
  const product = useBrand();
  const s = scope ?? {};
  const set = (patch: Partial<SpecialistScope>, drop?: keyof SpecialistScope) => {
    const next: SpecialistScope = { ...s, ...patch };
    if (drop) delete next[drop];
    onChange(next.mcp_servers === undefined && next.tools === undefined ? undefined : next);
  };
  const servers = s.mcp_servers;
  const tools = s.tools;
  const mode: "allow" | "deny" = tools && "deny" in tools ? "deny" : "allow";
  const ticked: ToolClass[] = tools ? ("allow" in tools ? tools.allow : tools.deny) : [];
  // A saved name the Library no longer has stays listed, so it can be unticked.
  const known = [...library, ...builtins];
  const gone = (servers ?? []).filter((n) => !known.includes(n));
  const toggleServer = (name: string, on: boolean) =>
    set({
      mcp_servers: on
        ? [...(servers ?? []), name]
        : (servers ?? []).filter((n) => n !== name),
    });
  const setTools = (m: "allow" | "deny", list: ToolClass[]) =>
    set({ tools: m === "allow" ? { allow: list } : { deny: list } });

  return (
    <section className={styles.section} aria-labelledby="sp-scope" data-testid="specialist-scope">
      <h2 id="sp-scope">{t("specialists.scope.title")}</h2>
      <p className={styles.hint}>{t("specialists.scope.intro")}</p>
      {refused && (
        <p className={styles.refused} role="alert" data-testid="scope-refused">
          {t("specialists.scope.refused", { agent: refused })}
        </p>
      )}

      <label className={styles.scopeToggle}>
        <input
          type="checkbox"
          checked={servers !== undefined}
          onChange={(e) =>
            e.target.checked ? set({ mcp_servers: [] }) : set({}, "mcp_servers")
          }
          data-testid="scope-limit-mcp"
        />
        {t("specialists.scope.limitServers")}
      </label>
      {servers !== undefined && (
        <>
          <div className={styles.scopeGrid} role="group" aria-label={t("specialists.scope.allowedServers")}>
            {[...library, ...builtins, ...gone].map((name) => (
              <label key={name} className={styles.scopeItem}>
                <input
                  type="checkbox"
                  checked={servers.includes(name)}
                  onChange={(e) => toggleServer(name, e.target.checked)}
                  data-testid={`scope-server-${name}`}
                />
                <span>
                  <code>{name}</code>
                  <small>
                    {gone.includes(name)
                      ? t("specialists.scope.gone")
                      : name in BUILTIN_HINT
                        ? t("specialists.scope.builtinLine", { product: product.name, hint: BUILTIN_HINT[name] })
                        : t("specialists.scope.library")}
                  </small>
                </span>
              </label>
            ))}
          </div>
          <p className={styles.hint}>{t("specialists.scope.serversHint")}</p>
        </>
      )}

      <label className={styles.scopeToggle}>
        <input
          type="checkbox"
          checked={tools !== undefined}
          onChange={(e) =>
            e.target.checked ? setTools("allow", CLASS_ORDER.slice()) : set({}, "tools")
          }
          data-testid="scope-limit-tools"
        />
        {t("specialists.scope.limitTools")}
      </label>
      {tools !== undefined && (
        <>
          <div className={styles.scopeMode} role="radiogroup" aria-label={t("specialists.scope.modeLabel")}>
            {(["allow", "deny"] as const).map((m) => (
              <label key={m} className={m === mode ? styles.scopeModeOn : styles.scopeModeOff}>
                <input
                  type="radio"
                  name="scope-mode"
                  checked={m === mode}
                  onChange={() =>
                    setTools(
                      m,
                      // The same effective set either way: what was allowed stays allowed.
                      CLASS_ORDER.filter((c) => ticked.includes(c) !== (m !== mode)),
                    )
                  }
                  data-testid={`scope-mode-${m}`}
                />
                {m === "allow" ? t("specialists.scope.allowTicked") : t("specialists.scope.blockTicked")}
              </label>
            ))}
          </div>
          <div className={styles.scopeGrid} role="group" aria-label={t("specialists.scope.builtinTools")}>
            {CLASS_ORDER.map((c) => (
              <label key={c} className={styles.scopeItem}>
                <input
                  type="checkbox"
                  checked={ticked.includes(c)}
                  onChange={(e) =>
                    setTools(
                      mode,
                      e.target.checked
                        ? CLASS_ORDER.filter((x) => x === c || ticked.includes(x))
                        : ticked.filter((x) => x !== c),
                    )
                  }
                  data-testid={`scope-class-${c}`}
                />
                <span>
                  {CLASS_LABEL[c].label}
                  <small>{CLASS_LABEL[c].hint}</small>
                </span>
              </label>
            ))}
          </div>
          <p className={styles.hint}>{t("specialists.scope.toolsHint", { product: product.name })}</p>
        </>
      )}
      <p className={styles.scopeSummary} data-testid="scope-summary">
        {scopeSummary(scope)}
      </p>
    </section>
  );
}
