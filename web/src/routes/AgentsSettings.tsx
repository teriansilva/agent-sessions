/** Settings → AGENTS (#853 P4, #1128): the roster, one agent's own page, and the defaults.
 *
 *  Everything here is read from the manifests — `/api/engines` (the roster store) and
 *  `/api/engines/{id}` (one agent's detail). Nothing names an agent in code. The only things the
 *  operator also manages reviewed agent installations through the separate installer catalog.
 *  Live engine identity still comes exclusively from engineRoster.ts. */
import { AgentMenu, CatalogLine, InstallationSummary } from "../components/plugins/PluginGallery";
import { usePluginCatalog } from "../components/plugins/usePluginCatalog";
import { setupPath } from "../components/plugins/model";
import {
  buildRows,
  catalogOnly,
  engineStatus,
  READY_RANK,
  rowMatches,
  savedStatus,
  type RosterFilter,
} from "../components/agents/agentStatus";
import { CatalogOnly, RosterList, StatusWord } from "../components/agents/RosterList";
import rr from "../components/agents/Roster.module.css";
import { AgentEndpointCard } from "../components/settings/AgentEndpointCard";
import { SessionDefaults } from "../components/agents/SessionDefaults";
import { AgentAccounts } from "../components/agents/AgentAccounts";
import { AgentProviders } from "../components/agents/AgentProviders";
import { UsageAccountHead, UsageWindows } from "../components/agents/UsageWindows";
import { ModelGrades } from "../components/specialists/ModelGrades";
import {
  type CSSProperties,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link, useLocation } from "react-router-dom";
import { useConfig, useConfigRefresh } from "../app/config";
import {
  eligibleFor,
  engineBadge,
  engineColor,
  engineInfo,
  engineLabel,
  markRosterFailed,
  resolveDefault,
  setRoster,
  useEngineRoster,
} from "../app/engineRoster";
import { unavailableDefaultNotice } from "../lib/agentDefaults";
import { stalenessNote, tone, usageCaption } from "../lib/agentUsage";
import { api, ApiError } from "../lib/api";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { useBrand } from "../app/brand";
import type {
  AgentDefaults,
  AgentUsageResponse,
  AgentUsageRow,
  EngineDetail,
  EngineInfo,
} from "../types/api";
import button from "../components/ui/actionButton.module.css";
import styles from "./Settings.module.css";
import a from "./AgentsSettings.module.css";
import { agentPath, settingsPath } from "./settingsTabs";

// ---- budgets (#839) -------------------------------------------------------------------------------

/** What each agent has spent, and the operator's budgets — the state machine that used to live in
 *  "Agents & usage", unchanged, so the roster and an agent's own page share ONE of it.
 *
 *  The pages never probe on render: they show the last answers, each labelled with when it was
 *  taken, and asking again is an explicit button. A settings page that spawns six CLIs when you
 *  open it is a settings page that hangs. */
function useAgentBudgets() {
  const [usage, setUsage] = useState<AgentUsageResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<Said>("");

  useEffect(() => {
    let alive = true;
    api
      .agentUsage()
      .then((d) => alive && setUsage(d))
      .catch(() => {
        /* usage is additive: the agent list still renders without it */
      });
    return () => {
      alive = false;
    };
  }, []);

  const rows = usage?.agents ?? [];
  const byEngine = new Map(rows.map((r) => [r.engine, r]));
  const budgets = usage?.budgets;
  const threshold = budgets?.threshold_pct ?? 90;

  // Saves are **serialized**, not merely sequence-numbered.
  //
  // Every save returns the WHOLE snapshot, so two in flight are last-response-wins: tick the
  // checkbox, type a limit, and whichever PATCH the network answers last decides what the panel
  // shows. A client-side counter cannot fix that, because request-START order is not server
  // SETTLEMENT order — partial PATCHes merge under the server's lock, so the request that
  // started first can settle last and carry the newest authoritative document. Discarding it as
  // "superseded" would throw away the only correct snapshot.
  //
  // One at a time removes the question: each PATCH is sent only after the previous has settled,
  // so the last response IS the newest state, by construction.
  const chain = useRef<Promise<unknown>>(Promise.resolve());

  // The numeric fields are CONTROLLED, with the operator's in-progress text held here and
  // dropped once the server has answered. Uncontrolled inputs cannot be reconciled at all: a
  // rejected save, or an authoritative newer snapshot, would leave the box showing a number the
  // server never accepted, with nothing on screen able to correct it.
  // A field's in-progress text, and who owns it.
  //
  // Three things have to be true at once and none of them can be inferred from the rendered
  // snapshot, because saves queue:
  //
  //  * the box shows what the operator last typed, not what the server last said;
  //  * a blur is compared against the latest value ASKED for, so "change away then back" is not
  //    mistaken for a no-op while the change-away is still in flight;
  //  * when a request settles, it clears only what IT submitted — a stale response must not drag
  //    the box back, and a failed one must not release a field a newer request has claimed.
  //
  // Ownership is a **revision token**, not the value. Matching values are not proof of ownership:
  // queue 80 → 70 → 80 and the first 80's failure sees the newest intent is also 80, releases the
  // third request's claim, and the operator's next choice then compares equal to the stored
  // snapshot — no compensating PATCH, and the queued 80 becomes the durable value. Tokens have no
  // ABA problem by construction.
  const [draft, setDraft] = useState<Record<string, string>>({});
  const fieldValue = (key: string, stored: number) =>
    draft[key] ?? (stored ? String(stored) : "");
  const rev = useRef(0);
  const owner = useRef<Record<string, number>>({});
  const intent = useRef<Record<string, number>>({});
  const intended = (key: string, stored: number) =>
    intent.current[key] ?? stored;

  /** Record that this request now speaks for these fields, and return its token. */
  function claim(values: Record<string, number>): number {
    const token = ++rev.current;
    for (const [k, v] of Object.entries(values)) {
      owner.current[k] = token;
      intent.current[k] = v;
    }
    return token;
  }

  /** Hand the fields back — only those this request still owns.
   *
   *  Success and failure do the same thing here, which is the point: either way this request is
   *  finished speaking for the field, so the box goes back to rendering the server's value and
   *  the next blur is compared against it. Releasing on failure is also what makes a rejected
   *  save retryable with the same number; without it the retry compares equal to the failed
   *  request's own intent and is never sent. */
  function release(token: number, fields: string[]) {
    const mine = fields.filter((k) => owner.current[k] === token);
    if (!mine.length) return;
    for (const k of mine) {
      delete owner.current[k];
      delete intent.current[k];
    }
    setDraft((d) => {
      if (!mine.some((k) => k in d)) return d;
      const out = { ...d };
      for (const k of mine) delete out[k];
      return out;
    });
  }

  /** Discard a field's in-progress TEXT, and nothing else.
   *
   *  Used for input the server would refuse, so nothing is sent for it — which is exactly why
   *  it must not touch `owner`/`intent`: those describe what has been **asked of the server**,
   *  and typing something invalid asks nothing. An earlier version cleared them too, on the
   *  stated assumption that no request could be outstanding. That assumption was wrong — saves
   *  are serialized, so one is frequently still queued — and it lost the claim: submit 80, then
   *  type an invalid 0 before it settles; the box snaps back to the stored 90, but with the 80's
   *  claim erased, accepting that 90 compares equal to the stored snapshot and queues nothing.
   *  The outstanding 80 then lands as the durable value.
   *
   *  Leaving the claim alone makes that case work: the box shows 90, `intended` still reads 80,
   *  so blurring 90 is a real change and a compensating PATCH goes out. */
  const dropDraft = (key: string) =>
    setDraft((d) => {
      if (!(key in d)) return d;
      const out = { ...d };
      delete out[key];
      return out;
    });

  function save(
    patch: Parameters<typeof api.setAgentBudgets>[0],
    /** field → the numeric value THIS request is asking for. */
    values: Record<string, number> = {},
  ): Promise<void> {
    const token = claim(values);
    const fields = Object.keys(values);
    const run = chain.current.then(
      async () => {
        setErr("");
        try {
          setUsage(await api.setAgentBudgets(patch));
        } catch (e) {
          // The server names what it refused and why; showing "failed" instead would leave the
          // operator to guess which field it disliked (#834).
          setErr(e instanceof Error ? e.message : keep("agents.budget.saveFailed"));
        } finally {
          release(token, fields);
        }
      },
      () => undefined,
    );
    chain.current = run;
    return run;
  }

  /** Read the snapshot again — no probe. After the new-session pick changes, the agent's row is
   *  another account's figures (#2331). Behind the chain like every other full-snapshot write. */
  function reload(): Promise<void> {
    const run = chain.current.then(
      async () => {
        try {
          setUsage(await api.agentUsage());
        } catch {
          /* the figures shown stay; the next read corrects them */
        }
      },
      () => undefined,
    );
    chain.current = run;
    return run;
  }

  async function refresh() {
    setErr("");
    setBusy(true);
    // Behind the same chain: a refresh returns a full snapshot too, so it must not overtake a
    // save that has not settled yet.
    const run = chain.current.then(
      async () => {
        try {
          try {
            setUsage(await api.agentUsageRefresh());
          } catch (e) {
            if (!(e instanceof ApiError && e.status === 409)) throw e;
            // A sweep is already running (the background loop, or another tab): its answer is the
            // one asked for. Wait for it, then read what it stored. A failed read while waiting
            // is this refresh's error like any other (Hermes on #2579).
            setUsage(await settledUsage());
          }
        } catch (e) {
          setErr(e instanceof Error ? e.message : keep("agents.budget.refreshFailed"));
        }
      },
      () => undefined,
    );
    chain.current = run;
    try {
      await run;
    } finally {
      setBusy(false);
    }
  }

  return {
    usage,
    byEngine,
    budgets,
    threshold,
    busy,
    err,
    draft,
    setDraft,
    fieldValue,
    dropDraft,
    intended,
    setIntent: (k: string, v: number) => {
      intent.current[k] = v;
    },
    save,
    refresh,
    reload,
    accounts: usage?.accounts ?? {},
  };
}

type Budgets = ReturnType<typeof useAgentBudgets>;

/** How often, and for how long, a Refresh that found a sweep already running re-reads the
 *  snapshot. A sweep asks every agent and account, each probe bounded at 90 s server-side; past
 *  the cap the last read is shown and the next Refresh asks again. */
const SWEEP_POLL_MS = 2_000;
const SWEEP_WAIT_MS = 300_000;

/** The usage snapshot once the running sweep has finished (`refreshing` false), or the last read
 *  when it runs longer than `SWEEP_WAIT_MS`. Reads only; never starts a probe. */
async function settledUsage(): Promise<AgentUsageResponse> {
  const until = Date.now() + SWEEP_WAIT_MS;
  for (;;) {
    await new Promise((r) => setTimeout(r, SWEEP_POLL_MS));
    const snap = await api.agentUsage();
    if (!snap.refreshing || Date.now() >= until) return snap;
  }
}

/** The alert threshold, the notify switch and "Ask the agents" — global, so on Agents › Defaults
 *  (#1408), not repeated on every agent. */
function BudgetBar({ b }: { b: Budgets }) {
  const {
    budgets,
    threshold,
    fieldValue,
    setDraft,
    intended,
    save,
    dropDraft,
    draft,
    refresh,
    busy,
  } = b;
  const t = useT();
  return (
    <>
      {budgets && (
        <div className={styles.budgetBar}>
          <label className={styles.budgetField}>
            {t("agents.budget.alertAt")}
            <input
              type="number"
              min={1}
              max={100}
              value={fieldValue("threshold", threshold)}
              className={styles.budgetPct}
              aria-label={t("agents.budget.thresholdLabel")}
              onChange={(e) => {
                // Read the value BEFORE the updater runs: `currentTarget` is null by the time
                // React invokes a deferred state updater.
                const v = e.currentTarget.value;
                setDraft((d) => ({ ...d, threshold: v }));
              }}
              onBlur={(e) => {
                const text = e.currentTarget.value;
                const v = Math.round(Number(text));
                if (
                  Number.isFinite(v) &&
                  v >= 1 &&
                  v <= 100 &&
                  v !== intended("threshold", threshold)
                ) {
                  void save({ threshold_pct: v }, { threshold: v });
                } else {
                  // Not a value the server would take — snap back rather than leave the box
                  // showing a number that was never persisted.
                  dropDraft("threshold");
                }
              }}
            />
            %
          </label>
          <label className={styles.budgetToggle}>
            <input
              type="checkbox"
              // Same pending-intent rule as the numeric fields, and for the same reason: saves
              // queue, so a checkbox controlled purely by the server snapshot still shows the
              // OLD value while a PATCH is in flight. Two quick clicks then both computed
              // `!oldValue` and enqueued the same write twice — the second toggle was silently
              // lost. The draft holds what the operator has actually asked for.
              checked={
                draft.notify !== undefined
                  ? draft.notify === "1"
                  : budgets.notify
              }
              onChange={(e) => {
                const next = e.currentTarget.checked;
                // The draft carries the pending intent for the checkbox exactly as it does for
                // the numeric fields, so two quick clicks send off-then-on rather than the same
                // write twice. `save` claims the field, so the settling request releases it.
                setDraft((d) => ({ ...d, notify: next ? "1" : "0" }));
                void save({ notify: next }, { notify: next ? 1 : 0 });
              }}
            />
            {t("agents.budget.notify")}
          </label>
          <button
            type="button"
            className={styles.budgetRefresh}
            onClick={() => void refresh()}
            disabled={busy}
          >
            {busy ? t("agents.budget.asking") : t("agents.budget.ask")}
          </button>
        </div>
      )}
      <BudgetError b={b} />
    </>
  );
}

/** The error line of the last budget save or refresh — the server names what it refused. */
function BudgetError({ b }: { b: Budgets }) {
  const t = useT();
  return b.err ? (
    <p className={styles.budgetError} role="alert">
      {said(t, b.err)}
    </p>
  ) : null;
}

/** One engine's meter from the shared budget state, or nothing when there is no usage row. */
function EngineMeter({ b, e }: { b: Budgets; e: EngineInfo }) {
  const row = b.byEngine.get(e.id);
  if (!row) return null;
  return (
    <AgentUsageMeter
      row={row}
      threshold={b.threshold}
      present={e.present}
      onSave={b.save}
      fieldValue={b.fieldValue}
      setDraft={b.setDraft}
      dropDraft={b.dropDraft}
      intended={b.intended}
      setIntent={b.setIntent}
    />
  );
}

/** One agent's meter + whichever inputs its source actually needs.
 *
 *  A `plan` agent gets no inputs at all — it reports a real quota against a real plan, and
 *  offering a "limit" box there would invite the operator to configure a number the agent
 *  already knows better. */
function AgentUsageMeter({
  row,
  threshold,
  present,
  onSave,
  fieldValue,
  setDraft,
  dropDraft,
  intended,
  setIntent,
}: {
  row: AgentUsageRow;
  threshold: number;
  /** Whether a binary was found on PATH — NOT whether there is usage to show. */
  present: boolean;
  onSave: (
    p: {
      engines: Record<string, { limit_tokens?: number; manual_used?: number }>;
    },
    values: Record<string, number>,
  ) => void;
  fieldValue: (key: string, stored: number) => string;
  setDraft: Dispatch<SetStateAction<Record<string, string>>>;
  /** Discard this field's in-progress text — never its outstanding claim. */
  dropDraft: (key: string) => void;
  /** The value this field was most recently asked to be — not what the snapshot renders. */
  intended: (key: string, stored: number) => number;
  setIntent: (key: string, value: number) => void;
}) {
  const t = useT();
  const pct = row.used_pct;
  const level = tone(pct, threshold);
  const note = stalenessNote(row);
  const width = pct === null ? 0 : Math.max(0, Math.min(100, pct));

  return (
    <div className={styles.usage}>
      <div className={styles.usageRow}>
        <div
          className={`${styles.meter} ${styles[`meter_${level}`]}`}
          role="meter"
          aria-valuenow={pct ?? undefined}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label={t("agents.meter.usage", { engine: row.engine })}
        >
          <span className={styles.meterFill} style={{ width: `${width}%` }} />
        </div>
        <span className={`${styles.usagePct} ${styles[`pct_${level}`]}`}>
          {pct === null ? "—" : `${Math.round(pct)}%`}
        </span>
        <span className={styles.usageSource}>{row.source}</span>
      </div>
      <p className={styles.usageCaption}>
        {/* "codex · not found · 21% of its weekly plan" reads as a contradiction without this.
            Both halves are true: the rollouts on this host record real usage, and the binary
            isn't installed any more. Say which one the number came from. */}
        {!present && pct !== null && row.source !== "manual" && (
          <span className={styles.usageStale}>{t("agents.meter.storedHistory")} · </span>
        )}
        {usageCaption(row)}
        {note && <span className={styles.usageStale}> · {note}</span>}
      </p>
      {row.source !== "plan" && (
        <div className={styles.usageInputs}>
          <label className={styles.budgetField}>
            {t("agents.meter.limit")}
            <input
              type="number"
              min={0}
              step={1000}
              value={fieldValue(`${row.engine}:limit_tokens`, row.limit_tokens)}
              placeholder={t("agents.meter.tokens")}
              className={styles.budgetTokens}
              aria-label={t("agents.meter.limitLabel", { engine: row.engine })}
              onChange={(e) => {
                const v = e.currentTarget.value;
                setDraft((d) => ({ ...d, [`${row.engine}:limit_tokens`]: v }));
              }}
              onBlur={(e) => {
                const text = e.currentTarget.value;
                const v = Math.round(Number(text) || 0);
                if (
                  v !==
                    intended(`${row.engine}:limit_tokens`, row.limit_tokens) &&
                  v >= 0
                ) {
                  setIntent(`${row.engine}:limit_tokens`, v);
                  onSave(
                    { engines: { [row.engine]: { limit_tokens: v } } },
                    { [`${row.engine}:limit_tokens`]: v },
                  );
                } else {
                  dropDraft(`${row.engine}:limit_tokens`);
                }
              }}
            />
          </label>
          {row.source !== "tokens" && (
            <label className={styles.budgetField}>
              {t("agents.meter.used")}
              <input
                type="number"
                min={0}
                step={1000}
                value={fieldValue(`${row.engine}:manual_used`, row.manual_used)}
                placeholder={t("agents.meter.tokens")}
                className={styles.budgetTokens}
                aria-label={t("agents.meter.usedLabel", { engine: row.engine })}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  setDraft((d) => ({ ...d, [`${row.engine}:manual_used`]: v }));
                }}
                onBlur={(e) => {
                  const text = e.currentTarget.value;
                  const v = Math.round(Number(text) || 0);
                  if (
                    v !==
                      intended(`${row.engine}:manual_used`, row.manual_used) &&
                    v >= 0
                  ) {
                    setIntent(`${row.engine}:manual_used`, v);
                    onSave(
                      { engines: { [row.engine]: { manual_used: v } } },
                      { [`${row.engine}:manual_used`]: v },
                    );
                  } else {
                    dropDraft(`${row.engine}:manual_used`);
                  }
                }}
              />
            </label>
          )}
        </div>
      )}
    </div>
  );
}

/** Ask the server for the roster again, now. Same rules as the provider's load: a failure keeps
 *  the last good roster (and marks it failed, so the page can say so); it never empties it. */
function refreshRoster(): Promise<void> {
  return Promise.resolve()
    .then(() => api.engines())
    .then((d) => setRoster(d.engines, d.problems ?? [], d.families ?? []))
    .catch(() => markRosterFailed());
}

// ---- shared bits -----------------------------------------------------------------------------------

/** `pty` is the one runtime this build has, and to an operator it is a terminal. */
function runtimeLabel(runtime: string, t: T): string {
  return runtime === "pty" ? t("agents.detail.runtimeTerminal") : runtime;
}

type T = (id: string, values?: Record<string, unknown>) => string;

/** The engine's accent as the `--eng` custom property its badge and rule read. */
const accent = (id: string) => ({ "--eng": engineColor(id) }) as CSSProperties;

// ---- /settings/agents — the roster (#1408) -----------------------------------------------------------

/** The filters in order; the keys are the filter values, which are data. */
const FILTERS = Object.keys({ All: 0, Ready: 0, "Needs attention": 0 } satisfies Record<RosterFilter, 0>) as RosterFilter[];

const filterLabel = (f: RosterFilter, t: T) =>
  f === "All"
    ? t("agents.roster.filter.all")
    : f === "Ready"
      ? t("agents.roster.filter.ready")
      : t("agents.roster.filter.needsAttention");

/** One compact list: a row per CLI, its status, its modes, at most one action. The status of
 *  rows, chips, counts and filters is the one `agentStatus` presenter's. */
export function AgentsRoster() {
  const t = useT();
  const roster = useEngineRoster();
  const catalog = usePluginCatalog();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<RosterFilter>("All");
  const location = useLocation();
  const b = useAgentBudgets();
  const [retrying, setRetrying] = useState(false);

  // Ask again on arrival: the roster provider loaded once at app start, and this is the page an
  // operator opens right after installing an agent. A failure keeps the list already shown.
  useEffect(() => {
    void refreshRoster();
  }, []);

  const retry = async () => {
    setRetrying(true);
    await refreshRoster();
    setRetrying(false);
  };

  const { engines, problems } = roster;
  const rows = buildRows(engines, problems, catalog.data);
  const visible = rows.filter((row) => rowMatches(row, query, filter));
  const ready = rows.filter((row) => row.status.rank === READY_RANK).length;
  const counts: Record<RosterFilter, number> = {
    All: rows.length,
    Ready: ready,
    "Needs attention": rows.length - ready,
  };

  return (
    <section className={`${styles.section} ${a.wide}`} aria-labelledby="agents-h">
      <div className={rr.head}>
        <div>
          <h2 id="agents-h">{t("agents.roster.title")}</h2>
          <p className={a.summary} data-testid="roster-summary">
            {rich(t("agents.roster.summary", protect({ ready: String(ready), attention: String(rows.length - ready) })), [
              (x) => <b>{x}</b>,
              (x) => <b>{x}</b>,
            ])}
          </p>
        </div>
        <div className={rr.headActions}>
          <Link to={settingsPath("agents-defaults")} state={location.state} className={a.headLink}>
            {t("agents.roster.defaultsLink")}
          </Link>
          <Link className={button.primary} to={setupPath()}>
            {t("agents.roster.add")}
          </Link>
        </div>
      </div>

      <div className={rr.tools}>
        <input
          className={rr.search}
          type="search"
          aria-label={t("agents.roster.search")}
          placeholder={t("agents.roster.search")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <div className={rr.seg} role="group" aria-label={t("agents.roster.filters")}>
          {FILTERS.map((f) => (
            <button key={f} type="button" aria-pressed={filter === f} onClick={() => setFilter(f)}>
              {filterLabel(f, t)}
              <em aria-hidden="true">{counts[f]}</em>
            </button>
          ))}
        </div>
      </div>

      {roster.status === "failed" && (
        <div className={a.stale} role="alert">
          <span>
            {roster.loaded ? t("agents.roster.refreshFailed") : t("agents.roster.loadFailed")}
          </span>
          <button type="button" className={button.ghost} onClick={() => void retry()} disabled={retrying}>
            {retrying ? t("agents.roster.retrying") : t("agents.common.retry")}
          </button>
        </div>
      )}
      {!roster.loaded && roster.status === "loading" && (
        <p className={styles.hint} role="status">
          {t("agents.common.loadingAgents")}
        </p>
      )}
      {roster.loaded && engines.length === 0 && problems.length === 0 && (
        <div className={a.empty} role="status">
          <b>{t("agents.roster.empty.title")}</b>
          {t("agents.roster.empty.body")}
        </div>
      )}

      {visible.length > 0 && (
        <RosterList
          rows={visible}
          usage={b.byEngine}
          data={catalog.data}
          onChanged={() => void catalog.load()}
        />
      )}
      {visible.length === 0 && rows.length > 0 && (
        <p role="status" className={`${rr.list} ${rr.empty}`}>
          {filter === "Needs attention" && !query ? t("agents.roster.noneNeedAttention") : t("agents.roster.noMatch")}{" "}
          <button
            type="button"
            className={button.ghost}
            onClick={() => {
              setFilter("All");
              setQuery("");
            }}
          >
            {t("agents.roster.showAll")}
          </button>
        </p>
      )}
      <CatalogOnly entries={catalogOnly(engines, catalog.data)} />
      <CatalogLine catalog={catalog} />
    </section>
  );
}

// ---- /settings/agents/:id — one agent's own page -------------------------------------------------------

function Kv({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className={a.kv}>
      {rows.map(([k, v]) => (
        <div key={k} className={a.kvRow}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** How the binary was found, in words. */
function provenanceNote(d: EngineDetail, t: T, product: string): string {
  const p = d.provenance;
  const via =
    p.via === "env"
      ? d.binary?.env_var
        ? t("agents.detail.via.env", { name: d.binary.env_var })
        : t("agents.detail.via.envOverride")
      : p.via === "search_paths"
        ? t("agents.detail.via.searchPaths", { paths: d.binary?.search_paths.join(", ") ?? "" })
        : p.via === "install"
          ? t("agents.detail.via.install", { product })
          : p.state === "absent"
            ? t("agents.detail.via.absent")
            : "";
  return [via, p.note].filter(Boolean).join(" — ");
}

type DetailState =
  | { for: string; kind: "ok"; d: EngineDetail }
  | { for: string; kind: "missing" }
  | { for: string; kind: "failed" };

/** The Accounts section, present only when the server lists this agent's pool (#1820). */
function AccountsSection({
  engine,
  label,
  usage,
  threshold,
  onChanged,
}: {
  engine: string;
  label: string;
  usage?: AgentUsageRow[];
  threshold: number;
  onChanged: () => void;
}) {
  const t = useT();
  const [listed, setListed] = useState(false);
  useEffect(() => {
    let alive = true;
    api
      .agentAccounts()
      .then((r) => alive && setListed(!!r.agents?.some((x) => x.engine === engine)))
      .catch(() => alive && setListed(false));
    return () => {
      alive = false;
    };
  }, [engine]);
  if (!listed) return null;
  return (
    <section className={`${styles.section} ${a.wide}`} aria-labelledby="agent-accounts-h">
      <h2 id="agent-accounts-h">{t("agents.detail.accounts")}</h2>
      <AgentAccounts
        engine={engine}
        label={label}
        usage={usage}
        threshold={threshold}
        onChanged={onChanged}
      />
    </section>
  );
}

export function AgentDetail({ id }: { id: string }) {
  const t = useT();
  const product = useBrand().name;
  useEngineRoster();
  const catalog = usePluginCatalog();
  const location = useLocation();
  const b = useAgentBudgets();
  const [state, setState] = useState<DetailState | null>(null);
  const [nonce, setNonce] = useState(0);

  useEffect(() => {
    let alive = true;
    api
      .engineDetail(id)
      .then((d) => alive && setState({ for: id, kind: "ok", d }))
      .catch((e: unknown) => {
        if (!alive) return;
        setState(
          e instanceof ApiError && e.status === 404
            ? { for: id, kind: "missing" }
            : { for: id, kind: "failed" },
        );
      });
    return () => {
      alive = false;
    };
  }, [id, nonce]);

  const cur = state?.for === id ? state : null;
  const roster = settingsPath("agents");
  const saved = catalog.data?.plugins.find(p => p.id === id);
  const savedManifest = saved?.generations?.find(g => g.id === (saved.candidate ?? saved.active))?.review.entry.manifest
    ?? catalog.data?.catalog.find(c => c.manifest.identity.id === id)?.manifest;
  const refreshDetails = async () => { await catalog.load(); setNonce(n => n + 1); };
  const label = savedManifest?.identity.label ?? engineLabel(id);
  // Installation, the same in every state: one line, evidence behind a disclosure (#1408).
  const installation = (fallback: ReactNode) => (
    <section className={`${styles.section} ${a.wide}`} aria-labelledby="agent-install-h">
      <h2 id="agent-install-h">{t("agents.detail.installation")}</h2>
      <InstallationSummary id={id} data={catalog.data} error={catalog.error} fallback={fallback} />
    </section>
  );

  if (!cur) {
    return (
      <section className={`${styles.section} ${a.wide}`} aria-busy="true">
        <p className={styles.hint} role="status">
          {t("agents.detail.loading")}
        </p>
      </section>
    );
  }
  if (cur.kind === "missing") {
    const st = saved ? savedStatus(id, catalog.data) : null;
    return (
      <div className={a.detail}>
        <section className={`${styles.section} ${a.wide}`} aria-labelledby="agent-missing-h">
          <div className={a.head}>
            <h2 id="agent-missing-h">{savedManifest?.identity.label ?? t("agents.detail.missing.title")}</h2>
            {saved && (
              <div className={rr.heroActions}>
                {st?.action && <Link className={button.primary} to={st.action.to}>{st.action.label}</Link>}
                <AgentMenu key={id} id={id} label={label} data={catalog.data} onChange={refreshDetails} />
              </div>
            )}
          </div>
          {st && <p className={rr.heroMeta}><StatusWord status={st} /></p>}
          <p className={styles.hint}>
            {saved ? t("agents.detail.missing.saved")
              : rich(t("agents.detail.missing.none", protect({ id })), [(x) => <code>{x}</code>])}
          </p>
          <Link to={roster} state={location.state} className={button.ghost}>
            {t("agents.common.allAgents")}
          </Link>
        </section>
        {(saved || savedManifest) && installation(t("agents.detail.noManaged"))}
      </div>
    );
  }
  if (cur.kind === "failed") {
    return (
      <div className={a.detail}>
        <section className={`${styles.section} ${a.wide}`} aria-labelledby="agent-failed-h">
          <div className={a.head}>
            <h2 id="agent-failed-h">{engineLabel(id)}</h2>
            <AgentMenu key={id} id={id} label={label} data={catalog.data} onChange={refreshDetails} />
          </div>
          <div className={a.stale} role="alert">
            <span>{t("agents.detail.loadFailed")}</span>
            <button type="button" className={button.ghost} onClick={() => setNonce((n) => n + 1)}>
              {t("agents.common.retry")}
            </button>
          </div>
        </section>
        {installation(t("agents.detail.noManaged"))}
      </div>
    );
  }

  const d = cur.d;
  const info = engineInfo(id);
  const st = info ? engineStatus(info, catalog.data) : savedStatus(id, catalog.data);
  const usage = b.byEngine.get(id);
  const caps = Object.entries(d.capabilities);
  const source = info?.api?.source ?? null;
  const modelsList = d.models.length ? (
    <ul className={a.models}>
      {d.models.map((m) => (
        <li key={m.id}>
          <b>{m.id}</b>
          {m.context_window != null && (
            <small>{t("agents.detail.models.context", { tokens: m.context_window.toLocaleString() })}</small>
          )}
          {m.aliases.length > 0 && <small>{t("agents.detail.models.aka", { aliases: m.aliases.join(", ") })}</small>}
        </li>
      ))}
    </ul>
  ) : (
    <div className={a.empty}>
      <b>{t("agents.detail.models.none")}</b>
      {d.runtime === "api"
        ? t("agents.detail.models.fromSource", { label: d.label })
        : d.model_select?.configured_elsewhere
          ? d.providers
            ? t("agents.detail.models.elsewhereProviders", { label: d.label })
            : t("agents.detail.models.elsewhere", { label: d.label })
          : t("agents.detail.models.noneListed", { label: d.label })}
    </div>
  );

  return (
    <div className={a.detail} style={accent(id)}>
      <section className={`${styles.section} ${a.wide} ${a.hero}`}>
        <div className={a.head}>
          <div className={a.ctop}>
            <span className={a.badge} aria-hidden="true">
              {engineBadge(id)}
            </span>
            <div className={a.name}>
              <h2 className={a.heroTitle}>{d.label}</h2>
              <span>{d.id}</span>
            </div>
          </div>
          <div className={rr.heroActions}>
            {st.action && (
              <Link className={button.primary} to={st.action.to}>
                {st.action.label}
              </Link>
            )}
            <AgentMenu key={id} id={id} label={d.label} data={catalog.data} onChange={refreshDetails} />
          </div>
        </div>
        <p className={rr.heroMeta}>
          <StatusWord status={st} />
          <span aria-hidden="true">·</span>
          {d.runtime === "api" && source ? (
            // No binary of its own (#1311): it drives an installed console agent.
            <span data-testid="api-client-status">
              {rich(t("agents.detail.head.apiClient", protect({ source: engineLabel(source) })), [
                (x) => (
                  <Link to={agentPath(source)} state={location.state}>
                    {x}
                  </Link>
                ),
              ])}
            </span>
          ) : d.runtime === "chat" ? (
            <span>{t("agents.detail.head.apiAgent", { product })}</span>
          ) : d.kind !== "agent" ? (
            <span>{t("agents.detail.head.plainTerminal")}</span>
          ) : d.provenance.path ? (
            <code>{d.provenance.path}</code>
          ) : (
            <span>{t("agents.detail.head.notFound", { product })}</span>
          )}
        </p>
        {st.reason && st.rank < READY_RANK && <p className={styles.hint}>{st.reason}</p>}
      </section>

      {d.runtime === "api" && (
        // What a new session of this API client starts with (#1407), first after the header.
        <section className={`${styles.section} ${a.wide}`} aria-labelledby="agent-new-sessions-h">
          <h2 id="agent-new-sessions-h">{t("agents.detail.newSessions")}</h2>
          <SessionDefaults
            key={d.id}
            engine={d.id}
            label={d.label}
            source={source ? engineLabel(source) : d.label}
          />
        </section>
      )}

      {d.runtime === "chat" && (
        // An API agent (#1209): where its conversations go.
        <section className={`${styles.section} ${a.wide}`} aria-label={t("agents.detail.endpoint")}>
          <AgentEndpointCard engine={d.id} readOnly={!!saved?.active} />
        </section>
      )}

      <section className={`${styles.section} ${a.wide}`} aria-labelledby="agent-usage-h">
        <div className={styles.sectionHead}>
          <h2 id="agent-usage-h">{t("agents.detail.usage.title")}</h2>
          {d.kind === "agent" && (
            // Asks every agent and every account now (the background sweep's 15 min otherwise);
            // the Accounts rows below are from the same snapshot, so they follow.
            <button
              type="button"
              className={button.ghost}
              onClick={() => void b.refresh()}
              disabled={b.busy}
            >
              {b.busy ? t("agents.detail.usage.refreshing") : t("agents.detail.usage.refresh")}
            </button>
          )}
        </div>
        {usage && info ? (
          <>
            {/* Whose quota (#2331): the account new sessions start on, every window it has. */}
            <UsageAccountHead row={usage} pooled={(b.accounts[id]?.length ?? 0) > 1} />
            {usage.source === "plan" ? (
              <UsageWindows row={usage} threshold={b.threshold} />
            ) : (
              <EngineMeter b={b} e={info} />
            )}
            {usage.source === "plan" && (
              <p className={styles.hint}>
                {t("agents.detail.usage.plan")}
                {(b.accounts[id]?.length ?? 0) > 1 ? ` ${t("agents.detail.usage.pooled")}` : ""}
              </p>
            )}
          </>
        ) : (
          <p className={styles.hint}>
            {d.kind === "agent" ? t("agents.detail.usage.none") : t("agents.detail.usage.nothing")}
          </p>
        )}
        <BudgetError b={b} />
      </section>

      {d.kind === "agent" && d.runtime === "pty" && d.providers && (
        // #2591: the agent's own provider configuration — keys, sign-ins and its default model.
        <section className={`${styles.section} ${a.wide}`} aria-labelledby="agent-providers-h" id="providers">
          <AgentProviders key={d.id} engine={d.id} label={d.label} />
        </section>
      )}

      {d.kind === "agent" && d.runtime === "pty" && (
        // Several logins of this agent (#1820). Renders nothing until the agent is proven to hold
        // them (its manifest names an account kind), so the heading lives inside the section.
        <AccountsSection
          engine={d.id}
          label={d.label}
          usage={b.accounts[d.id]}
          threshold={b.threshold}
          onChanged={() => void b.reload()}
        />
      )}

      {d.model_select?.supported && (
        <section className={`${styles.section} ${a.wide}`} aria-labelledby="agent-models-h">
          <h2 id="agent-models-h">{t("agents.detail.models.title")}</h2>
          {modelsList}
          <AddedModels
            engine={d.id}
            ids={d.model_select.offered.filter((m) => m.source === "operator").map((m) => m.id)}
            onSaved={() => {
              setNonce((n) => n + 1);
              void refreshRoster();
            }}
          />
        </section>
      )}

      {/* #1693: which grade each model is — a specialist's grade derives from it. */}
      {d.kind === "agent" && (
        <section className={`${styles.section} ${a.wide}`} aria-labelledby="agent-grades-h">
          <h2 id="agent-grades-h">{t("agents.detail.grades")}</h2>
          <ModelGrades engine={d} />
        </section>
      )}

      {installation(
        d.runtime === "api"
          ? t("agents.detail.install.api", { product })
          : d.runtime === "chat"
            ? t("agents.detail.install.chat", { product })
            : d.provenance.path
              ? t("agents.detail.install.found", { product })
              : t("agents.detail.install.none", { product }),
      )}

      <section className={`${styles.section} ${a.wide}`}>
        <details className={rr.disclosure} data-testid="technical-details">
          <summary className={rr.techSummary}>
            {t("agents.detail.tech.title")}{" "}
            <small>{d.model_select?.supported ? t("agents.detail.tech.parts") : t("agents.detail.tech.partsModels")}</small>
          </summary>
          <div className={a.cols}>
            <section aria-labelledby="agent-identity-h">
              <h3 id="agent-identity-h">{t("agents.detail.tech.identity")}</h3>
              <Kv
                rows={[
                  [t("agents.detail.tech.id"), d.id],
                  [t("agents.detail.tech.label"), d.label],
                  [t("agents.detail.tech.publisher"), d.publisher],
                  ...(d.version ? [[t("agents.detail.tech.version"), d.version] as [string, string]] : []),
                  [t("agents.detail.tech.contract"), String(d.contract)],
                  [t("agents.detail.tech.kind"), d.kind],
                  [t("agents.detail.tech.runtime"), runtimeLabel(d.runtime, t)],
                  [
                    t("agents.detail.tech.source"),
                    <>
                      {d.source}
                      {d.source === "in-tree" && <small>{t("agents.detail.tech.shipped", { product })}</small>}
                    </>,
                  ],
                ]}
              />
            </section>
            <section aria-labelledby="agent-binary-h">
              <h3 id="agent-binary-h">{t("agents.detail.tech.binaryTitle")}</h3>
              {d.binary ? (
                <Kv
                  rows={[
                    [t("agents.detail.tech.resolvedPath"), d.provenance.path ?? t("agents.detail.tech.notFound")],
                    [
                      t("agents.detail.tech.state"),
                      <>
                        {d.provenance.state}
                        {provenanceNote(d, t, product) && <small>{provenanceNote(d, t, product)}</small>}
                      </>,
                    ],
                    [t("agents.detail.tech.binary"), d.binary.name],
                    [t("agents.detail.tech.envOverride"), d.binary.env_var ?? t("agents.detail.tech.none")],
                    [
                      t("agents.detail.tech.searchPaths"),
                      d.binary.search_paths.length ? d.binary.search_paths.join(", ") : t("agents.detail.tech.noneDeclared"),
                    ],
                  ]}
                />
              ) : (
                <div className={a.empty}>
                  <b>{t("agents.detail.tech.noBinary")}</b>
                  {d.runtime === "api" && source
                    ? t("agents.detail.tech.drives", { source: engineLabel(source) })
                    : d.endpoint
                      ? t("agents.detail.tech.endpointKind", { product, kind: d.endpoint.kind })
                      : t("agents.detail.tech.endpoint", { product })}
                </div>
              )}
            </section>
            <section aria-labelledby="agent-store-h">
              <h3 id="agent-store-h">{t("agents.detail.tech.store")}</h3>
              {d.store ? (
                <Kv
                  rows={[
                    [t("agents.detail.tech.path"), d.store.root],
                    ...(d.store.resolved && d.store.resolved !== d.store.root
                      ? [[t("agents.detail.tech.resolved"), d.store.resolved] as [string, string]]
                      : []),
                    [t("agents.detail.tech.layout"), d.store.layout],
                    [
                      t("agents.detail.tech.access"),
                      d.store.read_only ? t("agents.detail.tech.readOnly") : t("agents.detail.tech.readWrite"),
                    ],
                  ]}
                />
              ) : (
                <div className={a.empty}>
                  <b>{t("agents.detail.tech.noStore")}</b>
                  {t("agents.detail.tech.noStoreBody", { product })}
                </div>
              )}
            </section>
            <section aria-labelledby="agent-kinds-h">
              <h3 id="agent-kinds-h">{t("agents.detail.tech.kinds")}</h3>
              <Kv
                rows={[
                  ...(d.launch
                    ? ([
                        [t("agents.detail.tech.resume"), d.launch.resume],
                        [t("agents.detail.tech.new"), d.launch.new ?? t("agents.detail.tech.notDeclared")],
                        ...(d.launch.admission
                          ? [[t("agents.detail.tech.admission"), d.launch.admission] as [string, string]]
                          : []),
                      ] as [string, string][])
                    : ([[t("agents.detail.tech.launch"), t("agents.detail.tech.noLaunch")]] as [string, string][])),
                  [
                    t("agents.detail.tech.transcript"),
                    `${d.transcript.kind ?? t("agents.detail.tech.none")}${d.transcript.strict ? ` · ${t("agents.detail.tech.strict")}` : ""}`,
                  ],
                  [t("agents.detail.tech.usage"), `${d.usage.source}${d.usage.kind ? ` · ${d.usage.kind}` : ""}`],
                ]}
              />
            </section>
            <section aria-labelledby="agent-caps-h">
              <h3 id="agent-caps-h">{t("agents.detail.tech.capabilities")}</h3>
              <ul className={a.caps}>
                {caps.map(([k, on]) => (
                  <li key={k} className={`${a.cap} ${on ? "" : a.capOff}`}>
                    <span>{k}</span>
                    <span className={on ? a.on : a.off}>{on ? t("agents.common.on") : t("agents.common.off")}</span>
                  </li>
                ))}
              </ul>
            </section>
            {!d.model_select?.supported && (
              <section aria-labelledby="agent-models-h">
                <h3 id="agent-models-h">{t("agents.detail.models.title")}</h3>
                {modelsList}
              </section>
            )}
          </div>
        </details>
      </section>
    </div>
  );
}

/** The launch grammar (#1189), mirrored for an immediate hint. The server's check is the gate. */
const MODEL_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$/;
const ADDED_MODELS_MAX = 16;

/** Operator-added model ids for one engine (#1189): vendor churn without a release. Each save
 *  sends the engine's WHOLE list (the server replaces it), and a removed id stops being offered —
 *  a session form still holding it is refused at launch, never switched to `default`.
 *
 *  Because a save replaces the list, the list it is built from must be the one the LAST save
 *  stored, not the `ids` prop: the detail refetch a save triggers lands later, so an add then a
 *  remove built from the prop would erase the id just added. After our first save the list is
 *  local and authoritative (the save's answer, or what we sent when the answer carries no list),
 *  and edits are serialised — every control is disabled while a save is in flight. */
function AddedModels({
  engine,
  ids,
  onSaved,
}: {
  engine: string;
  ids: string[];
  onSaved: () => void;
}) {
  const t = useT();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<Said | null>(null);
  const [busy, setBusy] = useState(false);
  // What our last successful save stored; `null` until then (the prop is all we know).
  const [stored, setStored] = useState<string[] | null>(null);
  const list = stored ?? ids;

  const save = async (next: string[]) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api.setAgentDefaults({ models: { [engine]: next } });
      const got = res?.agent_defaults?.models?.[engine];
      setStored(Array.isArray(got) ? got : next);
      setDraft("");
      onSaved();
    } catch (e) {
      setError(e instanceof ApiError && e.message ? e.message : keep("agents.models.saveFailed"));
    } finally {
      setBusy(false);
    }
  };

  const add = () => {
    const id = draft.trim();
    if (!MODEL_ID_RE.test(id) || id.toLowerCase() === "default") {
      setError(keep("agents.models.invalidId"));
      return;
    }
    if (list.includes(id)) {
      setError(keep("agents.models.duplicate", { id }));
      return;
    }
    void save([...list, id]);
  };

  return (
    <div className={a.addedModels} data-testid="added-models">
      <h3 className={a.subhead}>{t("agents.models.addedTitle")}</h3>
      {list.length ? (
        <ul className={a.models}>
          {list.map((id) => (
            <li key={id}>
              <b>{id}</b>
              <button
                type="button"
                className={button.ghost}
                disabled={busy}
                aria-label={t("agents.models.removeLabel", { id })}
                onClick={() => void save(list.filter((x) => x !== id))}
              >
                {t("agents.common.remove")}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.hint}>{t("agents.models.none")}</p>
      )}
      {list.length < ADDED_MODELS_MAX && (
        <form
          className={a.addModelRow}
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <input
            type="text"
            aria-label={t("agents.models.inputLabel")}
            placeholder={t("agents.models.inputPlaceholder")}
            value={draft}
            maxLength={96}
            disabled={busy}
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            onChange={(e) => setDraft(e.target.value)}
          />
          <button type="submit" className={button.ghost} disabled={busy || !draft.trim()}>
            {t("agents.models.add")}
          </button>
        </form>
      )}
      {error && (
        <p className={styles.hint} role="alert" data-testid="added-models-error">
          {said(t, error)}
        </p>
      )}
    </div>
  );
}

// ---- /settings/agents/defaults ---------------------------------------------------------------------

export function AgentDefaultsPage() {
  // The global usage alert (threshold, notify, "Ask the agents") lives here since #1408: it is a
  // default, not a property of any one agent. Each agent's own limit stays on its page.
  const t = useT();
  const product = useBrand().name;
  const b = useAgentBudgets();
  const config = useConfig();
  const refreshConfig = useConfigRefresh();
  const location = useLocation();
  const roster = useEngineRoster();
  // What a save of ours returned, shown until the config refresh it triggered lands — keyed on the
  // config OBJECT it was saved against, so it can never outlive that refresh (Hermes on #1163).
  const [saved, setSaved] = useState<{ d: AgentDefaults; cfg: typeof config }>();
  // The config as of the LATEST commit, read when a save's answer arrives (Hermes on #1163): an
  // earlier save's refresh can land while this POST is in flight, and binding the answer to the
  // config the POST started from would let that older refresh hide it. ConfigProvider applies
  // only the newest issued read, so once our own refresh is issued, no read issued before it
  // can land. A LAYOUT effect: it runs inside the commit, so an answer arriving between a config
  // commit and a passive effect still sees that config.
  const configRef = useRef(config);
  useLayoutEffect(() => {
    configRef.current = config;
  }, [config]);
  const current = saved && saved.cfg === config ? saved.d : config?.agent_defaults;
  const stored = current?.default_engine ?? null;
  const storedBypass = current?.bypass ?? true;

  // What the operator has picked on this page, or `undefined` for "untouched — show the stored
  // value". They are compared against the STORED values to decide what a save sends, so a save
  // carries only the fields that changed: a bypass-only save never re-sends the default engine,
  // which may name an agent that is not installed right now (the server keeps it, #1128).
  //
  // Draft ownership (Hermes on #1163). A draft belongs to an EPOCH, and an epoch ends whenever
  // the config changes for a reason that is not our own save — a Defaults save in another tab, or
  // any other panel's refresh. Ended is permanent: a stored value that goes A → B → A does not
  // revive a draft made against A, so it can never ride along in an unrelated save. Our own save
  // does not end the epoch: its fields are cleared as they are sent (the controls are disabled
  // while the POST is in flight, so nothing newer can be lost), and anything picked after it
  // resolves survives the refresh it triggered.
  const [epoch, setEpoch] = useState(0);
  const [seenConfig, setSeenConfig] = useState(config);
  // What our last save returned, until the next config change: that change is OURS only if it
  // carries exactly those defaults. A refresh that failed leaves no change to consume, so the
  // next change — someone else's — must not be mistaken for ours and keep old drafts alive.
  const [ownRefresh, setOwnRefresh] = useState<AgentDefaults | null>(null);
  if (config !== seenConfig) {
    // Adjusting state while rendering, React's pattern for "a prop changed" — no effect, no
    // extra paint with the stale draft.
    setSeenConfig(config);
    const got = config?.agent_defaults;
    const ours =
      ownRefresh !== null &&
      got?.default_engine === ownRefresh.default_engine &&
      got?.bypass === ownRefresh.bypass;
    setOwnRefresh(null);
    if (!ours) setEpoch((n) => n + 1);
  }
  const [engineEdit, setEngineEdit] = useState<{ v: string; epoch: number }>();
  const [bypassEdit, setBypassEdit] = useState<{ v: boolean; epoch: number }>();
  const engineDraft = engineEdit?.epoch === epoch ? engineEdit.v : undefined;
  const bypassDraft = bypassEdit?.epoch === epoch ? bypassEdit.v : undefined;
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: Said } | null>(null);

  const eligible = roster.engines.filter((e) => eligibleFor(e, "new"));
  const choice = resolveDefault(roster.engines, stored, "new");
  const picked = engineDraft ?? stored;
  const bypass = bypassDraft ?? storedBypass;
  const patch: { default_engine?: string; bypass?: boolean } = {};
  if (engineDraft !== undefined && engineDraft !== stored)
    patch.default_engine = engineDraft;
  if (bypassDraft !== undefined && bypassDraft !== storedBypass)
    patch.bypass = bypassDraft;
  const dirty = Object.keys(patch).length > 0;
  // The stored default, shown (greyed, unselectable) when it is not one the operator could pick.
  const gone =
    roster.loaded && stored && !eligible.some((e) => e.id === stored)
      ? stored
      : null;

  const save = async () => {
    if (!dirty || saving) return;
    setSaving(true);
    setMsg(null);
    const sent = patch;
    try {
      const r = await api.setAgentDefaults(sent);
      // The server's answer is authoritative until the refresh lands; the sent fields are done.
      setSaved({ d: r.agent_defaults, cfg: configRef.current });
      if ("default_engine" in sent) setEngineEdit(undefined);
      if ("bypass" in sent) setBypassEdit(undefined);
      setMsg({ ok: true, text: keep("agents.defaults.saved") });
      // Every `useConfig()` consumer — the new-session form above all — reads the new values.
      // The config change this causes is ours, so it does not end the drafts' epoch.
      setOwnRefresh(r.agent_defaults);
      refreshConfig();
    } catch (e) {
      setMsg({
        ok: false,
        text: e instanceof Error ? e.message : keep("agents.defaults.saveFailed"),
      });
    } finally {
      setSaving(false);
    }
  };

  const option = (id: string, unavailable: boolean) => (
    <label
      key={id}
      className={`${a.opt} ${unavailable ? a.optGone : ""}`}
      style={accent(id)}
    >
      <input
        type="radio"
        name="default-engine"
        value={id}
        checked={picked === id}
        disabled={unavailable || saving}
        onChange={() => setEngineEdit({ v: id, epoch })}
      />
      <span className={`${a.badge} ${a.badgeSm}`} aria-hidden="true">
        {engineBadge(id)}
      </span>
      <span className={a.optLabel}>
        {engineLabel(id)}
        <small>
          {id}
          {unavailable &&
            ` · ${engineInfo(id)?.present ? t("agents.defaults.notAvailable") : t("agents.defaults.notInstalled")}`}
        </small>
      </span>
    </label>
  );

  return (
    <>
    <section
      className={`${styles.section} ${a.wide}`}
      aria-labelledby="agent-defaults-page-h"
    >
      <div className={a.head}>
        <div className={a.headText}>
          <h2 id="agent-defaults-page-h">{t("agents.defaults.title")}</h2>
          <p className={styles.hint}>{t("agents.defaults.lede")}</p>
        </div>
        <Link
          to={settingsPath("agents")}
          state={location.state}
          className={a.headLink}
        >
          {t("agents.common.allAgents")}
        </Link>
      </div>

      {roster.loaded && choice.unavailableDefault && (
        <div className={a.warn} role="status">
          <span className="hud-led attention" aria-hidden="true" />
          <div>
            <b>{t("agents.defaults.unavailable")}</b>
            {unavailableDefaultNotice(choice.unavailableDefault, choice.engine)}
          </div>
        </div>
      )}

      <div className={a.cols}>
        <fieldset className={a.pick}>
          <legend className={a.label}>{t("agents.defaults.pickLegend")}</legend>
          {!roster.loaded ? (
            <p className={styles.hint} role="status">
              {t("agents.common.loadingAgents")}
            </p>
          ) : (
            <>
              {gone && option(gone, true)}
              {eligible.map((e) => option(e.id, false))}
              {eligible.length === 0 && (
                <div className={a.empty}>
                  <b>{t("agents.defaults.noneEligible.title")}</b>
                  {t("agents.defaults.noneEligible.body")}
                </div>
              )}
            </>
          )}
        </fieldset>

        <div className={a.side}>
          <p className={a.label} id="agent-perm-h">
            {t("agents.defaults.permissions")}
          </p>
          <label className={a.tog}>
            <span className={a.togText}>
              <b>{t("agents.defaults.bypass.title")}</b>
              <small>{t("agents.defaults.bypass.body")}</small>
            </span>
            <span className={a.togState} aria-hidden="true">
              {bypass ? t("agents.common.on") : t("agents.common.off")}
            </span>
            <input
              type="checkbox"
              role="switch"
              className={a.switch}
              checked={bypass}
              disabled={saving}
              onChange={(e) =>
                setBypassEdit({ v: e.currentTarget.checked, epoch })
              }
            />
          </label>

          {roster.loaded && choice.engine && (
            <>
              <p className={a.label}>{t("agents.defaults.inEffect")}</p>
              <div className={a.opt} style={accent(choice.engine)}>
                <span className={`${a.badge} ${a.badgeSm}`} aria-hidden="true">
                  {engineBadge(choice.engine)}
                </span>
                <span className={a.optLabel}>
                  {engineLabel(choice.engine)}
                  <small>
                    {choice.engine}
                    {choice.engine !== stored && ` · ${t("agents.defaults.firstEligible")}`}
                  </small>
                </span>
              </div>
            </>
          )}

          <p className={a.label}>{t("agents.defaults.where.title")}</p>
          <dl className={a.where}>
            <div>
              <dt>{t("agents.defaults.where.form")}</dt>
              <dd>{t("agents.defaults.where.formWhat")}</dd>
            </div>
            <div>
              <dt>{t("agents.defaults.where.missions")}</dt>
              <dd>{t("agents.defaults.where.missionsWhat")}</dd>
            </div>
            <div>
              <dt>{t("agents.defaults.where.handoff")}</dt>
              <dd>{t("agents.defaults.where.handoffWhat")}</dd>
            </div>
          </dl>

          <div className={a.saveRow}>
            <button
              type="button"
              className={button.primary}
              disabled={!dirty || saving}
              onClick={() => void save()}
            >
              {saving ? t("agents.defaults.saving") : t("agents.defaults.save")}
            </button>
            {msg && (
              <span
                className={msg.ok ? a.saved : styles.budgetError}
                role={msg.ok ? "status" : "alert"}
              >
                {said(t, msg.text)}
              </span>
            )}
          </div>
        </div>
      </div>
    </section>
    <section className={`${styles.section} ${a.wide}`} aria-labelledby="usage-alerts-h">
      <h2 id="usage-alerts-h">{t("agents.defaults.alerts.title")}</h2>
      <p className={styles.hint}>{t("agents.defaults.alerts.body", { product })}</p>
      <BudgetBar b={b} />
    </section>
    </>
  );
}
