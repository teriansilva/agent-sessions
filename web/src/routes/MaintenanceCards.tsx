import { Archive, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  api,
  ApiError,
  type CompactInfo,
  type CompactJob,
  type PruneSchedule,
  type PruneScheduleRun,
  type PruneScheduleSettings,
  type PruneSessionsPreview,
} from "../lib/api";
import styles from "./Settings.module.css";
import { engineLabel, useEngineRoster } from "../app/engineRoster";

/** Settings → Maintenance (#993): archive missions, prune caches, and compact each engine store that
 *  selects the sqlite-vacuum maintenance kind (#853 P4 — opencode's database today).
 *
 *  Both cards show a dry run before anything runs, confirm in place naming the side effects, and
 *  report skips and failures on their own lines rather than folding them into a success. The
 *  server runs every maintenance job through one runner, so a submission while another job runs
 *  is refused (409) — the copy says so and asks for a retry; nothing is queued.
 *
 *  Two rules the review (#1000) made explicit:
 *
 *  * **A busy snapshot is not a dead end.** Seeing another job disables the action, so the card
 *    polls while busy and always offers Refresh — it recovers in place when the job ends, with no
 *    navigation or remount.
 *  * **An unmeasured category is never submitted as zero.** A category whose dry run errored says
 *    so, and while it is selected the action is blocked: a confirmation that totals only the
 *    measured categories must not delete the contents of one nobody counted. */

type PruneInfo = Awaited<ReturnType<typeof api.pruneInfo>>;
type PruneCategory = Parameters<typeof api.prune>[0][number];
type MissionsInfo = Awaited<ReturnType<typeof api.archiveOldMissionsInfo>>;

type Tone = "up" | "idle" | "down" | "attention";
interface ResultLine {
  tone: Tone;
  text: string;
}

/** A dry run is usable only when its body actually carries the fields the card totals. A 200
 *  whose body does not — a version-skewed server, a stub answering every unknown route — takes
 *  the same path as a rejected dry run: "couldn't measure", the action blocked, Refresh offered.
 *  Reading straight through such a body threw inside render (`info.categories[…]`,
 *  `info.unresolved.length`) and took the whole Settings route down to its error boundary,
 *  detaching every control in the panel — including the older cards' buttons. Absence of
 *  evidence stays distinct from a measured zero. */
function usablePruneInfo(r: PruneInfo): boolean {
  return !!r && typeof r.categories === "object" && r.categories !== null;
}

function usableMissionsInfo(r: MissionsInfo): boolean {
  return (
    !!r &&
    typeof r.eligible === "number" &&
    typeof r.sessions === "number" &&
    typeof r.live_sessions === "number" &&
    Array.isArray(r.unresolved)
  );
}

const MAINTENANCE_BUSY_COPY =
  "Another maintenance job is running — unavailable; retry when maintenance finishes.";

const DAYS_MAX = 3650;
/** How often a card re-asks while another job holds the runner. */
const BUSY_POLL_MS = 3000;
/** How often the open card re-reads the schedule (#1042) while nothing runs — the lightweight
 *  GET, never the measurements — so an unattended run, and its end, show without a reload. */
const SCHEDULE_POLL_MS = 30_000;
/** The runner job a scheduled run holds (`prune_loop.JOB`). */
const SCHEDULE_JOB = "schedule";

/** Bytes for small figures too (a socket is 0 B) — `humanBytes` starts at MB. */
function compactBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "—";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n.toLocaleString()} ${n === 1 ? one : many}`;

function ResultLines({ lines }: { lines: ResultLine[] }) {
  return (
    <ul className={styles.resultList} aria-live="polite">
      {lines.map((l, i) => (
        <li key={i} className={styles.resultLine} data-tone={l.tone}>
          <span className={`hud-led ${l.tone}`} aria-hidden="true" />
          <span>{l.text}</span>
        </li>
      ))}
    </ul>
  );
}

function busyLine(job: string | undefined): ResultLine {
  return {
    tone: "attention",
    text: job
      ? `A maintenance job is running (${job === SCHEDULE_JOB ? "the schedule" : job}) — unavailable; retry when maintenance finishes.`
      : MAINTENANCE_BUSY_COPY,
  };
}

function RefreshButton({ onClick, label }: { onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      className={`${styles.secBtnGhost} ${styles.actionBtn}`}
      onClick={onClick}
      aria-label={label}
    >
      <RefreshCw size={16} /> Refresh
    </button>
  );
}

/** Archive old missions (#993): finished missions older than N days, with their sessions. A
 *  running mission is never touched; a mission with an unresolved turn is skipped by the server's
 *  own fence and reported as such. Reversible — archived missions can be unarchived. */
export function ArchiveMissionsCard() {
  const [days, setDays] = useState(30);
  const [fetched, setFetched] = useState<{ days: number; info: MissionsInfo } | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [reload, setReload] = useState(0);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ResultLine[] | null>(null);

  const valid = Number.isInteger(days) && days >= 1 && days <= DAYS_MAX;

  useEffect(() => {
    if (!valid) return;
    let cancelled = false;
    api
      .archiveOldMissionsInfo(days)
      .then((r) => {
        if (cancelled) return;
        if (!usableMissionsInfo(r)) {
          setFetched(null);
          setLoadError(true);
          return;
        }
        setLoadError(false);
        setFetched({ days, info: r });
      })
      .catch(() => {
        if (cancelled) return;
        setFetched(null);
        setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [days, valid, reload]);

  // Only a dry run for the age currently in the field counts; an invalid or not-yet-fetched age
  // shows nothing rather than another age's numbers.
  const info: MissionsInfo | null =
    valid && fetched !== null && fetched.days === days ? fetched.info : null;
  const runner = info?.runner ?? null;

  // While another job holds the runner, keep asking: the card must come back on its own.
  useEffect(() => {
    if (!runner) return;
    const t = setInterval(() => setReload((n) => n + 1), BUSY_POLL_MS);
    return () => clearInterval(t);
  }, [runner]);

  const run = async () => {
    setBusy(true);
    setResult(null);
    try {
      const r = await api.archiveOldMissions(days);
      const lines: ResultLine[] = [
        {
          tone: "up",
          text:
            `Archived ${plural(r.archived, "mission")} and ${plural(r.sessions_archived, "of their sessions", "of their sessions")}; ` +
            `stopped ${plural(r.terminals_stopped, "live terminal")}. Transcripts are kept.`,
        },
      ];
      for (const s of r.skipped) {
        lines.push({ tone: "idle", text: `Skipped mission ${s.mission_id}: ${s.reason}` });
      }
      for (const f of r.failed) {
        lines.push({
          tone: "down",
          text: f.session_key
            ? `Session ${f.session_key} was not archived (mission ${f.mission_id} is archived): ${f.reason}`
            : `Mission ${f.mission_id} was not archived: ${f.reason}`,
        });
      }
      setResult(lines);
    } catch (e) {
      setResult([
        e instanceof ApiError && e.status === 409
          ? busyLine((e.record as { busy?: { job?: string } } | undefined)?.busy?.job)
          : { tone: "down", text: "Couldn’t archive missions — please try again." },
      ]);
    } finally {
      setBusy(false);
      setConfirming(false);
      setReload((n) => n + 1);
    }
  };

  const eligible = info?.eligible ?? 0;
  const unresolved = info?.unresolved.length ?? 0;

  return (
    <section className={styles.section} aria-labelledby="missions-archive-h">
      <h2 id="missions-archive-h">Archive old missions</h2>
      <p className={styles.hint}>
        Archive finished missions (done, failed or abandoned). Their sessions
        are archived with them: live terminals are stopped, transcripts are
        kept. A mission with an unresolved turn is skipped. Archived missions
        can be unarchived.
      </p>
      {confirming && info ? (
        <div>
          <p className={styles.confirmText}>
            Archive {plural(eligible, "mission")} older than {plural(days, "day")}?
          </p>
          <p className={styles.hint}>
            {plural(info.sessions, "session")} {info.sessions === 1 ? "is" : "are"}{" "}
            archived with them and {plural(info.live_sessions, "live terminal")}{" "}
            will be stopped; transcripts are kept.
            {unresolved
              ? ` ${plural(unresolved, "mission")} with an unresolved turn will be skipped.`
              : ""}
          </p>
          <span className={styles.confirmRow}>
            <button
              type="button"
              className={`${styles.danger} ${styles.actionBtn}`}
              disabled={busy}
              onClick={() => void run()}
            >
              <Archive size={16} /> {busy ? "Archiving…" : "Confirm mission archive"}
            </button>
            <button
              type="button"
              className={`${styles.secBtnGhost} ${styles.actionBtn}`}
              onClick={() => setConfirming(false)}
              disabled={busy}
            >
              Cancel
            </button>
          </span>
        </div>
      ) : (
        <div className={styles.cleanupRow}>
          <label className={styles.cleanupLabel}>
            Older than
            <input
              className={styles.hoursInput}
              type="number"
              min={1}
              max={DAYS_MAX}
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
              aria-label="Mission age in days"
            />
            days
          </label>
          <button
            type="button"
            className={`${styles.secBtnGhost} ${styles.actionBtn}`}
            disabled={!valid || !info || eligible === 0 || busy || runner !== null}
            onClick={() => {
              setResult(null);
              setConfirming(true);
            }}
          >
            <Archive size={16} /> Archive old missions ({eligible})
          </button>
          {(runner !== null || loadError) && (
            <RefreshButton
              onClick={() => setReload((n) => n + 1)}
              label="Refresh the mission counts"
            />
          )}
          {info && (
            <span className={styles.inlineHint}>
              {plural(info.sessions, "session")} · {info.live_sessions.toLocaleString()} live
            </span>
          )}
        </div>
      )}
      {loadError && (
        <ResultLines
          lines={[
            {
              tone: "down",
              // A refresh that failed AFTER a run must not deny what that run did (#1000).
              text: result
                ? "Couldn’t refresh the counts — the result above still stands."
                : "Couldn’t count missions (dry run failed). Nothing was archived.",
            },
          ]}
        />
      )}
      {runner && !confirming && <ResultLines lines={[busyLine(runner.job)]} />}
      {info && eligible === 0 && !loadError && !runner && (
        <p className={styles.hint}>No finished missions older than {plural(days, "day")}.</p>
      )}
      {result && <ResultLines lines={result} />}
    </section>
  );
}

const CATEGORIES: { id: PruneCategory; label: string; hint: string }[] = [
  {
    id: "stale_sockets",
    label: "Stale terminal sockets",
    hint: "No live session behind them. A socket a live session holds is never touched.",
  },
  {
    id: "archived_scrollback",
    label: "Archived sessions’ scrollback",
    hint: "Same as Scrollback cache → Clear archived sessions’ cache.",
  },
  {
    // #2415: a worker dir is removed only when its worker is proved stopped and no session
    // record names it; every check is the server's (`native_gc.py`).
    id: "native_worker_state",
    label: "Ended agent worker records",
    hint: "State of API-agent workers proved stopped that no session still names. Conversations and their history stay.",
  },
];

const labelOf = (id: string) => CATEGORIES.find((c) => c.id === id)?.label ?? id;

// ---- SCHEDULE (#1042) ----------------------------------------------------------------------

const INTERVAL_MAX = 168;

/** The schedule's own short names (the reviewed boards'), distinct from the cache rows above so
 *  no two controls in the card share an accessible name. */
const SCHEDULE_LABEL: Record<PruneCategory, string> = {
  stale_sockets: "Stale sockets",
  archived_scrollback: "Archived scrollback",
  native_worker_state: "Ended worker records",
};

/** What one schedule change authorizes, line by line — the consent shows ALL of it. */
const CONSENT_COPY: Record<PruneCategory, string> = {
  stale_sockets: "remove stale terminal sockets",
  archived_scrollback: "remove archived sessions’ scrollback",
  native_worker_state:
    "remove ended agent worker records (worker proved stopped, named by no session)",
};

function settingsOf(s: PruneScheduleSettings): PruneScheduleSettings {
  return {
    enabled: s.enabled,
    interval_hours: s.interval_hours,
    // The server stores categories in its fixed order; compare in that order too.
    categories: CATEGORIES.map((c) => c.id).filter((id) => s.categories.includes(id)),
    compact: s.compact,
    mission_archive_days: s.mission_archive_days,
    session_archive_days: s.session_archive_days ?? null,
  };
}

const sameSettings = (a: PruneScheduleSettings, b: PruneScheduleSettings) =>
  JSON.stringify(settingsOf(a)) === JSON.stringify(settingsOf(b));

/** Setting an age, or lowering it, reaches more; null is off. */
const lowers = (before: number | null, after: number | null) =>
  after !== null && (before === null || after < before);

/** Mirrors `maintenance_schedule.wider` — the server decides; this only opens the consent first. */
function widens(before: PruneScheduleSettings, after: PruneScheduleSettings): boolean {
  const oldAge = before.mission_archive_days;
  const age = after.mission_archive_days;
  return (
    (after.enabled && !before.enabled) ||
    after.categories.some((c) => !before.categories.includes(c)) ||
    (after.compact && !before.compact) ||
    (age !== null && (oldAge === null || age < oldAge)) ||
    lowers(before.session_archive_days, after.session_archive_days) ||
    after.interval_hours < before.interval_hours
  );
}

function usableSchedule(s: PruneSchedule | null | undefined): s is PruneSchedule {
  return (
    !!s &&
    !s.unreadable &&
    typeof s.enabled === "boolean" &&
    typeof s.interval_hours === "number" &&
    Array.isArray(s.categories) &&
    typeof s.compact === "boolean" &&
    typeof s.loop_enabled === "boolean" &&
    (s.last_run === null || (typeof s.last_run === "object" && !!s.last_run.steps))
  );
}

const validInterval = (n: number) => Number.isInteger(n) && n >= 1 && n <= INTERVAL_MAX;
const validDays = (n: number | null) =>
  n === null || (Number.isInteger(n) && n >= 1 && n <= DAYS_MAX);

/** DRY RUN for #2415's idle-session archive, or what is known about it. */
function sessionsPreviewText(p: PruneSessionsPreview | null | undefined, days: number): string {
  if (!p || p.days !== days) return "Dry run // counting…";
  if (p.error) return "Dry run // couldn’t count the sessions";
  const parts = [`${(p.eligible ?? 0).toLocaleString()} eligible`];
  if (p.running_skipped) parts.push(`${p.running_skipped.toLocaleString()} running, skipped`);
  if (p.unknown_skipped) parts.push(`${p.unknown_skipped.toLocaleString()} unknown, skipped`);
  if (p.mission_skipped) parts.push(`${p.mission_skipped.toLocaleString()} in missions, skipped`);
  return `Dry run // ${parts.join(" · ")}`;
}

function at(ts: number): string {
  return new Date(ts * 1000).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function inTime(ts: number, now: number): string {
  const s = ts - now;
  if (s <= 0) return "Due now";
  if (s < 3600) return `in ${Math.max(1, Math.round(s / 60))} min`;
  if (s < 48 * 3600) return `in ${Math.round(s / 3600)} h`;
  return `in ${Math.round(s / 86400)} days`;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const list = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);

/** LAST RUN, step by step. A skip never reads as success and a failure is never counted as freed;
 *  `interrupted` says nothing was rolled back. */
function runLines(run: PruneScheduleRun): ResultLine[] {
  const lines: ResultLine[] = [];
  const { caches, missions, compact } = run.steps;
  if (run.state === "running") {
    lines.push({
      tone: "attention",
      text: `Running since ${at(run.started_at)} — its result appears here when it finishes.`,
    });
  }
  if (caches.result) {
    const r = caches.result;
    lines.push({
      tone: "up",
      text: `Removed ${plural(num(r.removed), "item")} (${compactBytes(num(r.bytes_freed))} freed).`,
    });
    for (const s of list(r.skipped)) {
      lines.push({
        tone: "idle",
        text: `Skipped ${num(s.count).toLocaleString()} (${labelOf(String(s.category))}): ${String(s.reason)}.`,
      });
    }
    const failed = num(r.failed_total) || list(r.failed).length;
    if (failed) {
      const first = list(r.failed)[0];
      lines.push({
        tone: "down",
        text: `Couldn’t remove ${plural(failed, "item")}${first ? ` — ${String(first.item)}: ${String(first.reason)}` : ""}.`,
      });
    }
  }
  if (missions.result) {
    const r = missions.result;
    lines.push({
      tone: "up",
      text: `Archived ${plural(num(r.archived), "mission")} and ${plural(num(r.sessions_archived), "session")}.`,
    });
    const skipped = num(r.skipped_total) || list(r.skipped).length;
    if (skipped) {
      lines.push({ tone: "idle", text: `Skipped ${plural(skipped, "mission")}: still in use.` });
    }
    const failed = num(r.failed_total) || list(r.failed).length;
    if (failed) {
      lines.push({ tone: "down", text: `${plural(failed, "mission archive failure")}.` });
    }
    if (num(r.not_started)) {
      lines.push({
        tone: "attention",
        text: `${plural(num(r.not_started), "mission")} not started — the run was stopping.`,
      });
    }
  }
  const sessions = run.steps.sessions;
  if (sessions?.result) {
    const r = sessions.result;
    lines.push({
      tone: "up",
      text: `Archived ${plural(num(r.archived), "idle session")}.`,
    });
    for (const s of list(r.skipped)) {
      lines.push({
        tone: "idle",
        text: `Skipped ${plural(num(s.count), "session")}: ${String(s.reason)}.`,
      });
    }
    const failed = list(r.failed).length;
    if (failed) {
      lines.push({ tone: "down", text: `${plural(failed, "session")} could not be archived.` });
    }
    if (num(r.not_started)) {
      lines.push({
        tone: "attention",
        text: `${plural(num(r.not_started), "session")} not reached — the run was stopping.`,
      });
    }
  }
  if (compact.state === "skipped") {
    const b = list(compact.result?.blockers)[0];
    lines.push({
      tone: "idle",
      text: `Compaction skipped: ${b ? String(b.detail) : compact.detail ?? "not admitted"}`,
    });
  } else if (compact.result?.vacuum === "done") {
    // VACUUM committed, whatever the step's state says afterwards: never hidden, never undone.
    lines.push(...vacuumDoneLines(compact.result));
  } else if (
    compact.state === "failed" ||
    compact.state === "interrupted" ||
    (compact.state === "done" && compact.result)
  ) {
    lines.push({
      tone: "down",
      text:
        compact.result?.vacuum === "rolled_back"
          ? "Compaction stopped: VACUUM rolled back, nothing in the database changed."
          : "Compaction did not finish; its outcome is unknown.",
    });
  }
  for (const [name, step] of Object.entries(run.steps)) {
    if (!step) continue;
    if (step.state === "failed" && !step.result) {
      lines.push({ tone: "down", text: `${STEP_LABEL[name]} failed: ${step.detail ?? "unknown"}` });
    } else if (step.state === "interrupted" && !step.result) {
      lines.push({
        tone: "attention",
        text: `${STEP_LABEL[name]} was cut short; its outcome was not recorded.`,
      });
    } else if (step.state === "not_started") {
      lines.push({ tone: "idle", text: `${STEP_LABEL[name]} did not start.` });
    }
  }
  if (run.state === "interrupted") {
    lines.push({
      tone: "attention",
      text: "Interrupted: the run stopped before it finished. Nothing was rolled back — what finished stays done, and a mission archive that had started finishes on its own when BattleLab starts.",
    });
  }
  return lines;
}

/** A committed VACUUM and its WAL checkpoint, each said on its own (#1042): the checkpoint can
 *  fail or be deferred after VACUUM committed, and unknown byte accounting is said as unknown.
 *  Shared by the manual card and the schedule's LAST RUN. */
function vacuumDoneLines(result: { checkpoint?: unknown; bytes_freed?: unknown }): ResultLine[] {
  const freed = result.bytes_freed;
  const lines: ResultLine[] = [
    {
      tone: "up",
      text: `Compaction completed. ${typeof freed === "number" ? `${compactBytes(freed)} reclaimed.` : "Reclaimed space could not be measured."}`,
    },
  ];
  if (result.checkpoint === "done") lines.push({ tone: "up", text: "WAL checkpoint completed." });
  else if (result.checkpoint === "deferred" || result.checkpoint === "failed")
    lines.push({
      tone: "attention",
      text: `WAL checkpoint ${result.checkpoint}. Compaction remains complete; the WAL may shrink after a later successful truncating checkpoint.`,
    });
  else
    lines.push({
      tone: "attention",
      text: "The WAL checkpoint’s outcome is unknown. Compaction remains complete.",
    });
  return lines;
}

const STEP_LABEL: Record<string, string> = {
  caches: "Cache pruning",
  missions: "Mission archival",
  sessions: "Session archival",
  compact: "Compaction",
};

/** SCHEDULE (#1042): off by default. Turning it on, or widening it, opens a confirmation that
 *  lists EVERYTHING the schedule will then do unattended — the server refuses the save without
 *  it. Narrowing and turning off save at once. */
function ScheduleSection({
  schedule,
  sessionsPreview,
  onPreview,
  onSaved,
}: {
  sessionsPreview: PruneSessionsPreview | null | undefined;
  /** Ask the dry run to count idle sessions for an unsaved age (#2415). */
  onPreview: (days: number) => void;
  /** `undefined` while the first read is in flight; `null` when it failed or carried none. */
  schedule: PruneSchedule | null | undefined;
  onSaved: (
    s: PruneSchedule,
    runner: { job: string; started_at: number | null } | null,
  ) => void;
}) {
  const usable = usableSchedule(schedule);
  const saved = usable ? settingsOf(schedule) : null;
  const [draft, setDraft] = useState<PruneScheduleSettings | null>(null);
  const [consenting, setConsenting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<ResultLine | null>(null);
  const [now, setNow] = useState(() => Date.now() / 1000);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now() / 1000), 30_000);
    return () => clearInterval(t);
  }, []);

  // The idle-session dry run follows the age being edited, debounced; never for an invalid age.
  const wantedDays = (draft ?? schedule ?? null)?.session_archive_days ?? null;
  const previewedDays = sessionsPreview?.days ?? null;
  useEffect(() => {
    if (wantedDays === null || !validDays(wantedDays) || wantedDays === previewedDays) return;
    const t = setTimeout(() => onPreview(wantedDays), 400);
    return () => clearTimeout(t);
  }, [wantedDays, previewedDays, onPreview]);

  if (!usable || !saved) {
    return (
      <>
        <h3 className={styles.subhead}>Schedule</h3>
        <ResultLines
          lines={[
            schedule === undefined
              ? { tone: "idle", text: "Loading the schedule…" }
              : {
                  tone: "down",
                  text: "Couldn’t read the schedule — it can’t be changed until it reads again.",
                },
          ]}
        />
      </>
    );
  }

  const current = draft ?? saved;
  const dirty = draft !== null && !sameSettings(draft, saved);
  const valid =
    validInterval(current.interval_hours) &&
    validDays(current.mission_archive_days) &&
    validDays(current.session_archive_days);
  const proposed: PruneScheduleSettings = { ...current, enabled: true };
  const nothing =
    proposed.categories.length === 0 &&
    !proposed.compact &&
    proposed.mission_archive_days === null &&
    proposed.session_archive_days === null;
  const consentOpen = consenting && valid;
  const edit = (patch: Partial<PruneScheduleSettings>) => {
    setMessage(null);
    setDraft({ ...current, ...patch });
  };

  const save = async (settings: PruneScheduleSettings, consent: boolean) => {
    setSaving(true);
    setMessage(null);
    try {
      const r = await api.savePruneSchedule(settings, consent);
      setDraft(null);
      setConsenting(false);
      onSaved(r.schedule, r.runner);
      setMessage({
        tone: "up",
        text: settings.enabled ? "Schedule saved." : "Schedule turned off. Nothing runs automatically.",
      });
    } catch (e) {
      if (
        e instanceof ApiError &&
        e.status === 422 &&
        (e.record as { consent_required?: boolean } | undefined)?.consent_required
      ) {
        setConsenting(true);
        setMessage({
          tone: "attention",
          text: "The saved schedule changed meanwhile — confirm the full scope below.",
        });
      } else {
        setMessage({
          tone: "down",
          text: "Couldn’t save the schedule — nothing changed. Please try again.",
        });
      }
    } finally {
      setSaving(false);
    }
  };

  // When the first run would be due if this were confirmed now: the historical cadence when a
  // run exists, else consent time (now) plus the interval.
  const previewDue = schedule.last_run
    ? schedule.last_run.started_at + proposed.interval_hours * 3600
    : now + proposed.interval_hours * 3600;
  const running = schedule.last_run?.state === "running";
  const on = saved.enabled;

  return (
    <>
      <h3 className={styles.subhead}>Schedule</h3>
      <div className={styles.scheduleToggleRow}>
        <div role="group" aria-labelledby="schedule-run-label" className={styles.scheduleToggle}>
          <button
            type="button"
            aria-pressed={!on}
            disabled={saving || !on}
            onClick={() => void save({ ...saved, enabled: false }, false)}
          >
            Off
          </button>
          <button
            type="button"
            aria-pressed={on}
            disabled={saving || on}
            onClick={() => {
              setMessage(null);
              setDraft({ ...current, enabled: false });
              setConsenting(true);
            }}
          >
            On
          </button>
        </div>
        <span id="schedule-run-label" className={styles.pruneName}>
          Run automatically
        </span>
        {!on && <span className={styles.inlineHint}>Off by default</span>}
      </div>
      <div className={styles.cleanupRow}>
        <label className={styles.cleanupLabel}>
          Every
          <input
            className={`${styles.hoursInput} ${styles.scheduleNum}`}
            type="number"
            min={1}
            max={INTERVAL_MAX}
            value={Number.isNaN(current.interval_hours) ? "" : current.interval_hours}
            disabled={saving || consentOpen}
            onChange={(e) => edit({ interval_hours: e.target.valueAsNumber })}
            aria-label="Run the schedule every N hours"
          />
          hours
        </label>
      </div>
      <ul className={styles.scheduleOptions} aria-label="What the schedule runs">
        {CATEGORIES.map((c) => (
          <li key={c.id}>
            <label className={styles.scheduleOption}>
              <input
                type="checkbox"
                checked={current.categories.includes(c.id)}
                disabled={saving || consentOpen}
                onChange={() =>
                  edit({
                    categories: current.categories.includes(c.id)
                      ? current.categories.filter((x) => x !== c.id)
                      : [...current.categories, c.id],
                  })
                }
              />
              {SCHEDULE_LABEL[c.id]}
            </label>
          </li>
        ))}
        <li className={styles.scheduleWide}>
          <label className={styles.scheduleOption}>
            <input
              type="checkbox"
              checked={current.compact}
              disabled={saving || consentOpen}
              onChange={() => edit({ compact: !current.compact })}
            />
            Compact the OpenCode database, only if idle at run time
          </label>
        </li>
        <li className={styles.scheduleWide}>
          <label className={styles.scheduleOption}>
            <input
              type="checkbox"
              checked={current.mission_archive_days !== null}
              disabled={saving || consentOpen}
              onChange={() =>
                edit({ mission_archive_days: current.mission_archive_days === null ? 30 : null })
              }
            />
            Also archive finished missions older than
          </label>
          <span className={styles.scheduleNumGroup}>
            <input
              className={`${styles.hoursInput} ${styles.scheduleNum}`}
              type="number"
              min={1}
              max={DAYS_MAX}
              value={
                current.mission_archive_days === null || Number.isNaN(current.mission_archive_days)
                  ? ""
                  : current.mission_archive_days
              }
              disabled={saving || consentOpen || current.mission_archive_days === null}
              onChange={(e) => edit({ mission_archive_days: e.target.valueAsNumber })}
              aria-label="Scheduled mission archival age in days"
            />
            <span className={styles.inlineHint}>days</span>
          </span>
        </li>
        <li className={styles.scheduleWide}>
          <label className={styles.scheduleOption}>
            <input
              type="checkbox"
              checked={current.session_archive_days !== null}
              disabled={saving || consentOpen}
              onChange={() =>
                edit({ session_archive_days: current.session_archive_days === null ? 30 : null })
              }
            />
            Also archive sessions idle for
          </label>
          <span className={styles.scheduleNumGroup}>
            <input
              className={`${styles.hoursInput} ${styles.scheduleNum}`}
              type="number"
              min={1}
              max={DAYS_MAX}
              value={
                current.session_archive_days === null || Number.isNaN(current.session_archive_days)
                  ? ""
                  : current.session_archive_days
              }
              disabled={saving || consentOpen || current.session_archive_days === null}
              onChange={(e) => edit({ session_archive_days: e.target.valueAsNumber })}
              aria-label="Scheduled idle-session archival age in days"
            />
            <span className={styles.inlineHint}>days</span>
          </span>
          {current.session_archive_days !== null && (
            <span className={styles.scheduleOptionHint}>
              Only sessions with nothing running. Mission sessions are left to mission archival.
              Archived sessions can be unarchived — transcripts are kept.
              {validDays(current.session_archive_days) && (
                <span className={styles.scheduleDryRun} data-testid="schedule-sessions-dry-run">
                  {sessionsPreviewText(sessionsPreview, current.session_archive_days)}
                </span>
              )}
            </span>
          )}
        </li>
      </ul>
      {!valid && (
        <ResultLines
          lines={[
            {
              tone: "down",
              text: `Use whole numbers: every 1–${INTERVAL_MAX} hours, missions older than 1–${DAYS_MAX.toLocaleString()} days.`,
            },
          ]}
        />
      )}
      {consentOpen ? (
        <div className={styles.consentPanel} role="group" aria-labelledby="schedule-consent-h">
          <p id="schedule-consent-h" className={styles.confirmText}>
            <strong>{on ? "Widen the schedule?" : "Turn on the schedule?"}</strong> Every{" "}
            {plural(proposed.interval_hours, "hour")} BattleLab will, without asking again:
          </p>
          <ul className={styles.consentList}>
            {proposed.categories.map((c) => (
              <li key={c}>{CONSENT_COPY[c]};</li>
            ))}
            {proposed.compact && (
              <li>
                compact the OpenCode database if nothing has it open at that moment — new OpenCode
                sessions can’t start while it runs (retry once it finishes);
              </li>
            )}
            {proposed.mission_archive_days !== null && (
              <li>
                archive finished missions older than {plural(proposed.mission_archive_days, "day")}{" "}
                — their sessions are archived and live terminals stopped; transcripts are kept.
              </li>
            )}
            {proposed.session_archive_days !== null && (
              <li>
                archive sessions idle for {plural(proposed.session_archive_days, "day")} that have
                nothing running — they leave the list and can be unarchived; transcripts are kept.
                A session with anything running is skipped, never stopped.
              </li>
            )}
          </ul>
          <p className={styles.hint}>
            {previewDue <= now
              ? "The next run can begin within a minute."
              : `The next run is due ${inTime(previewDue, now)}.`}{" "}
            Session history is never deleted.
          </p>
          {nothing && <p className={styles.hint}>Choose at least one thing for it to run.</p>}
          <span className={styles.confirmRow}>
            <button
              type="button"
              className={`${styles.secBtn} ${styles.actionBtn}`}
              disabled={saving || nothing}
              onClick={() => void save(proposed, true)}
            >
              {saving ? "Saving…" : on ? "Confirm schedule" : "Turn on schedule"}
            </button>
            <button
              type="button"
              className={`${styles.secBtnGhost} ${styles.actionBtn}`}
              disabled={saving}
              onClick={() => {
                setConsenting(false);
                if (!on) setDraft(null);
              }}
            >
              Cancel
            </button>
          </span>
        </div>
      ) : (
        on &&
        dirty && (
          <div className={styles.cleanupRow}>
            <button
              type="button"
              className={`${styles.secBtnGhost} ${styles.actionBtn}`}
              disabled={saving || !valid}
              onClick={() => {
                if (widens(saved, current) || !schedule.consent_valid) setConsenting(true);
                else void save(current, false);
              }}
            >
              {saving ? "Saving…" : "Save schedule"}
            </button>
            <button
              type="button"
              className={`${styles.secBtnGhost} ${styles.actionBtn}`}
              disabled={saving}
              onClick={() => {
                setDraft(null);
                setMessage(null);
              }}
            >
              Discard changes
            </button>
          </div>
        )
      )}
      {message && <ResultLines lines={[message]} />}
      {!schedule.loop_enabled && (
        <ResultLines
          lines={[
            {
              tone: "attention",
              text: "Automatic maintenance is switched off on this server (AGENT_SESSIONS_PRUNE_LOOP=0), so nothing runs on a schedule. Your settings are kept.",
            },
          ]}
        />
      )}
      {schedule.error && <ResultLines lines={[{ tone: "down", text: schedule.error }]} />}
      {on && !schedule.consent_valid && !schedule.error && (
        <ResultLines
          lines={[
            {
              tone: "attention",
              text: "The saved schedule is wider than what you confirmed, so it doesn’t run until you confirm it again (Save schedule).",
            },
          ]}
        />
      )}
      {schedule.scheduler_error && (
        <ResultLines lines={[{ tone: "down", text: schedule.scheduler_error }]} />
      )}
      <p className={styles.scheduleMeta} data-testid="schedule-meta">
        <span>
          <span className={styles.scheduleMetaKey}>Last run</span> //{" "}
          {schedule.last_run
            ? `${at(schedule.last_run.started_at)} · ${running ? "running" : schedule.last_run.state}`
            : "never"}
        </span>
        <span>
          <span className={styles.scheduleMetaKey}>Next</span> //{" "}
          {!on
            ? "off"
            : schedule.effective_enabled && schedule.next_due !== null
              ? running
                ? "after this run"
                : inTime(schedule.next_due, now)
              : "—"}
        </span>
      </p>
      {schedule.last_run && <ResultLines lines={runLines(schedule.last_run)} />}
    </>
  );
}

/** Prune (#993): BattleLab's own leftovers — never session history. Dry-run counts come from
 *  the server before anything runs; the confirm says exactly what will be removed. */
export function PruneCard() {
  const [info, setInfo] = useState<PruneInfo | null>(null);
  const [loadError, setLoadError] = useState(false);
  // The schedule (#1042) is refreshed on its own, lightweight read, so it lives beside the
  // measurements rather than inside them: `undefined` until first read, `null` when unreadable.
  const [schedule, setSchedule] = useState<PruneSchedule | null | undefined>(undefined);
  const [reload, setReload] = useState(0);
  // #2415: an unsaved idle-session age the dry run should count; undefined = the saved one.
  const [previewDays, setPreviewDays] = useState<number | undefined>(undefined);
  const [selected, setSelected] = useState<Set<PruneCategory>>(
    () => new Set<PruneCategory>(["stale_sockets"]),
  );
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ResultLine[] | null>(null);

  useEffect(() => {
    let cancelled = false;
    api
      .pruneInfo(previewDays)
      .then((r) => {
        if (cancelled) return;
        if (!usablePruneInfo(r)) {
          setInfo(null);
          setLoadError(true);
          setSchedule((prev) => (prev === undefined ? null : prev));
          return;
        }
        setLoadError(false);
        setInfo(r);
        setSchedule(r.schedule ?? null);
      })
      .catch(() => {
        if (cancelled) return;
        setInfo(null);
        setLoadError(true);
        setSchedule((prev) => (prev === undefined ? null : prev));
      });
    return () => {
      cancelled = true;
    };
  }, [reload, previewDays]);

  const chosen = CATEGORIES.filter((c) => selected.has(c.id));
  const items = chosen.reduce((n, c) => n + (info?.categories[c.id]?.items ?? 0), 0);
  const bytes = chosen.reduce((n, c) => n + (info?.categories[c.id]?.bytes ?? 0), 0);
  const runner = info?.runner ?? null;
  // A selected category whose measurement failed has UNKNOWN contents: `{items: 0}` is not a
  // count, so the total below would understate what the POST would delete.
  const unmeasured = chosen.filter((c) => info?.categories[c.id]?.error);
  // Every selected category must have a SUCCESSFUL measurement — present, and without an error.
  // Testing only for `error` was a hole: a rejected refresh sets `info` to null, so the optional
  // chaining above yields an empty `unmeasured` and the guard read "nothing failed" when in truth
  // nothing had been measured at all (review 4915/4919, finding 5). Absence of evidence is not
  // evidence of an empty cache.
  const measuredAll =
    info !== null &&
    chosen.every((c) => {
      const m = info.categories[c.id];
      return m !== undefined && !m.error;
    });
  // The confirmation is DERIVED, never a latched flag. A dry run can land while it is open — the
  // busy poll and an in-flight Refresh both do that — and turn a selected category unknown or
  // unmeasured, at which point a latched confirmation would keep showing a total that no longer
  // describes what would be deleted ("Permanently remove 0 items"). Deriving it drops the operator
  // back to the disabled button and the explanation instead, with no effect to write and no second
  // copy of the state to fall out of sync (Hermes on PR #1000, review 4898).
  const confirmOpen = confirming && measuredAll;

  // A manual job re-measures while it runs; a scheduled one is followed through the light read
  // below, which re-measures once when it ends.
  const busyManual = !!runner && runner.job !== SCHEDULE_JOB;
  useEffect(() => {
    if (!busyManual) return;
    const t = setInterval(() => setReload((n) => n + 1), BUSY_POLL_MS);
    return () => clearInterval(t);
  }, [busyManual]);

  // The schedule's refresh (#1042): it discovers a run that starts while the card is open, and
  // its end, from an idle snapshot — faster while one runs. A failed read says so and the next
  // read recovers it; unsaved schedule edits live in ScheduleSection and survive both.
  const scheduleBusy = runner?.job === SCHEDULE_JOB || schedule?.last_run?.state === "running";
  const wasBusy = useRef(false);
  useEffect(() => {
    wasBusy.current = !!runner;
  }, [runner]);
  useEffect(() => {
    let cancelled = false;
    const t = setInterval(
      () => {
        api
          .pruneSchedule()
          .then((r) => {
            if (cancelled) return;
            if (!usableSchedule(r?.schedule)) {
              setSchedule(null);
              return;
            }
            setSchedule(r.schedule);
            // A job that ended changed what the measurements say: re-read them once.
            if (wasBusy.current && !r.runner) setReload((n) => n + 1);
            setInfo((prev) => (prev ? { ...prev, runner: r.runner ?? null } : prev));
          })
          .catch(() => {
            if (!cancelled) setSchedule(null);
          });
      },
      scheduleBusy ? BUSY_POLL_MS : SCHEDULE_POLL_MS,
    );
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, [scheduleBusy]);

  const toggle = (id: PruneCategory) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const run = async () => {
    // Re-validated at SUBMISSION, not only when the confirmation opened: the button's guard is a
    // display gate, and this POST is what actually deletes. A measurement that went unknown — or
    // was never obtained at all, because the refresh was rejected — has to stop it here too
    // (review 4898, tightened in 4915/4919).
    if (!measuredAll) {
      setConfirming(false);
      return;
    }
    setBusy(true);
    setResult(null);
    try {
      const r = await api.prune(chosen.map((c) => c.id));
      const lines: ResultLine[] = [
        {
          tone: "up",
          text: `Removed ${plural(r.removed, "item")} (${compactBytes(r.bytes_freed)} freed).`,
        },
      ];
      for (const s of r.skipped) {
        lines.push({
          tone: "idle",
          text: `Skipped ${s.count.toLocaleString()} (${labelOf(s.category)}): ${s.reason}.`,
        });
      }
      for (const f of r.failed) {
        lines.push({
          tone: "down",
          text: `Couldn’t remove ${f.item} (${labelOf(f.category)}): ${f.reason}`,
        });
      }
      if (r.failed_total > r.failed.length) {
        lines.push({
          tone: "down",
          text: `…and ${plural(r.failed_total - r.failed.length, "more failure")}.`,
        });
      }
      setResult(lines);
    } catch (e) {
      setResult([
        e instanceof ApiError && e.status === 409
          ? busyLine((e.record as { busy?: { job?: string } } | undefined)?.busy?.job)
          : { tone: "down", text: "Couldn’t prune — please try again." },
      ]);
    } finally {
      setBusy(false);
      setConfirming(false);
      setReload((n) => n + 1);
    }
  };

  return (
    <section className={styles.section} aria-labelledby="prune-h">
      <h2 id="prune-h">Prune</h2>
      <p className={styles.hint}>
        Remove BattleLab’s own leftovers. Session history is never deleted, and
        nothing is removed until you confirm. Sizes are a dry run.
      </p>
      <h3 className={styles.subhead}>Caches</h3>
      <ul className={styles.pruneList}>
        {CATEGORIES.map((c) => {
          const m = info?.categories[c.id];
          return (
            <li key={c.id} className={styles.pruneRow}>
              <label className={styles.pruneLabel}>
                <input
                  type="checkbox"
                  checked={selected.has(c.id)}
                  disabled={busy || confirmOpen}
                  onChange={() => toggle(c.id)}
                />
                <span className={styles.pruneText}>
                  <span className={styles.pruneName}>{c.label}</span>
                  <span className={styles.pruneHint}>{c.hint}</span>
                </span>
              </label>
              <span className={styles.pruneCount} data-testid={`prune-count-${c.id}`}>
                {m
                  ? m.error
                    ? "couldn’t measure"
                    : `${m.items.toLocaleString()} · ${compactBytes(m.bytes)}`
                  : "…"}
              </span>
            </li>
          );
        })}
      </ul>
      {confirmOpen ? (
        <div>
          <p className={styles.confirmText}>
            Permanently remove {plural(items, "item")} ({compactBytes(bytes)})?
          </p>
          <p className={styles.hint}>
            {chosen.map((c) => c.label).join(" · ")}. Session history is not
            touched.
          </p>
          <span className={styles.confirmRow}>
            <button
              type="button"
              className={`${styles.danger} ${styles.actionBtn}`}
              disabled={busy}
              onClick={() => void run()}
            >
              <Trash2 size={16} /> {busy ? "Pruning…" : "Confirm prune"}
            </button>
            <button
              type="button"
              className={`${styles.secBtnGhost} ${styles.actionBtn}`}
              onClick={() => setConfirming(false)}
              disabled={busy}
            >
              Cancel
            </button>
          </span>
        </div>
      ) : (
        <div className={styles.cleanupRow}>
          <button
            type="button"
            className={`${styles.secBtnGhost} ${styles.actionBtn}`}
            disabled={
              !info ||
              chosen.length === 0 ||
              items === 0 ||
              unmeasured.length > 0 ||
              busy ||
              runner !== null
            }
            onClick={() => {
              setResult(null);
              setConfirming(true);
            }}
          >
            <Trash2 size={16} /> Prune selected ({chosen.length})
          </button>
          {(runner !== null || loadError || unmeasured.length > 0) && (
            <RefreshButton
              onClick={() => setReload((n) => n + 1)}
              label="Refresh the cache measurements"
            />
          )}
          {info && (
            <span className={styles.inlineHint}>
              {plural(items, "item")} · {compactBytes(bytes)}
            </span>
          )}
        </div>
      )}
      {unmeasured.length > 0 && !confirmOpen && (
        <ResultLines
          lines={[
            {
              tone: "down",
              text: `${unmeasured
                .map((c) => c.label)
                .join(" · ")} couldn’t be measured, so its contents are unknown — deselect it or refresh before pruning.`,
            },
          ]}
        />
      )}
      {loadError && (
        <ResultLines
          lines={[
            {
              tone: "down",
              // A refresh that failed AFTER a prune must not deny what that prune removed (#1000).
              text: result
                ? "Couldn’t refresh the measurements — the result above still stands."
                : "Couldn’t measure the caches (dry run failed). Nothing was removed.",
            },
          ]}
        />
      )}
      {runner && !confirming && <ResultLines lines={[busyLine(runner.job)]} />}
      {info && items === 0 && unmeasured.length === 0 && !runner && (
        <p className={styles.hint}>Nothing to prune right now.</p>
      )}
      {result && <ResultLines lines={result} />}
      <CompactDatabases />
      <ScheduleSection
        schedule={schedule}
        sessionsPreview={info?.sessions}
        onPreview={setPreviewDays}
        onSaved={(saved, savedRunner) => {
          setSchedule(saved);
          setInfo((prev) => (prev ? { ...prev, runner: savedRunner } : prev));
        }}
      />
    </section>
  );
}

const COMPACT_JOB_KEY = "tr-maintenance-compact-job";
/** One remembered job per compaction target (#853 P4), so two cards never clear each other's.
 *  The default target keeps the original key. */
const jobKey = (engine?: string) => (engine ? `${COMPACT_JOB_KEY}:${engine}` : COMPACT_JOB_KEY);
function rememberedJob(engine?: string): string | undefined {
  try {
    return sessionStorage.getItem(jobKey(engine)) || undefined;
  } catch {
    return undefined;
  }
}
function rememberJob(id?: string, engine?: string) {
  try {
    if (id) sessionStorage.setItem(jobKey(engine), id);
    else sessionStorage.removeItem(jobKey(engine));
  } catch {
    /* Storage is optional; identity still lives in this mounted card. */
  }
}
const jobRunning = (job: CompactJob | null) =>
  !!job && ["checking", "vacuum", "checkpoint"].includes(job.state);
const measuredBytes = (n: number | null) =>
  n === null ? "unknown" : compactBytes(n);

function measuredNumber(n: unknown): n is number | null {
  return n === null || (typeof n === "number" && Number.isFinite(n) && n >= 0);
}
function usableCompactJob(job: CompactJob | null): boolean {
  return (
    job === null ||
    (!!job &&
      typeof job.id === "string" &&
      !!job.id &&
      typeof job.state === "string" &&
      typeof job.started_at === "number" &&
      Number.isFinite(job.started_at) &&
      (job.result === null ||
        (typeof job.result?.vacuum === "string" &&
          typeof job.result?.checkpoint === "string" &&
          measuredNumber(job.result?.bytes_freed) &&
          Array.isArray(job.result?.blockers) &&
          job.result.blockers.every((b) => typeof b?.detail === "string"))))
  );
}
function usableCompactInfo(r: CompactInfo): boolean {
  const c = r?.compact;
  return (
    !!c &&
    typeof c.available === "boolean" &&
    measuredNumber(c.db_bytes) &&
    measuredNumber(c.wal_bytes) &&
    measuredNumber(c.reclaimable_bytes) &&
    Array.isArray(c.blockers) &&
    c.blockers.every((b) => typeof b?.detail === "string") &&
    (c.holders === null ||
      (Array.isArray(c.holders?.pids) &&
        typeof c.holders?.unknown === "boolean")) &&
    (c.disk === null ||
      [
        c.disk?.database_required,
        c.disk?.database_free,
        c.disk?.temp_required,
        c.disk?.temp_free,
      ].every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) &&
    (r.runner === null || typeof r.runner?.job === "string") &&
    usableCompactJob(r.job)
  );
}

/** The server retains one job until its replacement/restart. Pin the displayed id across
 *  navigation and polling; 404 is an explicit lost result, never a different job's success.
 *  A lost POST response is uncertain and must be refreshed, never automatically resubmitted.
 *  Only a GET started after that outcome may reconcile it; older responses cannot clear it. */
/** The server retains ONE compaction job for the app; a card shows it only when it is THIS card's
 *  store (#853 P4). An older server's job names no engine and is shown as before. */
function ownJob(j: CompactJob | null, engine?: string): CompactJob | null {
  return j && engine && j.engine && j.engine !== engine ? null : j;
}

export function CompactDatabases() {
  // One card per engine whose store the compaction kind maintains (#853 P4), labelled from the
  // roster. The DEFAULT target's card asks first, exactly as the single card always did — so the
  // one-target case makes the same requests as before — and its answer names every target
  // (`targets`); a card is added for each of the others. Nothing here names an engine.
  const [targets, setTargets] = useState<string[]>([]);
  return (
    <>
      <CompactDatabase onTargets={setTargets} />
      {targets.slice(1).map((t) => (
        <CompactDatabase key={t} engine={t} />
      ))}
    </>
  );
}

export function CompactDatabase({
  engine,
  onTargets,
}: {
  engine?: string;
  /** The default card reports the server's target list, so its parent can add the others. */
  onTargets?: (targets: string[]) => void;
} = {}) {
  useEngineRoster();
  // Every line naming the store — heading, running line, hint, CONFIRMATION — comes from the SAME
  // target the POST names (#853 P4, Hermes on #1134): a card must never confirm one engine's
  // database and compact another's. An older server names no target; its only one was opencode's.
  // The default card compacts the server's default target — the first it lists, once it has said.
  const [defaultTarget, setDefaultTarget] = useState<string | undefined>(undefined);
  const target = engine ?? defaultTarget;
  const who = target ? engineLabel(target) : "OpenCode";

  const [info, setInfo] = useState<CompactInfo | null>(null);
  const [job, setJob] = useState<CompactJob | null>(null);
  const wanted = useRef(rememberedJob(engine));
  const statusEpoch = useRef(0);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [uncertain, setUncertain] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const epoch = statusEpoch.current;
    const stale = () => cancelled || epoch !== statusEpoch.current;
    (engine ? api.compactInfo(wanted.current, engine) : api.compactInfo(wanted.current))
      .then((r) => {
        if (stale()) return;
        if (!usableCompactInfo(r))
          throw new Error("Incomplete database measurement");
        const first = r.targets?.[0];
        if (!engine) {
          setDefaultTarget(first);
          onTargets?.(r.targets ?? []);
        }
        const mine = ownJob(r.job, engine ?? first);
        setInfo({ ...r, job: mine });
        setJob(mine);
        if (mine) {
          wanted.current = mine.id;
          rememberJob(mine.id, engine);
        }
        setError(null);
        setUncertain(false);
      })
      .catch((e: unknown) => {
        if (stale()) return;
        setInfo(null);
        setConfirming(false);
        if (e instanceof ApiError && e.status === 404) {
          setNotice(
            "The previous compaction result is no longer available: the server restarted or a newer job replaced it. Refresh to view the latest job.",
          );
          setJob(null);
          wanted.current = undefined;
          rememberJob(undefined, engine);
        }
        setError(
          "Couldn’t refresh the database status. Refresh before trying again; a running job continues on the server.",
        );
      });
    return () => {
      cancelled = true;
    };
  }, [reload, engine, onTargets]);

  const running = jobRunning(job);
  const runner = info?.runner;
  useEffect(() => {
    if (!running && !runner) return;
    const t = setInterval(() => setReload((n) => n + 1), BUSY_POLL_MS);
    return () => clearInterval(t);
  }, [running, runner]);

  const c = info?.compact;
  const canStart =
    !!c &&
    c.available &&
    c.blockers.length === 0 &&
    c.reclaimable_bytes !== null &&
    c.reclaimable_bytes > 0 &&
    c.db_bytes !== null &&
    c.wal_bytes !== null &&
    c.disk !== null &&
    c.holders !== null &&
    !c.holders.unknown &&
    c.holders.pids.length === 0 &&
    !runner &&
    !running &&
    !submitting &&
    !error &&
    !uncertain;
  const confirmOpen = confirming && canStart;

  const submit = async () => {
    if (!canStart) return;
    // Synchronous: a GET already in flight must not overwrite the submission's state.
    statusEpoch.current += 1;
    setSubmitting(true);
    setConfirming(false);
    setNotice(null);
    try {
      const r = engine ? await api.compact(engine) : await api.compact();
      if (!r.job?.id || !usableCompactJob(r.job))
        throw new Error("Missing compaction job");
      wanted.current = r.job.id;
      rememberJob(r.job.id, engine);
      setJob(r.job);
      setInfo(null);
      setReload((n) => n + 1);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setNotice(
          "Compaction was refused. Refreshing the current blockers and maintenance job.",
        );
        wanted.current = undefined;
        rememberJob(undefined, engine);
        setInfo(null);
        setReload((n) => n + 1);
      } else {
        setUncertain(true);
        setError(
          "Couldn’t confirm whether compaction started. Refresh to check its status before trying again.",
        );
      }
    } finally {
      // Also retire requests started while the POST was pending. In particular, none can
      // clear an uncertain result; reconciliation needs a request begun after this point.
      statusEpoch.current += 1;
      setSubmitting(false);
    }
  };

  const result = job?.result;
  const lines: ResultLine[] = [];
  if (running)
    lines.push({
      tone: "attention",
      text: `${job?.state === "checkpoint" ? "Finishing the WAL checkpoint" : job?.state === "checking" ? "Checking database availability" : "Compacting the database"}… BattleLab’s ${who} launches are unavailable; retry when maintenance finishes.`,
    });
  if (result?.vacuum === "done") {
    lines.push(...vacuumDoneLines(result));
  } else if (result?.vacuum === "rolled_back") {
    lines.push({
      tone: "down",
      text: "Compaction stopped and rolled back. This compaction made no database changes.",
    });
  } else if (result) {
    lines.push({
      tone: "attention",
      text:
        result.vacuum === "not_started"
          ? "Compaction did not start."
          : "The compaction outcome is unknown.",
    });
  }
  for (const b of result?.blockers ?? [])
    lines.push({ tone: "attention", text: b.detail });

  // Labelled from the roster (#853 P4), never a hardcoded product name.
  const title = `${who} database`;
  return (
    <div className={styles.databaseSection} aria-label={title}>
      <h3 className={styles.subhead}>{title}</h3>
      <dl className={styles.databaseStats}>
        <div>
          <dt>Size</dt>
          <dd>{c ? measuredBytes(c.db_bytes) : "…"}</dd>
        </div>
        <div>
          <dt>WAL</dt>
          <dd>{c ? measuredBytes(c.wal_bytes) : "…"}</dd>
        </div>
        <div>
          <dt>Reclaimable</dt>
          <dd>{c ? measuredBytes(c.reclaimable_bytes) : "…"}</dd>
        </div>
        <div>
          <dt>Holders</dt>
          <dd>
            {!c
              ? "…"
              : !c.holders || c.holders.unknown
                ? "unknown"
                : c.holders.pids.length}
          </dd>
        </div>
      </dl>
      {c && c.blockers.length > 0 && (
        <ResultLines
          lines={c.blockers.map((b) => ({ tone: "attention", text: b.detail }))}
        />
      )}
      {c?.disk && (
        <p className={styles.hint}>
          Disk needed: {compactBytes(c.disk.database_required)} on the database
          filesystem ({compactBytes(c.disk.database_free)} available).
          {c.disk.shared_filesystem
            ? " Includes SQLite’s temporary space on the same filesystem."
            : ` Temporary filesystem: ${compactBytes(c.disk.temp_required)} needed (${compactBytes(c.disk.temp_free)} available).`}
        </p>
      )}
      <p className={styles.hint}>
        Reclaims pages freed by {who}; session history is kept. While
        compacting, BattleLab won’t start {who} sessions. {who} started
        outside BattleLab may report “database busy”; SQLite keeps the file
        consistent.
      </p>
      {confirmOpen ? (
        <div>
          <p className={styles.confirmText}>
            Compact the {who} database ({compactBytes(c.reclaimable_bytes!)}{" "}
            reclaimable)?
          </p>
          <p className={styles.hint}>
            Availability and disk space are checked again before compaction.
            {who} launches from BattleLab will be unavailable until it
            finishes.
          </p>
          <div className={styles.confirmRow}>
            <button
              type="button"
              className={`${styles.danger} ${styles.actionBtn}`}
              onClick={() => void submit()}
            >
              Confirm compaction
            </button>
            <button
              type="button"
              className={`${styles.secBtnGhost} ${styles.actionBtn}`}
              onClick={() => setConfirming(false)}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className={styles.cleanupRow}>
          <button
            type="button"
            className={`${styles.secBtnGhost} ${styles.actionBtn}`}
            disabled={!canStart}
            onClick={() => setConfirming(true)}
          >
            {submitting
              ? "Starting compaction…"
              : running
                ? "Compacting…"
                : "Compact database"}
          </button>
          <RefreshButton
            label="Refresh the database status"
            onClick={() => setReload((n) => n + 1)}
          />
        </div>
      )}
      {notice && <ResultLines lines={[{ tone: "attention", text: notice }]} />}
      {error && <ResultLines lines={[{ tone: "down", text: error }]} />}
      {runner && !running && <ResultLines lines={[busyLine(runner.job)]} />}
      {job && (
        <p className={styles.hint}>
          Compaction job {job.id.slice(0, 8)} ·{" "}
          {new Date(job.started_at * 1000).toLocaleString()}
        </p>
      )}
      {lines.length > 0 && <ResultLines lines={lines} />}
    </div>
  );
}
