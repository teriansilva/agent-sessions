/** The API pane's Properties rail (#1726, renamed from "Plan & tools" in #2567): the session
 *  itself (its brief and what it runs on: driver, login, model, permissions — `PropertiesSession`,
 *  passed in as `session`), what the agent is working from — its plan (a live checklist and the
 *  plan document it proposed) — and its tools (MCP servers with their status, skills, commands,
 *  and the calls this conversation made).
 *
 *  It reads the normalized snapshot only (`native.plan`, `native.environment`, `native.counts`)
 *  and never names a client. Where it goes is the host's measured-width rule (`filePanelLayout`):
 *  docked beside the transcript when the pane can spare the column, otherwise a sheet over the
 *  pane — the same rule the Files drawer follows, whose dock slot it shares (one open at a time).
 *  The rail and each tab body scroll on their own, so a long plan or 256 skills stay reachable
 *  by pointer, touch and keyboard.
 *
 *  Status colour carries state only and always sits beside its word. A server only CONFIGURED
 *  (named by the client's configuration, nothing measured) gets no LED: a hollow mark and the
 *  word, so it never reads as healthy. */
import { useEffect, useLayoutEffect, useRef, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { Check, X } from "lucide-react";
import type {
  StructuredCounts,
  StructuredEnvironment,
  StructuredPlan,
  StructuredPlanEntry,
  StructuredSnapshot,
} from "../../types/api";
import { Disclosure, Tabs } from "../hud/Controls";
import { Callsign } from "../hud/Panel";
import { Markdown } from "./Markdown";
import { allowedClasses, CLASS_LABEL, CLASS_ORDER, hasScope } from "../specialists/scope";
import { t as tr } from "../../lib/i18n/runtime";
import { useT } from "../../lib/i18n/useT";
import styles from "./ApiRail.module.css";

export type RailTab = "session" | "plan" | "tools";

const STATE_WORD: Record<StructuredPlanEntry["status"], string> = {
  get completed() {
    return tr("structuredRail.state.done");
  },
  get in_progress() {
    return tr("structuredRail.state.inProgress");
  },
  get pending() {
    return tr("structuredRail.state.pending");
  },
};

const MCP_WORD: Record<string, string> = {
  get connected() {
    return tr("structuredRail.mcp.connected");
  },
  get failed() {
    return tr("structuredRail.mcp.failed");
  },
  get pending() {
    return tr("structuredRail.mcp.pending");
  },
  get needs_auth() {
    return tr("structuredRail.mcp.needsAuth");
  },
  get disabled() {
    return tr("structuredRail.mcp.disabled");
  },
  get configured() {
    return tr("structuredRail.mcp.configured");
  },
};

const MCP_TONE: Record<string, string | null> = {
  connected: styles.ledUp,
  failed: styles.ledDown,
  needs_auth: styles.ledAtt,
  pending: styles.ledIdle,
  disabled: styles.ledIdle,
  configured: null, // unmeasured: no LED at all
};

const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const full = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

function When({ at, format }: { at: number | null | undefined; format?: (time: string) => string }) {
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  const date = new Date(at * 1000);
  if (!Number.isFinite(date.getTime())) return null;
  return (
    <time dateTime={date.toISOString()} title={full.format(date)}>
      {format ? format(clock.format(date)) : clock.format(date)}
    </time>
  );
}

function SectionHead({ title, meta, right }: { title: string; meta?: ReactNode; right?: ReactNode }) {
  return <Callsign as="h3" className={styles.sectionHead} title={title} value={meta} meta={right} />;
}

function Empty({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className={styles.empty} data-testid="api-rail-empty">
      <p className={styles.emptyTitle}>{title}</p>
      <p>{children}</p>
    </div>
  );
}

function planCounts(plan: StructuredPlan | null | undefined) {
  const entries = plan?.entries ?? [];
  return { done: entries.filter((e) => e.status === "completed").length, total: entries.length };
}

function PlanTab({ plan }: { plan: StructuredPlan | null | undefined }) {
  const t = useT();
  if (!plan || (!plan.entries && !plan.document)) {
    return (
      <Empty title={t("structuredRail.plan.noneTitle")}>
        {t("structuredRail.plan.noneBody")}
      </Empty>
    );
  }
  const { done, total } = planCounts(plan);
  const olderDocument =
    !!plan.entries &&
    typeof plan.document_at === "number" &&
    typeof plan.entries_at === "number" &&
    plan.document_at < plan.entries_at;
  return (
    <div className={styles.plan}>
      {plan.entries && (
        <section aria-label={t("structuredRail.plan.checklist")}>
          <SectionHead
            title={t("structuredRail.plan.title")}
            meta={
              total
                ? t("structuredRail.plan.progress", { done: String(done), total: String(total) })
                : t("structuredRail.plan.empty")
            }
          />
          {plan.explanation && <p className={styles.explanation}>{plan.explanation}</p>}
          {total === 0 ? (
            <p className={styles.quiet}>{t("structuredRail.plan.cleared")}</p>
          ) : (
            <ol className={styles.entries} data-testid="api-rail-plan">
              {plan.entries.map((entry, i) => (
                <li
                  key={i}
                  className={styles.entry}
                  data-status={entry.status}
                  data-testid="api-rail-plan-entry"
                >
                  <span className={styles.mark} aria-hidden="true">
                    {entry.status === "completed" ? (
                      <Check size={12} />
                    ) : entry.status === "in_progress" ? (
                      <span className={`${styles.led} ${styles.ledUp}`} />
                    ) : (
                      <span className={styles.hollow} />
                    )}
                  </span>
                  <span className={styles.entryText}>{entry.text}</span>
                  <span className={styles.entryState}>{STATE_WORD[entry.status]}</span>
                </li>
              ))}
            </ol>
          )}
        </section>
      )}
      {plan.document && (
        <Disclosure
          className={`${styles.document}${olderDocument ? ` ${styles.older}` : ""}`}
          testId="api-rail-plan-document"
          summary={
            <span className={styles.docSummary}>
              <span>
                {t("structuredRail.plan.document")}
                {/* Proposed before the newest checklist: never shown as the current plan. */}
                {olderDocument && (
                  <span className={styles.earlier} data-testid="api-rail-document-earlier">
                    {" "}
                    {t("structuredRail.plan.documentEarlier")}
                  </span>
                )}
              </span>
              <span className={styles.docMeta}>
                {t("structuredRail.plan.documentLines", {
                  count: plan.document.split("\n").length,
                  n: String(plan.document.split("\n").length),
                })}
                {plan.document_at ? " · " : ""}
                <When at={plan.document_at} />
              </span>
            </span>
          }
        >
          <div className={styles.docBody}>
            <Markdown text={plan.document} />
          </div>
        </Disclosure>
      )}
    </div>
  );
}

/** A session started from a scoped specialist (#2715): what its launches get. Built-in tools are
 *  the agent's own; an allowed MCP server keeps its own operations, so nothing here says
 *  "read-only". Unscoped specialists and plain sessions show nothing. */
function ScopeBlock({ specialist }: { specialist: StructuredSnapshot["specialist"] }) {
  const t = useT();
  const scope = specialist?.scope;
  if (!specialist || !hasScope(scope)) return null;
  const allowed = allowedClasses(scope);
  const label = (list: typeof CLASS_ORDER) =>
    list.map((c) => CLASS_LABEL[c].label).join(", ") || t("structuredRail.scope.none");
  return (
    <section aria-label={t("structuredRail.scope.title")} data-testid="api-rail-scope">
      <SectionHead
        title={t("structuredRail.scope.title")}
        meta={t("structuredRail.scope.meta", { title: specialist.title, version: String(specialist.version) })}
      />
      <ul className={styles.rows}>
        <li className={styles.row}>
          <span className={styles.word}>{t("structuredRail.scope.mcp")}</span>
          <span className={styles.name} data-testid="api-rail-scope-mcp">
            {scope.mcp_servers === undefined
              ? t("structuredRail.scope.notLimited")
              : scope.mcp_servers.length
                ? scope.mcp_servers.join(", ")
                : t("structuredRail.scope.mcpNone")}
          </span>
        </li>
        <li className={styles.row}>
          <span className={styles.word}>{t("structuredRail.scope.builtin")}</span>
          <span className={styles.name} data-testid="api-rail-scope-tools">
            {allowed === null ? t("structuredRail.scope.notLimited") : label(allowed)}
          </span>
        </li>
        {allowed !== null && allowed.length < CLASS_ORDER.length && (
          <li className={styles.row}>
            <span className={styles.word}>{t("structuredRail.scope.unavailable")}</span>
            <span className={styles.name} data-testid="api-rail-scope-off">
              {label(CLASS_ORDER.filter((c) => !allowed.includes(c)))}
            </span>
          </li>
        )}
      </ul>
    </section>
  );
}

/** The Library skills a plain session was given (#2849). */
function SkillsBlock({ skills }: { skills: string[] | undefined }) {
  const t = useT();
  if (!skills?.length) return null;
  return (
    <section aria-label={t("structuredRail.librarySkills.title")} data-testid="api-rail-library-skills">
      <SectionHead title={t("structuredRail.librarySkills.title")} meta={t("structuredRail.librarySkills.meta")} />
      <ul className={styles.rows}>
        {skills.map((id) => (
          <li key={id} className={styles.row}>
            <span className={styles.name}>{id}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function callsOf(rows: { name: string; calls: number }[] | undefined, name: string) {
  return rows?.find((r) => r.name === name)?.calls ?? 0;
}

function ToolsTab({
  environment,
  counts,
  live,
}: {
  environment: StructuredEnvironment | null | undefined;
  counts: StructuredCounts | undefined;
  live: boolean;
}) {
  const t = useT();
  const mcp = environment?.mcp;
  const skills = environment?.skills;
  const commands = environment?.commands;
  const used = counts?.skills ?? [];
  const usedNames = new Set(used.map((s) => s.name));
  const tools = counts?.tools ?? [];
  const toolMax = Math.max(1, ...tools.map((tool) => tool.calls));
  const toolTotal = tools.reduce((n, tool) => n + tool.calls, 0) + (counts?.tools_other ?? 0);
  const listed = new Set((mcp ?? []).map((m) => m.name));
  const earlierServers = (counts?.servers ?? []).filter((s) => !listed.has(s.name));
  // Skills that were used but are not (or no longer) listed still show, as used.
  const skillRows = [
    ...(skills ?? []).map((s) => s.name),
    ...used.map((s) => s.name).filter((n) => !(skills ?? []).some((s) => s.name === n)),
  ];
  return (
    <div className={styles.tools}>
      {!environment && (
        <Empty title={live ? t("structuredRail.tools.notReportedYet") : t("structuredRail.tools.notRunning")}>
          {live ? t("structuredRail.tools.notReportedBody") : t("structuredRail.tools.notRunningBody")}
        </Empty>
      )}
      {environment && (
        <section aria-label={t("structuredRail.tools.mcp")} data-testid="api-rail-mcp">
          <SectionHead title={t("structuredRail.tools.mcp")} meta={mcp ? mcp.length : "—"} right={t("structuredRail.tools.calls")} />
          {!mcp ? (
            <p className={styles.quiet}>{t("structuredRail.tools.notReportedByClient")}</p>
          ) : mcp.length === 0 ? (
            <p className={styles.quiet}>{t("structuredRail.tools.noneConfigured")}</p>
          ) : (
            <ul className={styles.rows}>
              {mcp.map((server) => {
                // `configured` maps to NO LED (null); only an unknown status falls back to idle.
                const tone =
                  server.status in MCP_TONE ? MCP_TONE[server.status] : styles.ledIdle;
                const calls = callsOf(counts?.servers, server.name);
                return (
                  <li
                    key={server.name}
                    className={styles.row}
                    data-status={server.status}
                    data-testid="api-rail-mcp-server"
                  >
                    {tone ? (
                      <span className={`${styles.led} ${tone}`} aria-hidden="true" />
                    ) : (
                      <span className={styles.square} aria-hidden="true" />
                    )}
                    <span className={styles.name}>{server.name}</span>
                    <span className={styles.word} data-tone={server.status}>
                      {MCP_WORD[server.status] ?? server.status}
                    </span>
                    <span className={styles.num} aria-label={t("structuredRail.tools.callsAria", { count: calls, n: String(calls) })}>
                      {calls || "—"}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
      {((counts?.unattributed ?? 0) > 0 || (counts?.servers_other ?? 0) > 0 || earlierServers.length > 0) && (
        <ul className={styles.rows} data-testid="api-rail-mcp-extra">
          {/* Counted this conversation, but not (or no longer) reported by the live client: an
              earlier generation's server keeps its total (Hermes on #1811). No LED: nothing
              about it is measured now. */}
          {earlierServers.map((s) => (
            <li key={s.name} className={styles.row} data-testid="api-rail-mcp-earlier">
              <span className={styles.square} aria-hidden="true" />
              <span className={styles.name}>{s.name}</span>
              <span className={styles.word}>{t("structuredRail.tools.calledEarlier")}</span>
              <span className={styles.num}>{s.calls}</span>
            </li>
          ))}
          {(counts?.servers_other ?? 0) > 0 && (
            <li className={styles.row}>
              <span className={styles.square} aria-hidden="true" />
              <span className={styles.name}>{t("structuredRail.tools.otherServers")}</span>
              <span className={styles.word} />
              <span className={styles.num}>{counts?.servers_other}</span>
            </li>
          )}
          {(counts?.unattributed ?? 0) > 0 && (
            <li className={styles.row} data-testid="api-rail-unattributed">
              <span className={styles.square} aria-hidden="true" />
              <span className={styles.name}>{t("structuredRail.tools.unattributed")}</span>
              <span className={styles.word} />
              <span className={styles.num}>{counts?.unattributed}</span>
            </li>
          )}
        </ul>
      )}
      {(environment || used.length > 0 || (counts?.skills_other ?? 0) > 0) && (
        <section aria-label={t("structuredRail.skills.title")} data-testid="api-rail-skills">
          <SectionHead
            title={t("structuredRail.skills.title")}
            meta={
              skills
                ? t("structuredRail.skills.metaListed", { available: String(skills.length), used: String(used.length) })
                : t("structuredRail.skills.metaUsed", { used: String(used.length) })
            }
          />
          {environment && environment.skill_use === false && (
            <p className={styles.quiet}>{t("structuredRail.skills.noUse")}</p>
          )}
          {!skills && environment && <p className={styles.quiet}>{t("structuredRail.skills.notListed")}</p>}
          {skillRows.length > 0 && (
            <ul className={styles.rows}>
              {skillRows.map((name) => (
                <li key={name} className={styles.row} data-testid="api-rail-skill">
                  <span className={styles.name}>{name}</span>
                  {usedNames.has(name) && (
                    <span className={styles.stamp}>
                      <Check size={10} aria-hidden="true" />{" "}
                      {t("structuredRail.skills.usedThisSession", { n: String(callsOf(used, name)) })}
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
          {(counts?.skills_other ?? 0) > 0 && (
            <p className={styles.quiet}>
              {t("structuredRail.skills.otherUses", {
                count: counts?.skills_other ?? 0,
                n: String(counts?.skills_other),
              })}
            </p>
          )}
        </section>
      )}
      {environment && (
        <section aria-label={t("structuredRail.commands.title")} data-testid="api-rail-commands">
          <SectionHead title={t("structuredRail.commands.title")} meta={commands ? commands.length : "—"} />
          {!commands ? (
            <p className={styles.quiet}>{t("structuredRail.tools.notReportedByClient")}</p>
          ) : commands.length === 0 ? (
            <p className={styles.quiet}>{t("structuredRail.commands.none")}</p>
          ) : (
            <ul className={styles.commands}>
              {commands.map((c) => (
                <li key={c.name} className={styles.command}>
                  /{c.name}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      <section aria-label={t("structuredRail.used.aria")} data-testid="api-rail-tool-counts">
        <SectionHead
          title={t("structuredRail.used.title")}
          meta={t("structuredRail.used.calls", { count: toolTotal, n: String(toolTotal) })}
        />
        {tools.length === 0 && !(counts?.tools_other ?? 0) ? (
          <p className={styles.quiet}>{t("structuredRail.used.none")}</p>
        ) : (
          <ul className={styles.rows}>
            {tools.map((tool) => (
              <li key={tool.name} className={styles.meterRow} data-testid="api-rail-tool-count">
                <span className={styles.name}>{tool.name}</span>
                <span className={styles.meter} aria-hidden="true">
                  <i style={{ width: `${(tool.calls / toolMax) * 100}%` }} />
                </span>
                <span className={styles.num}>{tool.calls}</span>
              </li>
            ))}
            {(counts?.tools_other ?? 0) > 0 && (
              <li className={styles.meterRow}>
                <span className={styles.name}>{t("structuredRail.used.other")}</span>
                <span className={styles.meter} aria-hidden="true" />
                <span className={styles.num}>{counts?.tools_other}</span>
              </li>
            )}
          </ul>
        )}
      </section>
    </div>
  );
}

export function ApiRail({
  snap,
  mode,
  width,
  tab,
  onTab,
  onClose,
  session,
}: {
  snap: StructuredSnapshot | null;
  mode: "dock" | "sheet";
  width: number;
  tab: RailTab;
  onTab: (tab: RailTab) => void;
  onClose: () => void;
  /** The Session tab's body: the pane renders it, since it reads the row and the pane's own
   *  worker reading. */
  session: ReactNode;
}) {
  const t = useT();
  const native = snap?.native;
  const plan = native?.plan;
  const environment = native?.environment;
  const counts = native?.counts;
  const rootRef = useRef<HTMLDivElement>(null);
  const { done, total } = planCounts(plan);
  const toolCount =
    (environment?.mcp?.length ?? 0) + (environment?.skills?.length ?? 0) + (environment?.commands?.length ?? 0);
  // A sheet is modal over its pane: focus moves into it, Tab stays in it, Escape closes it (the
  // pane hands focus back to the control that opened it).
  // A modal sheet makes the rest of its pane inert while it is open — not a Tab stop, not a
  // pointer target, not read — and gives it back exactly as it was (Hermes on #1811).
  const wrapRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const host = wrap?.parentElement;
    if (mode !== "sheet" || !wrap || !host) return;
    const changed = [...host.children].filter(
      (el): el is HTMLElement => el !== wrap && el instanceof HTMLElement && !el.inert,
    );
    for (const el of changed) el.inert = true;
    return () => {
      for (const el of changed) el.inert = false;
    };
  }, [mode]);
  useEffect(() => {
    if (mode !== "sheet") return;
    rootRef.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
  }, [mode]);
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      onClose();
      return;
    }
    if (mode !== "sheet" || e.key !== "Tab") return;
    const focusable = [
      ...(rootRef.current?.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], [tabindex]',
      ) ?? []),
      // Only real Tab stops: a roving tab list's inactive tab (tabIndex -1) is not one, and
      // counting it let Shift+Tab out of the modal sheet (Hermes on #1811).
    ].filter((el) => el.tabIndex >= 0 && !el.closest("[inert]") && el.offsetParent !== null);
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };
  const updated = Math.max(plan?.entries_at ?? 0, plan?.document_at ?? 0) || null;
  const rail = (
    <div
      ref={rootRef}
      className={`${styles.rail} ${mode === "sheet" ? styles.sheet : styles.dock}`}
      data-testid="api-rail"
      data-mode={mode}
      role={mode === "sheet" ? "dialog" : "complementary"}
      aria-modal={mode === "sheet" ? true : undefined}
      aria-label={t("structuredRail.rail.label")}
      style={mode === "dock" ? ({ "--rail-w": `${width}px` } as CSSProperties) : undefined}
      onKeyDown={onKey}
    >
      {mode === "sheet" && <span className={styles.grip} aria-hidden="true" />}
      <div className={styles.head}>
        <Tabs<RailTab>
          className={styles.tabs}
          label={t("structuredRail.rail.label")}
          value={tab}
          onChange={onTab}
          tabs={[
            { id: "session", label: t("structuredRail.tab.session") },
            {
              id: "plan",
              label: total
                ? t("structuredRail.tab.planCount", { done: String(done), total: String(total) })
                : t("structuredRail.tab.plan"),
            },
            {
              id: "tools",
              label: toolCount ? t("structuredRail.tab.toolsCount", { n: String(toolCount) }) : t("structuredRail.tab.tools"),
            },
          ]}
        />
        <button
          type="button"
          className={styles.close}
          aria-label={t("structuredRail.rail.closeLabel")}
          title={t("structuredRail.rail.close")}
          onClick={onClose}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      <div
        className={styles.body}
        data-testid="api-rail-body"
        role="tabpanel"
        aria-label={
          tab === "session"
            ? t("structuredRail.tab.session")
            : tab === "plan"
              ? t("structuredRail.tab.plan")
              : t("structuredRail.tab.tools")
        }
        tabIndex={0}
      >
        {tab === "session" ? (
          session
        ) : tab === "plan" ? (
          <PlanTab plan={plan} />
        ) : (
          <>
            <ScopeBlock specialist={snap?.specialist ?? null} />
            <SkillsBlock skills={snap?.skills} />
            <ToolsTab environment={environment} counts={counts} live={!!native?.worker} />
          </>
        )}
      </div>
      <div className={styles.foot}>
        {tab === "session" ? (
          <>
            {/* Neutral in every state (Hermes on #2567): an empty brief never reads as a live recap. */}
            <span>{t("structuredRail.foot.recap")}</span>
            <span>{t("structuredRail.foot.updates")}</span>
          </>
        ) : tab === "plan" ? (
          <>
            <span>
              {updated ? (
                <When at={updated} format={(time) => t("structuredRail.foot.updated", { time })} />
              ) : (
                t("structuredRail.foot.noPlan")
              )}
            </span>
            <span data-testid="api-rail-plan-state">
              {/* A checklist the client said it can no longer reconcile, or one an earlier
                  generation wrote that the live one has not re-confirmed (review on #1811). */}
              {plan?.stale
                ? t("structuredRail.foot.stale")
                : native?.worker
                  ? t("structuredRail.foot.live")
                  : t("structuredRail.foot.saved")}
            </span>
          </>
        ) : (
          <>
            <span>{environment ? t("structuredRail.foot.reported") : t("structuredRail.foot.notReported")}</span>
            <span>{t("structuredRail.foot.calls")}</span>
          </>
        )}
      </div>
    </div>
  );
  if (mode === "dock") return rail;
  return (
    <div ref={wrapRef} className={styles.scrimWrap} data-testid="api-rail-sheet">
      <div className={styles.scrim} aria-hidden="true" onClick={onClose} />
      {rail}
    </div>
  );
}
