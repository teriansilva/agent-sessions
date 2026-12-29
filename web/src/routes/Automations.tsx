/** Library → Automations (#1201; under Missions until #1294): what will run, what did run, and why something isn't running.
 *
 *  The list is the server's public shape as-is: each row's state word and LED, its trigger, its
 *  action, the next run (or why there is none), the last outcome, and the 14-day strip — each
 *  square the day's WORST outcome, the words beside it counting RUNS. Run now and a ⋯ menu (enable
 *  or turn off, pause or resume, edit, duplicate, delete) per row; at ≤800px the rows are cards.
 *  A panel lists the automations that are waiting on the operator, with what would unblock each.
 *
 *  The 7-day Upcoming view is Phase 4 of #1201 and is not here. Nothing on this page is a consent:
 *  enabling opens the consent dialog, whose lines are the server's. */
import { useCallback, useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { Ellipsis, Plus } from "lucide-react";

import { AnchoredMenu } from "../components/ui/AnchoredMenu";
import { ConfirmDialog } from "../components/templates/ConfirmDialog";
import {
  KillSwitchNotice,
  OutcomeWord,
  InFlightNote,
  StateWord,
  Strip,
  ToneText,
} from "../components/automations/AutomationBits";
import {
  useAutomations,
  useNowS,
  useProjects,
} from "../components/automations/useAutomations";
import { useEnableFlow } from "../components/automations/useEnableFlow";
import { LegacyTerminalStamp, SwitchToApiButton } from "../components/automations/SwitchToApi";
import { useSwitchFlow } from "../components/automations/useSwitchFlow";
import { errorSaid } from "../components/automations/errorSaid";
import { engineLabel, useEngineRoster } from "../app/engineRoster";
import { refreshOrigins } from "../app/automationOrigins";
import { ApiError, api } from "../lib/api";
import { formatTime, siteLocale } from "../lib/i18n/format";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import {
  AUTONOMY_WORDS,
  inFlightNote,
  actionIdOf,
  actionLabel,
  apiSwitchFor,
  duplicateBody,
  isTerminalTarget,
  needsYou,
  nextRunWords,
  runNowBlock,
  stateWord,
  stripWords,
  targetKey,
  targetWords,
  triggerWords,
  whenWords,
  whyNotRunning,
} from "../lib/automations";
import { LinkTabs } from "../components/ui/LinkTabs";
import {
  AUTOMATION_NEW_PATH,
  AUTOMATION_TABS,
  AUTOMATIONS_PATH,
  automationEditPath,
  automationPath,
} from "../lib/routes";
import { removableTemplate, stayWords, templateOutcome } from "../lib/automationBlocks";
import type { Automation, AutomationRun, UnattendedEngine } from "../types/automations";
import { queueHeader, queueLine } from "../lib/automationQueue";
import styles from "../components/automations/automations.module.css";

type Filter = "all" | "enabled" | "needs_you" | "off";

export default function Automations() {
  const t = useT();
  const navigate = useNavigate();
  const { data, loadedAt, error, loading, reload, applyRow } = useAutomations();
  // The terminal label and the switch target are asked of the roster (#1728): re-render when it lands.
  useEngineRoster();
  const projects = useProjects();
  const nowS = useNowS();
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [project, setProject] = useState("");
  const [notice, setNotice] = useState<{
    tone: "ok" | "warn" | "bad";
    text: Said;
    link?: { to: string; label: Said };
    /** A run already past its last check may still complete (`in_flight`): amber, not an error. */
    note?: string;
    /** The automation this notice can take straight to "Review and approve". */
    approve?: Automation;
  } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<Automation | null>(null);
  /** Also delete the prompt template the workflow gallery made for it (#2653). Unticked by
   *  default, and asked only when no other automation uses that template. */
  const [alsoTemplate, setAlsoTemplate] = useState(false);
  const [deleteError, setDeleteError] = useState<Said | null>(null);
  const [deleteReturn, setDeleteReturn] = useState<HTMLElement | null>(null);

  const projectName = useCallback(
    (id: string) => projects?.find((p) => p.id === id)?.name ?? id,
    [projects],
  );
  const enable = useEnableFlow(
    useCallback(
      (a: Automation | null) => {
        if (a) {
          applyRow(a); // the server's own answer, at once — then a full read behind it
          setNotice({ tone: "ok", text: keep("automations.list.enabledNotice", { name: a.name }), note: inFlightNote(a) });
        }
        void reload();
      },
      [reload, applyRow],
    ),
  );

  // "Switch to API client" (#1728 Phase 2): the sheet, then the server's consent for an enabled one.
  const switchFlow = useSwitchFlow(
    useCallback(
      (a: Automation) => {
        applyRow(a);
        const now: Said =
          a.action?.kind === "start_session" ? engineLabel(a.action.engine) : keep("automations.list.itsApiClient");
        setNotice({
          tone: "ok",
          text: a.enabled
            ? keep("automations.list.switchedOn", { name: a.name, agent: now })
            : keep("automations.list.switchedOff", { name: a.name, agent: now }),
          note: inFlightNote(a),
        });
        void reload();
      },
      [applyRow, reload],
    ),
  );

  const rows = useMemo(() => data?.automations ?? [], [data]);
  const loopOn = data?.loop.enabled ?? true;
  const queued = data?.queue?.length ?? 0;
  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return rows.filter((a) => {
      if (needle && !a.name.toLowerCase().includes(needle)) return false;
      if (project && targetKey(a.action, projectName) !== project) return false;
      if (filter === "enabled") return a.state === "enabled";
      if (filter === "needs_you") return needsYou(a);
      if (filter === "off") return !a.enabled || a.state === "expired" || a.state === "finished";
      return true;
    });
  }, [rows, q, project, filter, projectName]);
  // The Project filter's options: a language-independent key (the selection) and the target's
  // words in the active language (the label), in the order of their labels. `t` is a dependency
  // so the labels follow a language switch; the selection is the key, so it survives one.
  const targets = useMemo(() => {
    const byKey = new Map<string, string>();
    for (const a of rows) {
      const key = targetKey(a.action, projectName);
      if (key && !byKey.has(key)) byKey.set(key, targetWords(a.action, projectName));
    }
    return [...byKey].sort(([, x], [, y]) => (x < y ? -1 : x > y ? 1 : 0));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `t` changes with the language
  }, [rows, projectName, t]);
  const counts = useMemo(() => {
    const c = { enabled: 0, needs: 0, off: 0, runs: 0, failed: 0, next: null as number | null };
    for (const a of rows) {
      if (a.state === "enabled") c.enabled += 1;
      if (needsYou(a)) c.needs += 1;
      if (!a.enabled) c.off += 1;
      c.runs += a.stats.runs;
      c.failed += a.stats.failed;
      if (a.next_run && (c.next == null || a.next_run.at < c.next)) c.next = a.next_run.at;
    }
    return c;
  }, [rows]);
  const waiting = rows.filter(needsYou);

  async function act(
    a: Automation,
    fn: () => Promise<{ in_flight?: boolean; in_flight_detail?: string }>,
    done: Said,
  ) {
    setBusy(a.id);
    setNotice(null);
    try {
      const r = await fn();
      if (r && typeof r === "object" && "id" in r && "state" in r) applyRow(r as Automation);
      setNotice({ tone: "ok", text: done, note: inFlightNote(r) });
    } catch (e) {
      setNotice({ tone: "bad", text: errorSaid(e) });
    } finally {
      setBusy(null);
      void reload();
    }
  }

  async function runNow(a: Automation) {
    setBusy(a.id);
    setNotice(null);
    try {
      const run: AutomationRun = await api.runAutomation(a.id);
      void refreshOrigins(true);
      setNotice(
        run.outcome === "skipped"
          ? { tone: "warn", text: keep("automations.list.didNotRun", { name: a.name, reason: run.reason }) }
          : {
              tone: "ok",
              text: keep("automations.list.running", { name: a.name }),
              link: { to: automationPath(a.id, run.id), label: keep("automations.list.viewRun") },
            },
      );
    } catch (e) {
      const text = keep("automations.list.runRefused", { reason: errorSaid(e, keep("automations.list.unknownError")) });
      setNotice({ tone: "bad", text });
      // If the refusal left it needing approval (an out-of-date receipt is flagged as it is
      // refused), offer that approval right here, not only in the panel below.
      const fresh = await reload();
      const now = fresh.ok ? fresh.data.automations.find((x) => x.id === a.id) : undefined;
      if (now?.needs_reapproval) setNotice({ tone: "bad", text, approve: now });
      setBusy(null);
      return;
    }
    setBusy(null);
    void reload();
  }

  async function duplicate(a: Automation) {
    const body = duplicateBody(a);
    if (!body) {
      setNotice({ tone: "bad", text: keep("automations.list.cantCopy") });
      return;
    }
    setBusy(a.id);
    try {
      const copy = await api.createAutomation(body);
      navigate(automationEditPath(copy.id));
    } catch (e) {
      setNotice({ tone: "bad", text: errorSaid(e, keep("automations.list.copyFailed")) });
      setBusy(null);
    }
  }

  async function confirmDelete() {
    const a = deleting;
    if (!a) return;
    setBusy(a.id);
    setDeleteError(null);
    try {
      const r = await api.deleteAutomation(a.id, a.revision, {
        template: alsoTemplate && removableTemplate(a, rows) !== null,
      });
      setDeleting(null);
      setAlsoTemplate(false);
      setNotice({
        tone: "ok",
        text: keep("automations.list.deleted", { name: a.name, outcome: templateOutcome(r) }),
        note: inFlightNote(r),
      });
      void reload();
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        // STALE: it changed since this page read it. Reload and let the operator decide again on
        // what it is now, rather than deleting something they have not seen.
        const fresh = await reload();
        if (!fresh.ok) {
          // The refresh FAILED: that says nothing about whether it still exists. Stay open.
          setDeleteError(keep("automations.list.deleteRereadFailed", { error: fresh.error }));
          return;
        }
        const now = fresh.data.automations.find((x) => x.id === a.id) ?? null;
        if (now) {
          setDeleting(now);
          setDeleteError(keep("automations.list.deleteChanged"));
        } else {
          setDeleting(null);
          setNotice({ tone: "ok", text: keep("automations.list.alreadyGone", { name: a.name }) });
        }
      } else {
        setDeleteError(errorSaid(e, keep("automations.list.deleteFailed")));
      }
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className={styles.page} data-testid="automations-page">
      <div className={styles.stack}>
        <section className={styles.panel} aria-labelledby="automations-title">
          <div className={styles.head}>
            <div className={styles.headText}>
              <span className={`nj-kicker ${styles.kicker}`}><span className="nj-notch" aria-hidden="true" />{rich(t("automations.list.kicker"), [(x) => <b>{x}</b>])}</span>
              <h1 id="automations-title" className={styles.title}>
                {t("automations.list.title")}
              </h1>
              <p className={styles.lede}>{t("automations.list.lede")}</p>
              {/* An empty queue shows nothing at all. */}
              {queued > 0 && (
                <span
                  className={`${styles.stateWord} ${styles.wordIdle} ${styles.queuedLine}`}
                  title={t("automations.list.queuedTitle", { count: queued, n: String(queued) })}
                  data-testid="automations-queued"
                >
                  <span className={`${styles.led} ${styles.idle}`} aria-hidden="true" />
                  {queueHeader(queued)}
                </span>
              )}
            </div>
            <div className={styles.headActions}>
              <Link to={AUTOMATION_NEW_PATH} className={styles.primary} data-testid="automation-new">
                <Plus size={15} aria-hidden="true" /> {t("automations.list.new")}
              </Link>
            </div>
          </div>
          <LinkTabs label={t("automations.list.tabs")} tabs={AUTOMATION_TABS} here={AUTOMATIONS_PATH} />

          {data && (
            <div className={styles.summary} data-testid="automations-summary">
              <span className={styles.tagItem}>
                <span className={`${styles.led} ${styles.up}`} aria-hidden="true" />
                {t("automations.list.sumEnabled")} <b>{counts.enabled}</b>
              </span>
              <span className={styles.tagItem}>
                <span className={`${styles.led} ${styles.degraded}`} aria-hidden="true" />
                {t("automations.list.sumNeeds")} <b>{counts.needs}</b>
              </span>
              <span className={styles.tagItem}>
                <span className={`${styles.led} ${styles.idle}`} aria-hidden="true" />
                {t("automations.list.sumOff")} <b>{counts.off}</b>
              </span>
              <span className={styles.tagItem}>
                {t("automations.list.sumRuns")} <b>{counts.runs}</b>
              </span>
              <span className={styles.tagItem}>
                {t("automations.list.sumFailed")} <b>{counts.failed}</b>
              </span>
              <span className={styles.tagItem}>
                {t("automations.list.sumNext")} <b>{counts.next ? whenWords(counts.next, nowS) : "—"}</b>
              </span>
            </div>
          )}

          {!loopOn && <KillSwitchNotice />}
          {error && data && (
            <div className={`${styles.notice} ${styles.noticeBad}`} role="alert" data-testid="automations-load-error">
              <strong>{t("automations.list.loadFailed")}</strong>
              <span>
                {loadedAt
                  ? t("automations.list.showingAt", {
                      error: said(t, error),
                      time: formatTime(loadedAt, { hour: "2-digit", minute: "2-digit" }, siteLocale("GB")),
                    })
                  : t("automations.list.showing", { error: said(t, error) })}
              </span>
              <div className={styles.noticeRow}>
                <button type="button" className={styles.ghost} onClick={() => void reload()}>
                  {t("automations.list.retry")}
                </button>
              </div>
            </div>
          )}
          {notice && (
            <div
              className={`${styles.notice} ${notice.tone === "ok" ? styles.noticeOk : notice.tone === "warn" ? styles.noticeWarn : styles.noticeBad}`}
              role="status"
              data-testid="automations-notice"
            >
              <span>
                {said(t, notice.text)}{" "}
                {notice.link && (
                  <Link className={styles.link} to={notice.link.to}>
                    {said(t, notice.link.label)}
                  </Link>
                )}
              </span>
              {notice.note && <InFlightNote text={notice.note} />}
              {notice.approve && (
                <div className={styles.noticeRow}>
                  <button
                    type="button"
                    className={styles.primary}
                    onClick={() => enable.open(notice.approve!)}
                    data-testid="notice-approve"
                  >
                    {t("automations.list.approve")}
                  </button>
                </div>
              )}
            </div>
          )}

          {!data && loading && <p className={styles.lede}>{t("automations.list.loading")}</p>}
          {!data && !loading && error && (
            <div className={`${styles.notice} ${styles.noticeBad}`} role="alert" data-testid="automations-load-error">
              <strong>{t("automations.list.loadFailed")}</strong>
              <span>{said(t, error)}</span>
              <div className={styles.noticeRow}>
                <button type="button" className={styles.ghost} onClick={() => void reload()}>
                  {t("automations.list.retry")}
                </button>
              </div>
            </div>
          )}

          {/* The head's New automation is the ONE way in, in every state (#2244): the empty state
              explains and offers no second button, as Playbooks' does. */}
          {data && rows.length === 0 && (
            <div className={styles.empty} data-testid="automations-empty">
              <strong>{t("automations.list.empty")}</strong>
              <span className={styles.lede}>{t("automations.list.emptyBody")}</span>
            </div>
          )}

          {rows.length > 0 && (
            <>
              <div className={styles.toolbar}>
                <input
                  className={styles.control}
                  type="search"
                  aria-label={t("automations.list.search")}
                  placeholder={t("automations.list.searchPlaceholder")}
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
                <select
                  className={styles.control}
                  aria-label={t("automations.list.stateFilter")}
                  value={filter}
                  onChange={(e) => setFilter(e.target.value as Filter)}
                >
                  <option value="all">{t("automations.list.filterAll")}</option>
                  <option value="enabled">{t("automations.list.filterEnabled")}</option>
                  <option value="needs_you">{t("automations.list.filterNeeds")}</option>
                  <option value="off">{t("automations.list.filterOff")}</option>
                </select>
                <select
                  className={styles.control}
                  aria-label={t("automations.list.projectFilter")}
                  value={project}
                  onChange={(e) => setProject(e.target.value)}
                >
                  <option value="">{t("automations.list.allProjects")}</option>
                  {targets.map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </div>
              <div className={styles.table} role="list" aria-label={t("automations.list.tableLabel")}>
                <div className={`${styles.tr} ${styles.thead}`} aria-hidden="true">
                  <span>{t("automations.list.colAutomation")}</span>
                  <span>{t("automations.list.colTrigger")}</span>
                  <span>{t("automations.list.colAction")}</span>
                  <span>{t("automations.list.colNext")}</span>
                  <span>{t("automations.list.colStrip")}</span>
                  <span />
                </div>
                {shown.map((a) => (
                  <Row
                    key={a.id}
                    a={a}
                    nowS={nowS}
                    loopOn={loopOn}
                    busy={busy === a.id}
                    projectName={projectName}
                    admitted={data?.engines ?? []}
                    onSwitch={(engine) => switchFlow.open(a, engine)}
                    onRunNow={() => void runNow(a)}
                    onEnable={() => enable.open(a)}
                    onVerb={(verb, done) => void act(a, () => api.automationVerb(a.id, verb), done)}
                    onEdit={() => navigate(automationEditPath(a.id))}
                    onDuplicate={() => void duplicate(a)}
                    onDelete={() => {
                      setDeleteReturn(document.activeElement as HTMLElement | null);
                      setDeleteError(null);
                      setDeleting(a);
                    }}
                  />
                ))}
                {shown.length === 0 && (
                  <p className={styles.footnote}>{t("automations.list.noMatch")}</p>
                )}
              </div>
              <p className={styles.footnote}>
                {rich(t("automations.list.stripNote"), [(x) => <b>{x}</b>, (x) => <b>{x}</b>])}
              </p>
            </>
          )}
        </section>

        {waiting.length > 0 && (
          <section className={styles.panel} aria-labelledby="why-title" data-testid="why-not-running">
            <h2 id="why-title" className={styles.panelTitle}>
              {t("automations.why.title")}
            </h2>
            <div className={styles.why}>
              {waiting.map((a) => (
                <div key={a.id} className={styles.whyCard}>
                  <ToneText tone={stateWord(a.state).tone} className={styles.whyHead}>
                    {a.name} · {stateWord(a.state).word.toLowerCase()}
                  </ToneText>
                  <p className={styles.whyText}>{whyNotRunning(a)}</p>
                  <div className={styles.noticeRow}>
                    <Link className={styles.ghost} to={automationPath(a.id)}>
                      {t("automations.why.viewRuns")}
                    </Link>
                    {a.state === "needs_reapproval" ? (
                      <button type="button" className={styles.primary} onClick={() => enable.open(a)}>
                        {t("automations.list.approve")}
                      </button>
                    ) : a.state === "paused" ? (
                      <button
                        type="button"
                        className={styles.primary}
                        disabled={busy === a.id}
                        onClick={() =>
                          void act(a, () => api.automationVerb(a.id, "resume"), keep("automations.list.resumed", { name: a.name }))
                        }
                      >
                        {t("automations.why.resume")}
                      </button>
                    ) : (
                      <Link className={styles.primary} to={automationEditPath(a.id)}>
                        {t("automations.why.edit")}
                      </Link>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>

      {enable.dialog}
      {switchFlow.dialog}
      {deleting && (
        <ConfirmDialog
          tag={t("automations.delete.tag")}
          title={t("automations.delete.title", { name: deleting.name })}
          confirmLabel={t("automations.delete.confirm")}
          danger
          busy={busy === deleting.id}
          onCancel={() => {
            setDeleting(null);
            setAlsoTemplate(false);
          }}
          onConfirm={() => void confirmDelete()}
          returnFocusTo={deleteReturn}
        >
          <p>{t("automations.delete.body")}</p>
          {(deleting.blocks ?? []).length > 0 && (
            <p data-testid="automation-delete-stays">
              {t("automations.delete.stays", { what: stayWords(deleting) })}
            </p>
          )}
          {removableTemplate(deleting, rows) && (
            <label className={styles.deleteAlso}>
              <input
                type="checkbox"
                checked={alsoTemplate}
                onChange={(e) => setAlsoTemplate(e.target.checked)}
                data-testid="automation-delete-template"
              />
              <span>{t("automations.delete.template", { name: removableTemplate(deleting, rows)!.name })}</span>
            </label>
          )}
          {deleteError && (
            <p className={styles.error} role="alert">
              {said(t, deleteError)}
            </p>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}

function Row({
  a,
  nowS,
  loopOn,
  busy,
  projectName,
  admitted,
  onSwitch,
  onRunNow,
  onEnable,
  onVerb,
  onEdit,
  onDuplicate,
  onDelete,
}: {
  a: Automation;
  nowS: number;
  loopOn: boolean;
  busy: boolean;
  projectName: (id: string) => string;
  /** What the server admits for unattended use — the switch target's gate (#1728). */
  admitted: readonly UnattendedEngine[];
  onSwitch: (engine: string) => void;
  onRunNow: () => void;
  onEnable: () => void;
  onVerb: (verb: "disable" | "pause" | "resume", done: Said) => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
}) {
  const t = useT();
  const trig = triggerWords(a.trigger);
  const next = nextRunWords(a, nowS);
  const block = runNowBlock(a, loopOn);
  const act = a.action;
  const terminal = isTerminalTarget(act);
  const switchTo = terminal ? apiSwitchFor(act, admitted) : null;
  const actDetail =
    act?.kind === "start_mission"
      ? AUTONOMY_WORDS[act.autonomy]
      : act?.kind === "start_session"
        ? t("automations.row.defaultModel", { engine: act.engine })
        : act?.kind === "send_to_session"
          ? act.session_key
          : act?.kind === "tell_hq"
            ? t("automations.row.tellHq")
            : "";
  return (
    <div className={styles.tr} role="listitem" data-testid="automation-row" data-id={a.id}>
      <div className={styles.cell}>
        <StateWord state={a.state} />
        <Link to={automationPath(a.id)} className={styles.name}>
          {a.name}
        </Link>
        <span className={`${styles.mono} ${styles.faint}`}>{targetWords(a.action, projectName)}</span>
      </div>
      <div className={styles.cell}>
        <span className={styles.cellLabel}>{t("automations.list.colTrigger")}</span>
        <span>{trig.label}</span>
        <small>{trig.detail}</small>
      </div>
      <div className={styles.cell}>
        <span className={styles.cellLabel}>{t("automations.list.colAction")}</span>
        <span>{actionLabel(actionIdOf(act))}</span>
        <small>{actDetail}</small>
        {terminal && <LegacyTerminalStamp />}
        {switchTo && (
          <SwitchToApiButton target={switchTo} busy={busy} onSwitch={() => onSwitch(switchTo.engine)} />
        )}
      </div>
      <div className={styles.cell}>
        <span className={styles.cellLabel}>{t("automations.row.nextLast")}</span>
        <span className={styles.mono}>{next.main}</span>
        <small>{next.sub}</small>
        {a.last_run ? (
          <span className={styles.lastLine}>
            <OutcomeWord outcome={a.last_run.outcome} state={a.last_run.state} />{" "}
            <span className={styles.faint}>
              {whenWords(a.last_run.created_at, nowS)}
              {a.last_run.queue
                ? ` · ${queueLine(a.last_run.queue)}`
                : a.last_run.reason
                  ? ` · ${a.last_run.reason}`
                  : ""}
            </span>
          </span>
        ) : (
          <span className={`${styles.lastLine} ${styles.faint}`}>{t("automations.row.noRuns")}</span>
        )}
      </div>
      <div className={styles.cell}>
        <span className={styles.cellLabel}>{t("automations.list.colStrip")}</span>
        <Strip days={a.strip} />
        <small data-testid="strip-words">{stripWords(a.stats)}</small>
      </div>
      <div className={styles.rowActs}>
        <button
          type="button"
          className={styles.ghost}
          disabled={busy || !!block}
          title={block || undefined}
          onClick={onRunNow}
          data-testid="automation-run-now"
        >
          {t("automations.row.runNow")}
        </button>
        <AnchoredMenu
          label={t("automations.row.more", { name: a.name })}
          trigger={<Ellipsis size={18} aria-hidden="true" />}
          triggerClassName={styles.icon}
          triggerTestId="automation-more"
          menuTestId="automation-menu"
          disabled={busy}
          focus="first-item"
          portal
          classes={{ wrap: styles.menuWrap, panel: styles.menuPanel, items: styles.menuItems }}
        >
          {(close) => (
            <>
              {!a.enabled || a.needs_reapproval ? (
                <button type="button" role="menuitem" className={styles.menuItem} onClick={() => { close(); onEnable(); }}>
                  {a.needs_reapproval ? t("automations.row.approve") : t("automations.row.enable")}
                </button>
              ) : null}
              {a.enabled && !a.needs_reapproval && (a.paused ? (
                <button type="button" role="menuitem" className={styles.menuItem} onClick={() => { close(); onVerb("resume", keep("automations.list.resumed", { name: a.name })); }}>
                  {t("automations.why.resume")}
                </button>
              ) : (
                <button type="button" role="menuitem" className={styles.menuItem} onClick={() => { close(); onVerb("pause", keep("automations.list.paused", { name: a.name })); }}>
                  {t("automations.row.pause")}
                </button>
              ))}
              {a.enabled && (
                <button type="button" role="menuitem" className={styles.menuItem} onClick={() => { close(); onVerb("disable", keep("automations.list.off", { name: a.name })); }}>
                  {t("automations.row.turnOff")}
                </button>
              )}
              <button type="button" role="menuitem" className={styles.menuItem} onClick={() => { close(); onEdit(); }}>
                {t("automations.why.edit")}
              </button>
              <button type="button" role="menuitem" className={styles.menuItem} onClick={() => { close(); onDuplicate(); }}>
                {t("automations.row.duplicate")}
              </button>
              <button type="button" role="menuitem" className={`${styles.menuItem} ${styles.menuDanger}`} onClick={() => { close(); onDelete(); }}>
                {t("automations.row.delete")}
              </button>
            </>
          )}
        </AnchoredMenu>
      </div>
    </div>
  );
}
