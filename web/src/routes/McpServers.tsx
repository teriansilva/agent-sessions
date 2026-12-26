/** Library → MCP servers (#2163 P1c, the index board): every registered third-party MCP server with
 *  its source, tool count, projects and state. One row is one link — the whole plate opens the
 *  server's page. Only the status column is coloured, and red only for a check that actually
 *  failed. A failed read says so and offers Retry; it never shows the empty state. A package with a
 *  newer published release says "v3.4.0 available" beside its version, in the neutral info tone
 *  (#2431: from the cache, never read from a registry by this page). */
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronRight, Plug, Plus, RefreshCw } from "lucide-react";

import { useBrand } from "../app/brand";
import { api } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { MCP_NEW_PATH, mcpServerPath } from "../lib/routes";
import type { McpServerSummary } from "../types/mcp";
import { Loader } from "../components/hud/Loader";
import { ProjectSquares, StateWords } from "../components/mcp/McpBits";
import { AvailableChip } from "../components/mcp/UpdateHint";
import { errorText, useProjects } from "../components/mcp/mcpData";
import { projectsSummary, sourceLine, stateView } from "../components/mcp/mcpModel";
import styles from "../components/mcp/mcp.module.css";

export default function McpServers() {
  const t = useT();
  const brand = useBrand();
  const [servers, setServers] = useState<McpServerSummary[] | null>(null);
  const [error, setError] = useState<Said>("");
  const [loading, setLoading] = useState(true);
  const { projects, name } = useProjects();

  const load = useCallback(
    () =>
      api.mcpServers().then(
      (r) => {
        setServers(r.servers);
        setError("");
        setLoading(false);
      },
      (e: unknown) => {
        setError(errorText(e));
        setLoading(false);
      },
    ),
    [],
  );
  const retry = () => {
    setLoading(true);
    void load();
  };
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className={styles.page} data-testid="mcp-index">
      <div className={styles.wrap}>
        <div className={styles.headRow}>
          <div>
            <p className={styles.kicker}>
              <span className="nj-notch" aria-hidden="true" />
              {t("mcp.list.kickerLibrary")} <span aria-hidden="true">//</span> <b>{t("mcp.list.kickerTools")}</b>
              {servers && !error && (
                <>
                  <span aria-hidden="true">//</span> {servers.length}
                </>
              )}
            </p>
            <h1 className={styles.h1}>{t("mcp.list.title")}</h1>
            <p className={styles.lede}>{t("mcp.list.lede")}</p>
          </div>
          <Link className={styles.primary} to={MCP_NEW_PATH} data-testid="mcp-add">
            <Plus size={14} aria-hidden="true" />
            {t("mcp.list.add")}
          </Link>
        </div>

        {error ? (
          <div className={styles.alert} role="alert" data-testid="mcp-read-error">
            <h2>{t("mcp.list.loadFailed")}</h2>
            <p>{t("mcp.list.loadFailedBody", { error: said(t, error) })}</p>
            <button type="button" className={styles.ghost} onClick={retry} disabled={loading}>
              <RefreshCw size={14} aria-hidden="true" />
              {loading ? t("mcp.list.retrying") : t("mcp.list.retry")}
            </button>
          </div>
        ) : servers === null ? (
          <Loader kind="skeleton" label={t("mcp.list.loading")} rows={3} />
        ) : servers.length === 0 ? (
          <div className={styles.empty} data-testid="mcp-empty">
            <h2>{t("mcp.list.empty")}</h2>
            <p className={styles.note}>{t("mcp.list.emptyBody", { product: brand.name })}</p>
            <div className={styles.btnRow}>
              <Link className={styles.primary} to={MCP_NEW_PATH}>
                <Plus size={14} aria-hidden="true" />
                {t("mcp.list.add")}
              </Link>
            </div>
          </div>
        ) : (
          <>
            <div className={styles.listHead} aria-hidden="true">
              <span>{t("mcp.list.colServer")}</span>
              <span>{t("mcp.list.colSource")}</span>
              <span className={styles.num}>{t("mcp.list.colTools")}</span>
              <span>{t("mcp.list.colProjects")}</span>
              <span>{t("mcp.list.colStatus")}</span>
              <span />
            </div>
            <ul className={styles.list} aria-label={t("mcp.list.listLabel")}>
              {servers.map((s) => {
                const src = sourceLine(s);
                const st = stateView(s.state, name);
                const on = (id: string) => s.projects === "all" || s.enabled_projects.includes(id);
                return (
                  <li key={s.id}>
                    <Link className={styles.row} to={mcpServerPath(s.id)} data-testid="mcp-row" data-server={s.name}>
                      <span className={styles.who}>
                        <span className={styles.mark} aria-hidden="true">
                          <Plug size={16} />
                        </span>
                        <span className={styles.name}>
                          <b>{s.label || s.name}</b>
                          <span>{s.name}</span>
                        </span>
                      </span>
                      <span className={styles.src}>
                        <span className={styles.srcMain}>
                          {src.kind} · {src.main}
                        </span>
                        <AvailableChip update={s.update} />
                        <span className={styles.srcSub}>{src.sub}</span>
                      </span>
                      <span className={styles.tools}>
                        {s.tool_count}
                        <span>{t("mcp.list.tools")}</span>
                      </span>
                      <span className={styles.projs}>
                        <ProjectSquares projects={projects ?? []} on={on} />
                        {projectsSummary(s)}
                      </span>
                      <span className={styles.rowState}>
                        <StateWords tone={st.tone} words={st.words} testId="mcp-row-state" />
                      </span>
                      <ChevronRight size={16} className={styles.chev} aria-hidden="true" />
                    </Link>
                  </li>
                );
              })}
            </ul>
            <p className={styles.note}>
              {rich(t("mcp.list.footnote"), [(x) => <code>{x}</code>, (x) => <code>{x}</code>])}
            </p>
          </>
        )}
      </div>
    </div>
  );
}
