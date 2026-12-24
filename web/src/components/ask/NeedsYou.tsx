import { Info } from "lucide-react";
import { useState } from "react";
import { Link } from "react-router-dom";
import { useBrand } from "../../app/brand";
import { ApiError, api } from "../../lib/api";
import { relTime } from "../../lib/format";
import { rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { AgentReport, NeedsYouRow } from "../../types/api";
import { Loader } from "../hud/Loader";
import { Led } from "../hud/Meters";
import s from "./AskHome.module.css";
import { KIND_LABEL, approveLabel, sessionRoute } from "./needsYouLabels";
import { pendReport, releaseReport, reportLock, settleReport, useReportLock } from "./reportLocks";
import type { NeedsYouState } from "./useNeedsYou";

/** NEEDS YOU on the Ask page (#1086): sessions no mission holds that need the operator, newest
 *  first, filterable by agent and project. Only sessions that need you are listed.
 *
 *  A row's Approve sends the decision UNEDITED and always names what it does; to read first, edit
 *  a text decision, pick among a menu's options or dismiss, the operator opens ⓘ. Nothing here
 *  mounts a terminal: approving from a row attaches no viewer, so it cannot refuse the way the
 *  session pane's strip did (#1049). Every string that came from an agent is rendered as TEXT. */
export function NeedsYou({
  state,
  facets,
  engine,
  project,
  onEngine,
  onProject,
  onDetails,
  onChanged,
}: {
  state: NeedsYouState;
  /** The last known filter options — kept across filter changes (see `useNeedsYou`). */
  facets: { engines: string[]; projects: { id: string; name: string }[] } | null;
  engine: string;
  project: string;
  onEngine: (v: string) => void;
  onProject: (v: string) => void;
  /** Open a row's details. ``shownReportId``: the agent's report the row DISPLAYS, so a
   *  dismissal from the details covers that report and never one it didn't show (#1882). */
  onDetails: (id: string, shownReportId?: string | null) => void;
  /** A decision was settled from a row (or Retry was pressed): re-read the list. */
  onChanged: () => void;
}) {
  const t = useT();
  const data = state.data;
  const filtered = Boolean(engine || project);
  const count = state.status === "ok" ? data?.total ?? 0 : null;

  return (
    <section className={s.sec} aria-labelledby="needs-you-h" data-testid="needs-you">
      <div className={s.head}>
        <span className={s.sq} aria-hidden="true" />
        <h2 id="needs-you-h" className={s.title}>
          {count !== null ? t("needsYou.list.titleCount", { n: String(count) }) : t("needsYou.list.title")}
        </h2>
        <span className={s.meta}>
          {state.status === "loading"
            ? t("needsYou.list.reading")
            : filtered
              ? t("needsYou.list.inFilters")
              : t("needsYou.list.metaAll")}
        </span>
        <div className={s.headEnd}>
          <select
            className={s.select}
            aria-label={t("needsYou.filter.agent")}
            value={engine}
            onChange={(e) => onEngine(e.target.value)}
          >
            <option value="">{t("needsYou.filter.agentAll")}</option>
            {(facets?.engines ?? (engine ? [engine] : [])).map((e) => (
              <option key={e} value={e}>
                {e}
              </option>
            ))}
          </select>
          <select
            className={s.select}
            aria-label={t("needsYou.filter.project")}
            value={project}
            onChange={(e) => onProject(e.target.value)}
          >
            <option value="">{t("needsYou.filter.projectAll")}</option>
            {(facets?.projects ?? []).map((p) => (
              <option key={p.id} value={p.id}>
                {p.name || p.id}
              </option>
            ))}
          </select>
          {filtered ? (
            <button
              type="button"
              className={s.btn}
              onClick={() => {
                onEngine("");
                onProject("");
              }}
            >
              {t("needsYou.filter.clear")}
            </button>
          ) : null}
        </div>
      </div>
      <Body state={state} filtered={filtered} onDetails={onDetails} onChanged={onChanged} />
    </section>
  );
}

function Body({
  state,
  filtered,
  onDetails,
  onChanged,
}: {
  state: NeedsYouState;
  filtered: boolean;
  onDetails: (id: string, shownReportId?: string | null) => void;
  onChanged: () => void;
}) {
  const t = useT();
  if (state.status === "loading" && !state.data) {
    return <Loader kind="acquire" label={t("needsYou.list.acquiring")} className={s.loading} />;
  }
  if (state.status === "error" && !state.data) {
    // A failed read is NEVER drawn as "nothing needs you": that would be a claim we cannot make.
    return (
      <p className={`${s.note} ${s.err}`} role="alert" data-testid="needs-you-error">
        {t("needsYou.list.readFailed")}{" "}
        <button type="button" className={s.btn} onClick={onChanged}>
          {t("needsYou.common.retry")}
        </button>
      </p>
    );
  }
  const rows = state.data?.rows ?? [];
  // A failed REFRESH is handled before "empty" (review 5184): an earlier empty read followed by a
  // failure must never keep claiming "Nothing needs you" — that is exactly the claim we can no
  // longer make.
  const refreshFailed =
    state.status === "error" ? (
      <p className={`${s.note} ${s.err}`} role="alert" data-testid="needs-you-refresh-error">
        {rows.length ? t("needsYou.list.refreshFailedRows") : t("needsYou.list.refreshFailedEmpty")}{" "}
        <button type="button" className={s.btn} onClick={onChanged}>
          {t("needsYou.common.retry")}
        </button>
      </p>
    ) : null;
  if (rows.length === 0) {
    return (
      refreshFailed ?? (
        <p className={s.note} data-testid="needs-you-empty">
          {filtered ? t("needsYou.list.emptyFiltered") : t("needsYou.list.empty")}
        </p>
      )
    );
  }
  return (
    <div>
      {refreshFailed}
      {rows.map((r) => (
        // Keyed by the REPORT too (#1882): a row whose report was replaced is a new row — a tap
        // still in flight for the old report keeps no "Sending…" here and its late result or
        // error is dropped with the old row, never shown against the new report.
        <Row
          key={r.report ? `${r.id}:${r.report.id}` : r.id}
          row={r}
          onDetails={onDetails}
          onChanged={onChanged}
        />
      ))}
      {state.data?.truncated ? (
        <p className={s.note}>
          {t("needsYou.list.truncated", { shown: String(rows.length), total: String(state.data.total) })}
        </p>
      ) : null}
    </div>
  );
}

function Row({
  row,
  onDetails,
  onChanged,
}: {
  row: NeedsYouRow;
  onDetails: (id: string, shownReportId?: string | null) => void;
  onChanged: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<RowError | null>(null);
  const label = approveLabel(row.action, row.menu);

  const approve = async () => {
    if (!row.action || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.approveAction(row.action.id);
      onChanged();
    } catch (e) {
      setError({
        text:
          e instanceof ApiError && e.status === 409
            ? keep("needsYou.row.moved")
            : e instanceof Error
              ? e.message
              : keep("needsYou.row.failed"),
      });
    } finally {
      setBusy(false);
    }
  };

  // An agent's own report (#1882) is drawn as its words, with its options, when the row carries
  // no pending decision of its own (a pending decision is what the row's controls settle).
  const report = !row.action && row.report ? row.report : null;
  // A tap that may have been sent says so on EVERY row showing that report (#1889) — one remounted
  // while it was pending included: the warning lives with the shared lock (`reportLocks`), which
  // this row observes, not only in the state of the row that made the request.
  const lock = useReportLock(report?.id ?? null);
  const shown = error ?? (lock?.state === "settled" ? lock.note : null);

  const dismissReport = async () => {
    if (!report || busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.dismissReport(row.id, report.id);
      onChanged();
    } catch (e) {
      setError({ text: e instanceof Error ? e.message : keep("needsYou.row.failed") });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={s.row}
      data-testid="needs-you-row"
      data-session={row.id}
      data-kind={row.kind}
    >
      <Led tone="att" label={t("needsYou.list.title")} className={s.led} />
      <div>
        <Link className={s.rowTitle} to={sessionRoute(row.id)}>
          {row.title || row.id}
        </Link>
        <div className={s.rowMeta}>
          {row.engine}
          {row.project.name ? ` · ${row.project.name}` : ""} · {relTime(row.since)}
        </div>
        {report ? (
          <>
            <div className={s.why}>
              <span className={s.kind}>{KIND_LABEL[row.kind] ?? row.kind}</span>
            </div>
            <ReportBody
              row={row}
              report={report}
              busy={busy}
              setBusy={setBusy}
              setError={setError}
              onChanged={onChanged}
            />
          </>
        ) : (
          <div className={s.why}>
            <span className={s.kind}>{KIND_LABEL[row.kind] ?? row.kind}</span>
            {row.reason || row.action?.rationale || row.summary || t("needsYou.row.waiting")}
          </div>
        )}
        {shown ? (
          <div className={s.rowErr} role="alert" data-testid="needs-you-row-error">
            {said(t, shown.text)}
            {shown.open ? (
              <>
                {" "}
                <Link className={s.reportOpen} to={sessionRoute(row.id)}>
                  {t("needsYou.row.openSession")}
                </Link>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
      <div className={s.ctl}>
        {report ? (
          <button
            type="button"
            className={`${s.quiet} ${s.reportDismiss}`}
            disabled={busy}
            onClick={() => void dismissReport()}
            data-testid="needs-you-report-dismiss"
          >
            {/* ENDS the agent's report (#1882) — not the screen "hide" Details offers. */}
            {t("needsYou.row.dismissReport")}
          </button>
        ) : null}
        {label ? (
          <button
            type="button"
            className={s.primary}
            disabled={busy}
            onClick={() => void approve()}
            data-testid="needs-you-approve"
          >
            {busy ? t("needsYou.row.sending") : label}
          </button>
        ) : null}
        <button
          type="button"
          className={s.icon}
          aria-label={t("needsYou.row.detailsFor", { title: row.title || row.id })}
          title={t("needsYou.row.details")}
          onClick={() => onDetails(row.id, report?.id ?? null)}
          data-testid="needs-you-details"
        >
          <Info size={16} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

/** The agent's own report (#1882): its words, framed as unchecked agent text (rendered as TEXT,
 *  never markup), and for a decision its numbered options. A tap on an option IS the approval:
 *  the server types exactly `Decision: <option>` into the session, or refuses when the report or
 *  its launch moved on. When delivery is impossible the options are disabled, with the server's
 *  reason and a way to the session. */
function ReportBody({
  row,
  report,
  busy,
  setBusy,
  setError,
  onChanged,
}: {
  row: NeedsYouRow;
  report: AgentReport;
  busy: boolean;
  setBusy: (v: boolean) => void;
  setError: (v: RowError | null) => void;
  onChanged: () => void;
}) {
  const t = useT();
  const brand = useBrand();
  const [sending, setSending] = useState<number | null>(null);
  // A tap that may have reached the agent LOCKS this report's options (#1882, Hermes on #1884):
  // only an explicit "nothing was sent" (or a refusal the server gave before anything was minted)
  // gives them back. The lock is kept by report id OUTSIDE this component and observed (#1889): it
  // is taken BEFORE the request starts, so a row remounted from the retained list while the tap is
  // pending — a filter change, a navigation — is locked too, and follows the tap as it settles. A
  // newer report has its own id and starts unlocked.
  const locked = useReportLock(report.id) !== undefined;
  const options = report.state === "needs_decision" ? report.options ?? [] : [];
  const answer = row.report_answer ?? { available: false, reason: "" };
  const reasonId = `report-reason-${row.id}`;

  const pick = async (n: number) => {
    if (busy || reportLock(report.id) !== undefined || !answer.available) return;
    pendReport(report.id); // locked from HERE, before a byte of the request leaves
    setBusy(true);
    setSending(n);
    setError(null);
    let reopen = false;
    let note: RowError | null = null;
    try {
      const done = await api.answerReport(row.id, report.id, n);
      // Success only for `delivered`: the server answers 200 for an attempted write too.
      if (done.outcome === "uncertain") {
        note = { text: uncertain(), open: true };
      } else if (done.outcome === "stale") {
        reopen = true;
        note = {
          text: keep("needsYou.report.stale"),
          open: true,
        };
      }
      if (note) setError(note);
      onChanged();
    } catch (e) {
      note = reportRefusal(e, brand.name);
      reopen = note.reopen === true;
      setError(note);
    } finally {
      if (reopen) releaseReport(report.id);
      else settleReport(report.id, note ? { text: note.text, open: note.open } : null);
      setSending(null);
      setBusy(false);
    }
  };

  return (
    <div className={s.report} data-testid="needs-you-report">
      <div className={s.reportQuote}>
        <div className={s.reportLab}>
          {rich(t("needsYou.report.says"), [(x) => <span className={s.reportLabNote}>{x}</span>])}
        </div>
        <p className={s.reportSummary} data-testid="needs-you-report-summary">
          {report.summary}
        </p>
        {report.question ? (
          <p className={s.reportQuestion} data-testid="needs-you-report-question">
            {report.question}
          </p>
        ) : null}
      </div>
      {options.length ? (
        <>
          <div className={s.reportOpts} role="group" aria-label={t("needsYou.report.options")}>
            {options.map((label, i) => (
              <button
                key={`${i}-${label}`}
                type="button"
                className={s.reportOpt}
                disabled={busy || locked || !answer.available}
                aria-describedby={answer.available ? undefined : reasonId}
                onClick={() => void pick(i + 1)}
                data-testid="needs-you-report-option"
              >
                <span className={s.reportOptNum} aria-hidden="true">
                  {i + 1}
                </span>
                <span className={s.reportOptLabel}>
                  {sending === i + 1 ? t("needsYou.row.sending") : label}
                </span>
              </button>
            ))}
          </div>
          {answer.available ? (
            <p className={s.reportHint}>
              {rich(t("needsYou.report.hint"), [(x) => <code>{x}</code>])}
            </p>
          ) : (
            <p className={s.reportHint} id={reasonId} data-testid="needs-you-report-reason">
              {answer.reason}{" "}
              <Link className={s.reportOpen} to={sessionRoute(row.id)}>
                {t("needsYou.row.openSession")}
              </Link>
            </p>
          )}
        </>
      ) : null}
    </div>
  );
}

/** An answer whose write was attempted and not confirmed, or one already sent: never "sent",
 *  never "nothing was sent". */
const uncertain = (): Said => keep("needsYou.report.uncertain");

/** A row's error line; ``open`` adds the way to the session; ``reopen``: the tap provably sent
 *  nothing, so the report's options may be offered again. */
type RowError = { text: Said; open?: boolean; reopen?: boolean };

/** What a refused option tap tells the Commander (#1882). The server says WHICH refusal it is:
 *  only `stale` proves nothing was typed, so only it may say "Nothing was sent" and give the
 *  options back; `spent` / `uncertain` mean an answer may already have been sent, so the session
 *  must be checked first; `unknown` (a store can't be read) claims neither. A failure where the
 *  request may have reached the server — the network, a lost response, a 5xx or a 409 without a
 *  code — is treated as possibly sent. A refusal the server gives before anything is minted (a
 *  4xx other than 409) sends nothing. */
function reportRefusal(e: unknown, product: string): RowError {
  if (!(e instanceof ApiError)) {
    // No answer from the server: the request may have reached it and been typed.
    return {
      text: keep("needsYou.report.dropped", { product }),
      open: true,
    };
  }
  const code = (e.record as { code?: unknown } | undefined)?.code;
  if (code === "unknown") {
    // Whether an earlier answer was sent can't be read: refused, and claims neither.
    return { text: keep("needsYou.report.unknown", { reason: e.message }), open: true };
  }
  if (e.status === 409 && code === "stale") {
    return {
      text: e.message
        ? keep("needsYou.report.staleReason", { reason: e.message })
        : keep("needsYou.report.staleMoved"),
      open: true,
      reopen: true,
    };
  }
  if (code === "spent" || code === "uncertain") {
    return {
      text: keep("needsYou.report.spent"),
      open: true,
    };
  }
  if (e.status >= 400 && e.status < 500 && e.status !== 409) {
    return { text: e.message, reopen: true };
  }
  return { text: uncertain(), open: true };
}
