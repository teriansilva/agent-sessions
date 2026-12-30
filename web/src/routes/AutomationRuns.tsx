/** Library → Automations → one automation's run history (#1201 board 3).
 *
 *  Every run is here, including the ones that did not run: skipped, refused and interrupted slots
 *  are runs too, each with the server's reason, so "why didn't it run at 03:00?" always has an
 *  answer. A run's detail shows its trigger facts, its inputs (already masked by the server — a
 *  secret only ever reads `[secret: name]`), the step timeline in the order the server recorded it
 *  (claimed → launched → started → briefed, or the mission's create → dispatch), and links to
 *  what it started.
 *
 *  A failure notification links here (`automationPath`), and `?run=<id>` opens one run. A failed
 *  reload keeps the runs already shown and says when they were loaded.
 *
 *  A webhook automation shows the webhook it picked (read-only, linking to its page) and has no
 *  Run now: only a delivery fills its values. */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";

import {
  InFlightNote,
  KillSwitchNotice,
  Led,
  OutcomeWord,
  StateWord,
} from "../components/automations/AutomationBits";
import { useAutomations, useNowS } from "../components/automations/useAutomations";
import { BuildingBlocks } from "../components/automations/BuildingBlocks";
import { MoveToTemplate } from "../components/automations/MoveToTemplate";
import { LedgerPanel } from "../components/automations/LedgerPanel";
import { useEnableFlow } from "../components/automations/useEnableFlow";
import { SharedWebhookPanel } from "../components/webhooks/WebhookBits";
import { useRunPages } from "../components/automations/useRunPages";
import { errorSaid } from "../components/automations/errorSaid";
import { useBrand } from "../app/brand";
import { refreshOrigins } from "../app/automationOrigins";
import { api } from "../lib/api";
import { formatDateTime, formatTime, siteLocale } from "../lib/i18n/format";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import {
  inFlightNote,
  runNowBlock,
  runTriggerWords,
  stepWords,
  whenWords,
  type Tone,
} from "../lib/automations";
import { queueLine, queueNoticeBody, queueOutcome } from "../lib/automationQueue";
import { sessionPathFromKey } from "../lib/format";
import { openSessionLimit } from "../lib/sessionLimit";
import { missionLink } from "../lib/missionLink";
import { AUTOMATIONS_PATH, automationEditPath, automationFlowPath, automationPath } from "../lib/routes";
import type { Automation, AutomationRun, RunStep } from "../types/automations";
import styles from "../components/automations/automations.module.css";

/** A run still starting (or a mission still running) is re-read at this pace while it is open… */
export const RUN_POLL_MS = 5_000;
/** …and, once it has been in progress this long, only at the slow pace: a mission can run for
 *  hours, and nobody needs its row re-read every five seconds for all of them. */
export const RUN_POLL_SLOW_AFTER_MS = 60_000;
export const RUN_POLL_SLOW_MS = 30_000;

function stepTone(step: string): Tone {
  if (["ok", "briefed", "started", "launched", "bound", "mission_created", "dispatched"].includes(step))
    return "up";
  if (step === "failed" || step === "refused" || step === "partial" || step === "brief_failed") return "down";
  if (step === "interrupted" || step === "review") return "degraded";
  return "idle";
}

/** What `Date#toLocaleString()` shows with no options: the date and the time, to the second. */
const TO_LOCALE_STRING = {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric",
} as const;

/** When a run started, in full ("25/12/2026, 14:02:03" in English). */
const startedAt = (ts: number) => formatDateTime(ts * 1000, TO_LOCALE_STRING, siteLocale("GB"));

function clock(ts: number): string {
  return formatTime(ts * 1000, { hour: "2-digit", minute: "2-digit", second: "2-digit" }, siteLocale("GB"));
}

function inputsText(inputs: Record<string, unknown>): string {
  return Object.entries(inputs)
    .map(([k, v]) => `${k} = ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("\n");
}

/** A scheduled run's trigger: its slot, and how many missed slots a catch-up run covered. */
function slotWords(run: AutomationRun, t: (id: string, values?: Record<string, unknown>) => string): string {
  const slot = String(run.slot);
  if (run.covered > 1) {
    const n = String(run.covered);
    return run.catch_up
      ? t("automations.runs.slotCatchUpCovered", { slot, n })
      : t("automations.runs.slotScheduledCovered", { slot, n });
  }
  return run.catch_up ? t("automations.runs.slotCatchUp", { slot }) : t("automations.runs.slotScheduled", { slot });
}

/** Keyed by the automation, so moving to another one starts from a clean page rather than
 *  showing the last one's runs under the new name. */
export default function AutomationRuns() {
  const { id = "" } = useParams<{ id: string }>();
  return <RunsPage key={id} id={id} />;
}

function RunsPage({ id }: { id: string }) {
  const t = useT();
  const [params, setParams] = useSearchParams();
  const { data, error: listError, reload, applyRow } = useAutomations();
  const nowS = useNowS();
  const pages = useRunPages(id);
  const { runs, total, error: runsError, loadedAt: runsAt, missing, loadingMore } = pages;
  const { loadFirst, loadMore, refreshHead, prepend } = pages;
  const [detail, setDetail] = useState<AutomationRun | null>(null);
  const [detailError, setDetailError] = useState<Said | null>(null);
  const [notice, setNotice] = useState<{ tone: "ok" | "bad"; text: Said; note?: string } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);

  const a: Automation | null = useMemo(
    () => data?.automations.find((x) => x.id === id) ?? null,
    [data, id],
  );
  const loopOn = data?.loop.enabled ?? true;
  const selected = params.get("run") ?? runs?.[0]?.id ?? null;

  useEffect(() => {
    void loadFirst();
  }, [loadFirst]);

  // The open run: read with its steps, and re-read while it is still in progress.
  useEffect(() => {
    if (!selected) return;
    let live = true;
    let timer: number | undefined;
    let wasPending = false;
    let pendingSince = 0;
    // A hidden tab does not poll: the next read waits for the page to be visible again.
    let waitingForVisible = false;
    const onVisible = () => {
      if (!document.hidden && waitingForVisible && live) {
        waitingForVisible = false;
        void read();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    const schedule = () => {
      if (!pendingSince) pendingSince = Date.now();
      const slow = Date.now() - pendingSince >= RUN_POLL_SLOW_AFTER_MS;
      timer = window.setTimeout(
        () => {
          if (document.hidden) waitingForVisible = true;
          else void read();
        },
        slow ? RUN_POLL_SLOW_MS : RUN_POLL_MS,
      );
    };
    const read = async () => {
      try {
        const r = await api.automationRun(selected);
        if (!live) return;
        setDetail(r);
        setDetailError(null);
        // A queued run (#2422) is in progress too: it starts on its own when a slot frees.
        if (
          r.state === "dispatching" ||
          r.state === "queued" ||
          r.outcome === "started" ||
          r.outcome === "review"
        ) {
          wasPending = true;
          schedule();
        } else if (wasPending) void loadRunsQuiet();
      } catch (e) {
        if (live) setDetailError(errorSaid(e, keep("automations.runs.runLoadFailed")));
      }
    };
    // A run that finished while open also refreshes its row in the list, once.
    const loadRunsQuiet = () => void refreshHead();
    void read();
    return () => {
      live = false;
      if (timer) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [selected, id, refreshHead]);

  const enable = useEnableFlow(
    useCallback(
      (x: Automation | null) => {
        if (x) {
          applyRow(x);
          setNotice({ tone: "ok", text: keep("automations.list.enabledNotice", { name: x.name }), note: inFlightNote(x) });
        }
        void reload();
      },
      [reload, applyRow],
    ),
  );

  async function runNow() {
    if (!a) return;
    setBusy(true);
    setNotice(null);
    try {
      const run = await api.runAutomation(a.id);
      void refreshOrigins(true);
      prepend(run);
      setParams({ run: run.id }, { replace: true });
      if (run.outcome === "skipped") setNotice({ tone: "bad", text: keep("automations.runs.didNotRun", { reason: run.reason }) });
    } catch (e) {
      setNotice({
        tone: "bad",
        text: keep("automations.list.runRefused", { reason: errorSaid(e, keep("automations.list.unknownError")) }),
      });
    } finally {
      setBusy(false);
      void reload();
    }
  }

  async function verb(v: "pause" | "resume") {
    if (!a) return;
    setBusy(true);
    try {
      const r = await api.automationVerb(a.id, v);
      applyRow(r);
      setNotice({
        tone: "ok",
        text: v === "pause" ? keep("automations.runs.paused") : keep("automations.runs.resumed"),
        note: inFlightNote(r),
      });
    } catch (e) {
      setNotice({ tone: "bad", text: errorSaid(e) });
    } finally {
      setBusy(false);
      void reload();
    }
  }

  const number = (i: number) => total - i;
  const block = a ? runNowBlock(a, loopOn) : "";
  const hooked = a?.trigger?.kind === "webhook";
  const decided = a ? a.stats.ok + a.stats.failed : 0;

  if (missing && !a) {
    return (
      <div className={styles.page}>
        <div className={`${styles.notice} ${styles.noticeBad}`} role="alert">
          <strong>{t("automations.runs.missing")}</strong>
          <span>{t("automations.runs.missingBody")}</span>
          <div className={styles.noticeRow}>
            <Link className={styles.ghost} to={AUTOMATIONS_PATH}>
              {t("automations.runs.all")}
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.page} data-testid="automation-runs">
      <div className={styles.stack}>
        <section className={styles.panel} aria-labelledby="runs-title">
          <div className={styles.head}>
            <div className={styles.headText}>
              <span className={`nj-kicker ${styles.kicker}`}>
                <span className="nj-notch" aria-hidden="true" />
                <Link className={styles.link} to={AUTOMATIONS_PATH}>
                  {t("automations.list.title")}
                </Link>
                {" // "}
                {a?.name ?? "…"}
              </span>
              <h1 id="runs-title" className={styles.title}>
                {t("automations.runs.title")}
              </h1>
              {a && (
                <div className={styles.summary}>
                  <StateWord state={a.state} />
                  <span className={styles.tagItem}>
                    {t("automations.runs.sumOk")} <b>{a.stats.ok}</b> / <b>{decided}</b>
                  </span>
                  <span className={styles.tagItem}>
                    {t("automations.runs.sumFailures")} <b>{a.consecutive_failures}</b>
                  </span>
                  <span className={styles.tagItem}>
                    {t("automations.list.sumNext")} <b>{a.next_run ? whenWords(a.next_run.at, nowS) : "—"}</b>
                  </span>
                </div>
              )}
            </div>
            {a && (
              <div className={styles.headActions}>
                <Link className={styles.ghost} to={automationFlowPath(a.id, params.get("run") ?? undefined)} data-testid="runs-flow">
                  {t("flow.open")}
                </Link>
                <Link className={styles.ghost} to={automationEditPath(a.id)}>
                  {t("automations.why.edit")}
                </Link>
                {!a.enabled || a.needs_reapproval ? (
                  <button type="button" className={styles.ghost} onClick={() => enable.open(a)} data-testid="runs-enable">
                    {a.needs_reapproval ? t("automations.row.approve") : t("automations.row.enable")}
                  </button>
                ) : (
                  <button type="button" className={styles.ghost} disabled={busy} onClick={() => void verb(a.paused ? "resume" : "pause")}>
                    {a.paused ? t("automations.why.resume") : t("automations.row.pause")}
                  </button>
                )}
                {/* A webhook automation has no Run now: the reason is said below instead. */}
                {!hooked && (
                  <button
                    type="button"
                    className={styles.primary}
                    disabled={busy || !!block}
                    title={block || undefined}
                    onClick={() => void runNow()}
                    data-testid="runs-run-now"
                  >
                    {t("automations.row.runNow")}
                  </button>
                )}
              </div>
            )}
          </div>

          {!loopOn && <KillSwitchNotice />}
          {a && block && (loopOn || hooked) && (
            <p className={styles.hint} data-testid="runs-run-now-why">
              {hooked
                ? t("automations.runs.noRunNow", { reason: `${block.charAt(0).toLowerCase()}${block.slice(1)}` })
                : t("automations.runs.runNowUnavailable", { reason: block })}
            </p>
          )}
          {listError && !a && (
            <div className={`${styles.notice} ${styles.noticeBad}`} role="alert">
              <strong>{t("automations.runs.automationLoadFailed")}</strong>
              <span>{said(t, listError)}</span>
            </div>
          )}
          {notice && (
            <div
              className={`${styles.notice} ${notice.tone === "ok" ? styles.noticeOk : styles.noticeBad}`}
              role="status"
              data-testid="runs-notice"
            >
              {said(t, notice.text)}
              {notice.note && <InFlightNote text={notice.note} />}
            </div>
          )}
          {runsError && (
            <div className={`${styles.notice} ${styles.noticeBad} ${styles.more}`} role="alert" data-testid="runs-load-error">
              <strong>{t("automations.runs.loadFailed")}</strong>
              <span>
                {runs && runsAt
                  ? t("automations.runs.showingAt", {
                      error: said(t, runsError),
                      time: formatTime(runsAt, { hour: "2-digit", minute: "2-digit" }, siteLocale("GB")),
                    })
                  : t("automations.runs.errorLine", { error: said(t, runsError) })}
              </span>
              <div className={styles.noticeRow}>
                <button type="button" className={styles.ghost} onClick={() => void loadFirst()}>
                  {t("automations.list.retry")}
                </button>
              </div>
            </div>
          )}

          {a && (
            <div className={styles.more}>
              <BuildingBlocks blocks={a.blocks ?? []} madeFrom={a.made_from} />
              {a.policy?.max_run_minutes != null && (
                <p className={styles.hint} data-testid="automation-run-limit">
                  {t("automations.runs.runLimit", { n: String(a.policy.max_run_minutes) })}
                </p>
              )}
              <MoveToTemplate automation={a} onMoved={() => void reload()} />
            </div>
          )}

          {a?.webhook && (
            <div className={styles.more}>
              {/* A webhook picked from the list (#2221) is shared: read-only here, with a link to its
                  page, where its secret is. */}
              {a.webhook.webhook_id && (
                <SharedWebhookPanel
                  id={a.webhook.webhook_id}
                  name={a.webhook.name ?? a.webhook.webhook_id}
                  path={a.webhook.path ?? `/hooks/w/${a.webhook.webhook_id}`}
                  lastDeliveryAt={a.webhook.last_delivery_at}
                  lastEvent={a.webhook.last_event}
                  lastNote={a.webhook.last_note}
                  unsigned24h={a.webhook.unsigned_24h}
                  nowS={nowS}
                />
              )}
            </div>
          )}

          {a?.ledger && a.ledger.length > 0 && (
            <div className={styles.more}>
              <LedgerPanel id={a.id} items={a.ledger} onChanged={() => void reload()} />
            </div>
          )}

          <div className={`${styles.runsGrid} ${styles.more}`}>
            <div>
              {runs == null && !runsError && <p className={styles.lede}>{t("automations.runs.loading")}</p>}
              {runs && runs.length === 0 && (
                <div className={styles.empty} data-testid="runs-empty">
                  <strong>{t("automations.row.noRuns")}</strong>
                  <span className={styles.lede}>
                    {hooked
                      ? t("automations.runs.emptyWebhook")
                      : a?.next_run
                      ? t("automations.runs.emptyDue", { when: whenWords(a.next_run.at, nowS) })
                      : a && !a.enabled
                        ? t("automations.runs.emptyOff")
                        : t("automations.runs.emptyManual")}
                  </span>
                </div>
              )}
              {runs && runs.length > 0 && (
                <ul className={styles.runList} aria-label={t("automations.runs.listLabel")} data-testid="runs-list">
                  {runs.map((r, i) => (
                    <li key={r.id}>
                      <button
                        type="button"
                        className={styles.runRow}
                        aria-current={r.id === selected ? "true" : undefined}
                        onClick={() => setParams({ run: r.id }, { replace: true })}
                        data-testid="run-row"
                      >
                        <span className={styles.runNo}>#{number(i)}</span>
                        <span className={styles.runMain}>
                          <span>
                            {whenWords(r.created_at, nowS)} · {runTriggerWords(r)}
                          </span>
                          <span className={styles.sub}>
                            {r.queue ? queueLine(r.queue) : r.reason || "—"}
                          </span>
                        </span>
                        <span className={styles.runOutcome}>
                          <OutcomeWord outcome={r.outcome} state={r.state} />
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {runs && runs.length < total && (
                <button
                  type="button"
                  className={`${styles.ghost} ${styles.more}`}
                  disabled={loadingMore}
                  onClick={() => void loadMore()}
                  data-testid="runs-load-more"
                >
                  {loadingMore ? t("automations.runs.loadingMore") : t("automations.runs.loadMore")}
                </button>
              )}
              <p className={styles.footnote}>
                {t("automations.runs.footnote")}
              </p>
            </div>

            <RunDetail
              run={detail && detail.id === selected ? detail : null}
              index={runs ? runs.findIndex((r) => r.id === selected) : -1}
              total={total}
              error={detailError}
              automationId={id}
            />
          </div>
        </section>
      </div>
      {enable.dialog}
    </div>
  );
}

function RunDetail({
  run,
  index,
  total,
  error,
  automationId,
}: {
  run: AutomationRun | null;
  index: number;
  total: number;
  error: Said | null;
  /** The automation the ROUTE names: a run of another one is never shown under its header. */
  automationId: string;
}) {
  const t = useT();
  const brand = useBrand();
  if (error && !run)
    return (
      <div className={`${styles.notice} ${styles.noticeBad}`} role="alert">
        <strong>{t("automations.runs.runLoadFailed")}</strong>
        <span>{said(t, error)}</span>
      </div>
    );
  if (!run) return <div />;
  if (run.automation_id !== automationId)
    return (
      <div className={`${styles.notice} ${styles.noticeWarn}`} role="status" data-testid="run-elsewhere">
        <strong>{t("automations.runs.elsewhere")}</strong>
        <span>
          {t("automations.runs.elsewhereBody")}{" "}
          <Link className={styles.link} to={automationPath(run.automation_id, run.id)}>
            {t("automations.runs.elsewhereOpen")}
          </Link>
        </span>
      </div>
    );
  const sessionHref = run.session_key ? sessionPathFromKey(run.session_key) : null;
  const inputs = run.inputs && Object.keys(run.inputs).length ? inputsText(run.inputs) : "";
  const steps: RunStep[] = run.steps ?? [];
  return (
    <section className={styles.panel} aria-labelledby="run-detail-title" data-testid="run-detail">
      <div className={styles.head}>
        <h2 id="run-detail-title" className={styles.panelTitle}>
          {index >= 0 ? t("automations.runs.detailTitleN", { n: String(total - index) }) : `${t("automations.runs.detailTitle")} `}
        </h2>
        <span className={styles.runOutcome}>
          <OutcomeWord outcome={run.outcome} state={run.state} />
        </span>
      </div>
      <dl className={styles.kv}>
        <dt>{t("automations.list.colTrigger")}</dt>
        <dd>
          {run.trigger === "manual"
            ? t("automations.runs.triggerManual")
            : run.trigger === "webhook"
              ? t("automations.runs.triggerWebhook")
              : slotWords(run, t)}
        </dd>
        <dt>{t("automations.runs.started")}</dt>
        <dd>{startedAt(run.created_at)}</dd>
        {(run.queue || run.reason) && (
          <>
            <dt>{t("automations.runs.outcome")}</dt>
            <dd>{run.queue ? queueOutcome(run.queue) : run.reason}</dd>
          </>
        )}
        {inputs && (
          <>
            <dt>{t("automations.runs.inputs")}</dt>
            <dd>
              <pre className={styles.inputs} data-testid="run-inputs">
                {inputs}
              </pre>
            </dd>
          </>
        )}
      </dl>
      {run.outcome === "partial" && (
        <div className={`${styles.notice} ${styles.noticeBad} ${styles.more}`} role="alert" data-testid="run-partial">
          <strong>{t("automations.runs.partial")}</strong>
          <span>{run.reason || t("automations.runs.partialBody")}</span>
          {sessionHref && (
            <div className={styles.noticeRow}>
              <Link className={styles.primary} to={sessionHref}>
                {t("automations.runs.openSession")}
              </Link>
            </div>
          )}
        </div>
      )}
      {run.queue && (
        <div className={`${styles.notice} ${styles.more}`} role="status" data-testid="run-queued">
          <strong>{t("automations.runs.queued")}</strong>
          <span>{queueNoticeBody(run.queue)}</span>
          <div className={styles.noticeRow}>
            <button type="button" className={styles.ghost} onClick={() => openSessionLimit()}>
              {t("automations.runs.seeRunning")}
            </button>
          </div>
        </div>
      )}
      {run.outcome === "interrupted" && (
        <div className={`${styles.notice} ${styles.noticeWarn} ${styles.more}`}>
          <strong>{t("automations.runs.interrupted")}</strong>
          <span>{t("automations.runs.interruptedBody", { product: brand.name })}</span>
        </div>
      )}
      {steps.length > 0 && (
        <ol className={styles.timeline} aria-label={t("automations.runs.steps")} data-testid="run-steps">
          {steps.map((s) => (
            <li key={s.seq} data-step={s.step}>
              <Led tone={stepTone(s.step)} />
              <time>{clock(s.at)}</time>
              <span className={styles.stepText}>
                {stepWords(s.step)}
                {s.detail ? <span className={styles.faint}> · {s.detail}</span> : null}
              </span>
            </li>
          ))}
        </ol>
      )}
      {(run.mission_id || sessionHref) && (
        <div className={`${styles.noticeRow} ${styles.more}`}>
          {run.mission_id && (
            <Link className={styles.ghost} to={missionLink(run.mission_id)}>
              {t("automations.ledger.openMission")}
            </Link>
          )}
          {sessionHref && run.outcome !== "partial" && (
            <Link className={styles.ghost} to={sessionHref}>
              {t("automations.runs.openSession")}
            </Link>
          )}
        </div>
      )}
    </section>
  );
}
