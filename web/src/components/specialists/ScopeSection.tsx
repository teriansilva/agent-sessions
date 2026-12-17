/** The specialist editor's Scope section (#2715): which MCP servers and which of its agent's
 *  built-in tool classes a launch gets. Two independent switches; off = not limited. Enforced when
 *  the specialist starts; an agent that can't enforce a scope is named before Save. */
import { useBrand } from "../../app/brand";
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
      <h2 id="sp-scope">Scope</h2>
      <p className={styles.hint}>
        Which MCP servers and which of its agent’s built-in tools this specialist gets, applied
        when it starts. An allowed MCP server keeps all of its own operations: the scope picks
        servers, it doesn’t limit what a server does.
      </p>
      {refused && (
        <p className={styles.refused} role="alert" data-testid="scope-refused">
          {refused} can’t enforce a scope: choose an agent that can, or remove the scope.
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
        Limit MCP servers
      </label>
      {servers !== undefined && (
        <>
          <div className={styles.scopeGrid} role="group" aria-label="Allowed MCP servers">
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
                      ? "Not in your Library: never delivered"
                      : name in BUILTIN_HINT
                        ? `${product.name} · ${BUILTIN_HINT[name]}`
                        : "Library"}
                  </small>
                </span>
              </label>
            ))}
          </div>
          <p className={styles.hint}>
            Its own skills always load. Every server not ticked is off, the agent’s own configured
            servers included. Ticking a server never enables it for a project.
          </p>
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
        Limit built-in tools
      </label>
      {tools !== undefined && (
        <>
          <div className={styles.scopeMode} role="radiogroup" aria-label="How the list reads">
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
                {m === "allow" ? "Allow only the ticked" : "Block the ticked"}
              </label>
            ))}
          </div>
          <div className={styles.scopeGrid} role="group" aria-label="Built-in tools">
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
          <p className={styles.hint}>
            A built-in tool its agent adds later stays unavailable until {product.name} knows its
            class. Shell can reach whatever the other classes can.
          </p>
        </>
      )}
      <p className={styles.scopeSummary} data-testid="scope-summary">
        {scopeSummary(scope)}
      </p>
    </section>
  );
}
