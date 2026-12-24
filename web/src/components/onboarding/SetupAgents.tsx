/** The setup wizard's Agents step (#1739): every agent the roster and the catalog know, each with
 *  its status, the client a new session of it will use, and its one action, run INLINE with the
 *  Add-agent flow (`AgentSetupFlow`, the same component as Settings → Agents → Add agent).
 *
 *  Status is the shared presenter's (`agentStatus`, #1408), so setup and Settings cannot disagree.
 *  Grouping an API client with its console agent reads the API client's manifest (`api.source`);
 *  nothing here names an engine. */
import { useCallback, useRef, useState } from "react";
import { engineName, type RosterSnapshot } from "../../app/engineRoster";
import type { PluginCatalog } from "../../types/plugins";
import { buildRows, catalogOnly, READY_RANK, savedStatus, versionsOf, type RosterRow, type Status } from "../agents/agentStatus";
import { t } from "../../lib/i18n/runtime";
import { useT } from "../../lib/i18n/useT";
import { pendingOperation } from "../plugins/model";
import { StatusWord } from "../agents/RosterList";
import { AgentSetupFlow } from "../plugins/AgentSetupFlow";
import { ConfirmDialog } from "../templates/ConfirmDialog";
import button from "../ui/actionButton.module.css";
import s from "./SetupAgents.module.css";

type Client = "default" | "available" | "terminal" | "chat";

interface Row {
  id: string;
  name: string;
  sub: string;
  client: Client;
  status: Status;
  /** The inline action: its label and the setup query it opens the flow with. */
  action: { label: string; query: string } | null;
}

type T = (id: string, values?: Record<string, unknown>) => string;

// The words are read in the UI language whenever a row is built; the objects keep their identity.
const NOT_INSTALLED: Status = {
  rank: 6,
  get word() { return t("onboarding.agents.notInstalled"); },
  tone: "idle",
  action: null,
  reason: null,
};

const UNAVAILABLE: Status = {
  rank: 6,
  get word() { return t("onboarding.agents.unavailable"); },
  tone: "idle",
  action: null,
  reason: null,
};

const chip = (client: Client, t: T): string =>
  ({
    default: t("onboarding.agents.chip.default"),
    available: t("onboarding.agents.chip.available"),
    terminal: t("onboarding.agents.chip.terminal"),
    chat: t("onboarding.agents.chip.chat"),
  })[client];

/** The agent a setup query is about: its `plugin`, else its operation's (a row can carry its API
 *  client's operation, #1408 grouping), else the row's own. The embedded flow is locked to it. */
function pluginOf(query: string, catalog: PluginCatalog | null, fallback: string): string {
  const q = new URLSearchParams(query);
  const op = q.get("operation");
  return (
    q.get("plugin") ??
    (op ? catalog?.operations.find((o) => o.id === op)?.plugin_id : undefined) ??
    fallback
  );
}

/** `installed → available` for an installer-managed agent (#1741), as Settings → Agents says it. */
function versionText(id: string, catalog: PluginCatalog | null, t: T): string | null {
  const v = versionsOf(id, catalog);
  if (!v.installed) return null;
  if (!v.available) return v.installed;
  return v.setupOnly
    ? t("onboarding.agents.setupUpdate", { installed: v.installed })
    : `${v.installed} → ${v.available}`;
}

/** The query part of a `setupPath(...)` link, which the flow opens with. */
const queryOf = (to: string) => (to.includes("?") ? to.slice(to.indexOf("?")) : "");

function rowsOf(roster: RosterSnapshot, catalog: PluginCatalog | null, t: T): Row[] {
  const catalogApi = (id: string) =>
    !!catalog?.catalog.some((c) => c.manifest.api?.source === id && c.manifest.identity.id !== id);
  const entry = (id: string) =>
    catalog?.catalog.find((c) => c.manifest.identity.id === id && c.installable !== false);
  const out: Row[] = [];
  const live = roster.engines.filter((e) => e.kind !== "terminal");
  for (const row of buildRows(live, [], catalog) as RosterRow[]) {
    if (row.kind === "problem") continue;
    if (row.kind === "saved") {
      out.push({
        id: row.id,
        name: row.label,
        sub: [versionText(row.id, catalog, t), row.status.reason ?? t("onboarding.agents.saved")].filter(Boolean).join(" · "),
        client: catalogApi(row.id) ? "available" : "terminal",
        status: row.status,
        action: row.status.action
          ? { label: row.status.action.label, query: queryOf(row.status.action.to) }
          : null,
      });
      continue;
    }
    const own = row.modes[0].engine;
    const apiMode = row.modes.find((m) => m.engine.runtime === "api" && m.engine.id !== row.id);
    // The client a new session of this agent uses: its API client when that is ready (#1739). An
    // API client listed on its own (its console agent is not in the roster) is that client.
    const api = own.runtime === "api" ? row.modes[0] : apiMode;
    const client: Client = own.runtime === "chat"
      ? "chat"
      : api
        ? api.status.rank === READY_RANK
          ? "default"
          : "available"
        : catalogApi(row.id)
          ? "available"
          : "terminal";
    // An agent the roster knows but this host lacks, which the catalog can install.
    const installable = !own.present && own.runtime !== "api" && !!entry(row.id);
    const action = row.status.action
      ? { label: row.status.action.label, query: queryOf(row.status.action.to) }
      : installable
        ? { label: t("onboarding.agents.install"), query: `?${new URLSearchParams({ plugin: row.id })}` }
        : null;
    // The built-in chat agent has nothing to install or sign in to here: no row without an action.
    if (own.runtime === "chat" && !action) continue;
    const facts = [row.label, versionText(row.id, catalog, t), own.present ? own.bin : null].filter(Boolean).join(" · ");
    const viaApi = !!apiMode && client === "available";
    const why = viaApi ? apiMode.status.reason : row.status.reason;
    out.push({
      id: row.id,
      name: engineName(row.id),
      // A row that only needs Install says so with its button, not with a reason.
      sub: why && !installable ? `${facts} · ${viaApi ? t("onboarding.agents.apiClient", { reason: why }) : why}` : facts,
      client,
      status: row.status,
      action,
    });
  }
  // Every catalog agent is a row (#1739). One neither live nor saved is Not installed with Install;
  // one the catalog cannot install here is Unavailable with its reason. An API client is grouped
  // with its console agent (its chip says so) unless that agent is nowhere: then it is a row too.
  const shown = new Set(out.map((r) => r.id));
  const installable = new Set(catalogOnly(roster.engines, catalog).map((c) => c.manifest.identity.id));
  const known = new Set([...roster.engines.map((e) => e.id), ...(catalog?.catalog ?? []).map((c) => c.manifest.identity.id)]);
  for (const c of catalog?.catalog ?? []) {
    const id = c.manifest.identity.id;
    if (shown.has(id) || roster.engines.some((e) => e.id === id)) continue;
    const source = c.manifest.api?.source;
    if (source && source !== id && known.has(source)) continue;
    const can = installable.has(id);
    // An install the server still holds (no installation row yet): Setting up · View operation,
    // which reads the operation back by id — never a second Install (#1739 outcomes).
    const running = catalog?.operations.some((o) => o.plugin_id === id && pendingOperation(o));
    const status = running
      ? savedStatus(id, catalog)
      : can
        ? NOT_INSTALLED
        : { ...UNAVAILABLE, reason: c.reason ?? null };
    out.push({
      id,
      name: c.manifest.identity.label,
      sub: t("onboarding.agents.catalogEntry", {
        publisher: c.manifest.identity.publisher,
        version: c.manifest.identity.version,
      }),
      client: source ? "available" : catalogApi(id) ? "available" : "terminal",
      status,
      action: status.action
        ? { label: status.action.label, query: queryOf(status.action.to) }
        : can
          ? { label: t("onboarding.agents.install"), query: `?${new URLSearchParams({ plugin: id })}` }
          : null,
    });
    if (!can && c.reason) out[out.length - 1].sub += ` · ${c.reason}`;
  }
  return out;
}

export function SetupAgents({
  roster,
  catalog,
  catalogError,
  onChanged,
  onSigninLive,
}: {
  roster: RosterSnapshot;
  catalog: PluginCatalog | null;
  /** Why the catalog could not be read, or null. Without it no install is offered. */
  catalogError: string | null;
  /** The flow finished or was closed: re-read the catalog (the roster reloads on enable). */
  onChanged: () => void;
  /** Whether an inline sign-in terminal is live — the wizard confirms before it closes one. */
  onSigninLive?: (live: boolean) => void;
}) {
  const t = useT();
  // Several agents can be open at once. The server runs one operation at a time, so installs
  // queue in the order they were pressed and each flow reports what it is doing.
  const [opens, setOpens] = useState<{ id: string; query: string; plugin: string; install?: boolean }[]>([]);
  const [activity, setActivity] = useState<Record<string, "working" | "queued" | "idle">>({});
  const [closing, setClosing] = useState<string | null>(null);
  // What each flow last reported: a flow that stops working (installed, waiting for sign-in) has
  // changed its row's facts, so the list is read again and the row stops saying "Not installed".
  const lastActivity = useRef<Record<string, string>>({});
  // A live sign-in terminal dies with its flow, and with it the vendor's sign-in: every way of
  // closing the flow from here asks first (the page route's leave guard, embedded).
  const [live, setLive] = useState<string | null>(null);
  const reportLive = useCallback(
    (id: string, value: boolean) => {
      setLive((now) => (value ? id : now === id ? null : now));
      onSigninLive?.(value);
    },
    [onSigninLive],
  );
  if (!roster.loaded) {
    return (
      <p className={s.wait} role="status">
        {roster.status === "failed" ? t("onboarding.agents.listFailed") : t("onboarding.agents.scanning")}
      </p>
    );
  }
  const rows = rowsOf(roster, catalog, t);
  const close = (id: string) => {
    setOpens((list) => list.filter((o) => o.id !== id));
    setActivity((all) => Object.fromEntries(Object.entries(all).filter(([key]) => key !== id)));
    onChanged();
  };
  const holdOf = (id: string) => {
    const at = opens.findIndex((o) => o.id === id);
    return opens.some((o, i) => o.id !== id && (activity[o.id] === "working" || (activity[o.id] === "queued" && i < at)));
  };
  const confirm = closing && (
    <ConfirmDialog
      tag={t("onboarding.leave.tag")}
      title={t("onboarding.leave.title")}
      confirmLabel={t("onboarding.agents.leaveConfirm")}
      cancelLabel={t("onboarding.leave.stay")}
      role="alertdialog"
      onCancel={() => setClosing(null)}
      onConfirm={() => {
        const id = closing;
        setClosing(null);
        close(id);
      }}
    >
      <p>{t("onboarding.agents.leaveBody")}</p>
    </ConfirmDialog>
  );
  return (
    <>
      {catalogError && (
        <p className={s.note} role="alert">
          {t("onboarding.agents.catalogFailed", { error: catalogError })}
        </p>
      )}
      <ul className={s.rows} aria-label={t("onboarding.agents.list")}>
        {rows.map((r) => {
          const open = opens.find((o) => o.id === r.id);
          const expanded = !!open;
          return (
            <li key={r.id} className={s.item} data-agent={r.id}>
              <div className={s.row}>
                <div className={s.who}>
                  <span className={s.name}>{r.name}</span>
                  <span className={`${s.chip} ${r.client === "default" ? s.chipDefault : ""}`}>
                    {chip(r.client, t)}
                  </span>
                  {r.sub && <span className={s.sub}>{r.sub}</span>}
                </div>
                <div className={s.end}>
                  <StatusWord status={r.status} />
                  {/* A catalog that failed to (re)load offers nothing to act on: its rows may be
                      stale, so the statuses stay and the actions wait for a good read. */}
                  {r.action && !expanded && !catalogError && (
                    <button
                      type="button"
                      className={r.status === NOT_INSTALLED ? button.ghost : button.primary}
                      aria-label={t("onboarding.agents.action", { action: r.action.label, name: r.name })}
                      onClick={() => {
                        const query = r.action!.query;
                        const next = { id: r.id, query, plugin: pluginOf(query, catalog, r.id), install: !r.status.action };
                        setOpens((list) => (list.some((o) => o.id === next.id) ? list : [...list, next]));
                      }}
                    >
                      {r.action.label}
                    </button>
                  )}
                </div>
              </div>
              {expanded && (
                <div className={s.flow} role="region" aria-label={t("onboarding.agents.flow", { name: r.name })}>
                  <AgentSetupFlow
                    plugin={open.plugin}
                    query={open.query}
                    autoStart
                    hold={holdOf(r.id)}
                    onActivity={(state) => {
                      const was = lastActivity.current[r.id];
                      lastActivity.current[r.id] = state;
                      setActivity((all) => (all[r.id] === state ? all : { ...all, [r.id]: state }));
                      if (was === "working" && state === "idle") onChanged();
                    }}
                    onDone={() => close(r.id)}
                    onCancel={() => (live === r.id ? setClosing(r.id) : close(r.id))}
                    onSigninLive={(value) => reportLive(r.id, value)}
                  />
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {confirm}
    </>
  );
}
