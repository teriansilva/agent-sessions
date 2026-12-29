/** Project → Memory & equipment (#2143): the project's memory switch (the same switch and endpoint
 *  as Library → Memory, through ONE shared store — `projectMemoryStore`), and read-only lists of
 *  what the project is equipped with: the secrets bound to it, its MCP servers (#2163 P2) and the
 *  automations that target it.
 *  Those are edited where they live; each list links out. Every list reads on its own and fails in
 *  place while the rest keeps working. */
import { ArrowRight, Braces, KeyRound, Plug } from "lucide-react";
import { useCallback, useState } from "react";
import { Link } from "react-router-dom";
import { useBrand } from "../../app/brand";
import { Switch } from "../../components/hud/Controls";
import { Callsign, Panel } from "../../components/hud/Panel";
import { Led } from "../../components/hud/Meters";
import { StateWord } from "../../components/automations/AutomationBits";
import { api, ApiError } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { setProjectMemory, useProjectMemory } from "../../lib/projectMemoryStore";
import { AUTOMATIONS_PATH, automationPath, MCP_PATH, MEMORY_PATH, mcpServerPath, VARIABLES_PATH } from "../../lib/routes";
import { projectRowView, serversForProject } from "../../components/mcp/mcpModel";
import type { ProjectPickerEntity } from "../../lib/projectPickerStore";
import type { Automation } from "../../types/automations";
import type { SharedVariable } from "../../types/variables";
import { ReadFailed } from "./ProjectBits";
import { useMemoryRows, useRead } from "./projectsData";
import styles from "./projects.module.css";

/** An automation targets a project when it starts a mission in it, or a session in one of its
 *  folders. */
function targets(a: Automation, entity: ProjectPickerEntity): boolean {
  const act = a.action;
  if (!act) return false;
  if (act.kind === "start_mission") return act.project_id === entity.id;
  if (act.kind === "start_session") return entity.folders.includes(act.folder);
  return false;
}

type Translate = (id: string, values?: Record<string, unknown>) => string;

function actionLine(t: Translate, a: Automation): string {
  const kind =
    a.action?.kind === "start_mission"
      ? t("projectSettings.memory.startsMission")
      : a.action?.kind === "start_session"
        ? t("projectSettings.memory.startsSession")
        : t("projectSettings.memory.sendsMessage");
  return a.paused ? t("projectSettings.memory.paused", { kind }) : kind;
}

// Each list's fallback for a failed read: one kept value each, made once (a dependency of the read).
const VARIABLES_FAILED = keep("projectSettings.memory.variablesStore");
const MCP_FAILED = keep("projectSettings.memory.mcpStore");
const AUTOMATIONS_FAILED = keep("projectSettings.memory.automationsStore");

export function ProjectMemory({ entity }: { entity: ProjectPickerEntity }) {
  return (
    <div className={styles.body}>
      <MemoryPanel entity={entity} />
      <div className={styles.cols}>
        <VariablesPanel entity={entity} />
        <McpServersPanel entity={entity} />
      </div>
      <AutomationsPanel entity={entity} />
    </div>
  );
}

function MemoryPanel({ entity }: { entity: ProjectPickerEntity }) {
  const t = useT();
  const brand = useBrand();
  const rows = useMemoryRows();
  const row = rows.data?.find((m) => m.id === entity.id) ?? null;
  const shared = useProjectMemory(entity.id);
  const enabled = shared ?? row?.enabled ?? false;
  const [busy, setBusy] = useState(false);
  // A message belongs to the project it is about (the page is keyed by project, so a late answer
  // for another project is never shown here).
  const [note, setNote] = useState<{ text: Said; error: boolean } | null>(null);
  const toggle = async (next: boolean) => {
    setBusy(true);
    setNote(null);
    try {
      const now = await setProjectMemory(entity.id, next);
      setNote({
        text: now ? keep("projectSettings.memory.nowOn") : keep("projectSettings.memory.nowOff"),
        error: false,
      });
      rows.retry();
    } catch (e) {
      setNote({
        text: keep("projectSettings.memory.changeFailed", {
          reason: e instanceof ApiError && e.message ? e.message : keep("projectSettings.memory.changeFailedReason"),
        }),
        error: true,
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Panel tone="quiet" className={styles.panel} aria-labelledby="memory-h">
      <Callsign
        as="h2"
        id="memory-h"
        title={t("projectSettings.memory.title")}
        value={
          row || shared !== undefined
            ? enabled
              ? t("projectSettings.memory.on")
              : t("projectSettings.memory.off")
            : undefined
        }
      />
      {rows.data === null && rows.error && shared === undefined ? (
        <ReadFailed
          title={t("projectSettings.memory.readFailed")}
          detail={t("projectSettings.memory.nothingChanged", { error: said(t, rows.error) })}
          onRetry={rows.retry}
          testId="memory-read-failed"
        />
      ) : rows.data === null && shared === undefined ? (
        <p className={styles.quiet}>{t("projectSettings.memory.reading")}</p>
      ) : (
        <>
          <div className={styles.setRow}>
            <div>
              <p className={styles.setTitle}>{t("projectSettings.memory.shared", { name: entity.name })}</p>
              <p className={styles.text}>{t("projectSettings.memory.sharedBody", { product: brand.name })}</p>
            </div>
            <Switch
              checked={enabled}
              onChange={(next) => void toggle(next)}
              label={t("projectSettings.memory.shared", { name: entity.name })}
              disabled={busy}
              testId="project-memory-switch"
            />
          </div>
          {row && (
            <dl className={styles.readouts}>
              <div>
                <dt>{t("projectSettings.memory.notes")}</dt>
                <dd className="nj-readout">{row.notes}</dd>
              </div>
              <div>
                <dt>{t("projectSettings.memory.inbox")}</dt>
                <dd className="nj-readout">
                  {row.pending}
                  <span className="nj-unit">{t("projectSettings.memory.pending")}</span>
                </dd>
              </div>
            </dl>
          )}
          {note && (
            <p className={note.error ? "nj-error" : styles.quiet} role={note.error ? "alert" : "status"} data-testid="project-memory-note">
              {said(t, note.text)}
            </p>
          )}
          <Link to={`${MEMORY_PATH}?project=${encodeURIComponent(entity.id)}`} className={styles.link}>
            {t("projectSettings.memory.openNotebook")} <ArrowRight size={13} aria-hidden="true" />
          </Link>
        </>
      )}
    </Panel>
  );
}

function VariablesPanel({ entity }: { entity: ProjectPickerEntity }) {
  const t = useT();
  const read = useRead<SharedVariable[]>(
    useCallback(() => api.variables().then((d) => d.variables.filter((v) => v.projects?.includes(entity.id))), [entity.id]),
    VARIABLES_FAILED,
  );
  const bound = read.data ?? [];
  return (
    <Panel tone="quiet" className={styles.panel} aria-labelledby="variables-h">
      <Callsign
        as="h2"
        id="variables-h"
        title={t("projectSettings.memory.variablesTitle")}
        value={read.data ? t("projectSettings.memory.bound", { n: String(bound.length) }) : undefined}
      />
      <p className={styles.text}>{t("projectSettings.memory.variablesBody")}</p>
      {read.data === null && read.error ? (
        <ReadFailed
          title={t("projectSettings.memory.variablesFailed")}
          detail={t("projectSettings.memory.variablesFailedDetail", { error: said(t, read.error) })}
          onRetry={read.retry}
          testId="variables-read-failed"
        />
      ) : read.data === null ? (
        <p className={styles.quiet}>{t("projectSettings.memory.loading")}</p>
      ) : bound.length === 0 ? (
        <p className={styles.quiet}>{t("projectSettings.memory.noVariables")}</p>
      ) : (
        <ul className={styles.rows} aria-label={t("projectSettings.memory.variablesLabel", { name: entity.name })}>
          {bound.map((v) => (
            <li key={v.id ?? v.name}>
              <span className={styles.rowMain}>
                <b>
                  {v.kind === "text" ? <Braces size={13} aria-hidden="true" /> : <KeyRound size={13} aria-hidden="true" />}
                  {v.name}
                  <span className="nj-stamp">{v.kind === "secret_file" ? t("projectSettings.memory.kindFile") : v.kind}</span>
                </b>
                <span>{v.agent_access ? t("projectSettings.memory.agentAccess") : t("projectSettings.memory.byReference")}</span>
              </span>
              <span className={styles.ledWord}>
                <Led tone={v.set ? "up" : "att"} /> {v.set ? t("projectSettings.memory.set") : t("projectSettings.memory.notSet")}
              </span>
            </li>
          ))}
        </ul>
      )}
      <Link to={VARIABLES_PATH} className={styles.link}>
        {t("projectSettings.memory.manageVariables")} <ArrowRight size={13} aria-hidden="true" />
      </Link>
    </Panel>
  );
}

/** The project's MCP servers (#2163 P2): read-only, one row per server chosen for this project, with
 *  where its credentials come from and whether a new session here gets its tools. Enabling,
 *  credentials and checks are edited on the server's own Library page — one editor, no copies. */
function McpServersPanel({ entity }: { entity: ProjectPickerEntity }) {
  const t = useT();
  const read = useRead<ReturnType<typeof serversForProject>>(
    useCallback(() => api.mcpServers(entity.id).then((d) => serversForProject(d.servers, entity.id)), [entity.id]),
    MCP_FAILED,
  );
  const list = read.data ?? [];
  const on = list.filter((s) => s.project.enabled).length;
  return (
    <Panel tone="quiet" className={styles.panel} aria-labelledby="mcp-h">
      <Callsign
        as="h2"
        id="mcp-h"
        title={t("projectSettings.memory.mcpTitle")}
        value={read.data ? t("projectSettings.memory.enabled", { n: String(on) }) : undefined}
      />
      <p className={styles.text}>{t("projectSettings.memory.mcpBody")}</p>
      {read.data === null && read.error ? (
        <ReadFailed
          title={t("projectSettings.memory.mcpFailed")}
          detail={t("projectSettings.memory.mcpFailedDetail", { error: said(t, read.error) })}
          onRetry={read.retry}
          testId="mcp-read-failed"
        />
      ) : read.data === null ? (
        <p className={styles.quiet}>{t("projectSettings.memory.loading")}</p>
      ) : list.length === 0 ? (
        <p className={styles.quiet}>{t("projectSettings.memory.noMcp")}</p>
      ) : (
        <ul className={styles.rows} aria-label={t("projectSettings.memory.mcpLabel", { name: entity.name })}>
          {list.map((s) => {
            const v = projectRowView(s, s.project);
            return (
              <li key={s.id} data-testid={`project-mcp-${s.name}`}>
                <span className={styles.rowMain}>
                  <b>
                    <Plug size={13} aria-hidden="true" />
                    <Link to={mcpServerPath(s.id)} className={styles.rowLink} aria-label={t("projectSettings.memory.openMcp", { name: s.name })}>
                      {s.name}
                    </Link>
                    {v.credential && <span className="nj-stamp">{v.credential}</span>}
                  </b>
                  <span>{v.sub}</span>
                </span>
                <span className={styles.ledWord} data-tone={v.tone}>
                  <Led tone={v.tone} /> {v.words}
                </span>
              </li>
            );
          })}
        </ul>
      )}
      <Link to={MCP_PATH} className={styles.link}>
        {t("projectSettings.memory.manageTools")} <ArrowRight size={13} aria-hidden="true" />
      </Link>
    </Panel>
  );
}

function AutomationsPanel({ entity }: { entity: ProjectPickerEntity }) {
  const t = useT();
  // Count completion replaces the entity object. Only a change of id or adopted folders
  // changes which automations target it.
  const [target, setTarget] = useState(entity);
  if (target.id !== entity.id || JSON.stringify(target.folders) !== JSON.stringify(entity.folders)) {
    setTarget(entity);
  }
  const read = useRead<Automation[]>(
    useCallback(() => api.automations().then((d) => d.automations.filter((a) => targets(a, target))), [target]),
    AUTOMATIONS_FAILED,
  );
  const list = read.data ?? [];
  return (
    <Panel tone="quiet" className={styles.panel} aria-labelledby="automations-h">
      <Callsign
        as="h2"
        id="automations-h"
        title={t("projectSettings.memory.automationsTitle")}
        value={
          read.data
            ? t("projectSettings.memory.targets", { count: list.length, n: String(list.length) })
            : undefined
        }
      />
      <p className={styles.text}>{t("projectSettings.memory.automationsBody")}</p>
      {read.data === null && read.error ? (
        <ReadFailed
          title={t("projectSettings.memory.automationsFailed")}
          detail={t("projectSettings.memory.automationsFailedDetail", { error: said(t, read.error) })}
          onRetry={read.retry}
          testId="automations-read-failed"
        />
      ) : read.data === null ? (
        <p className={styles.quiet}>{t("projectSettings.memory.loading")}</p>
      ) : list.length === 0 ? (
        <p className={styles.quiet}>{t("projectSettings.memory.noAutomations")}</p>
      ) : (
        <ul className={styles.rows} aria-label={t("projectSettings.memory.automationsLabel", { name: entity.name })}>
          {list.map((a) => (
            <li key={a.id}>
              <span className={styles.rowMain}>
                <b className={styles.isSans}>{a.name}</b>
                <span>{actionLine(t, a)}</span>
              </span>
              <span className={styles.ledWord}>
                <StateWord state={a.state} />
              </span>
              <Link to={automationPath(a.id)} className={styles.link} aria-label={t("projectSettings.memory.openAutomation", { name: a.name })}>
                {t("projectSettings.memory.open")} <ArrowRight size={13} aria-hidden="true" />
              </Link>
            </li>
          ))}
        </ul>
      )}
      <Link to={AUTOMATIONS_PATH} className={styles.link}>
        {t("projectSettings.memory.manageAutomations")} <ArrowRight size={13} aria-hidden="true" />
      </Link>
    </Panel>
  );
}
