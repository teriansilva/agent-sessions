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
import { useBrand } from "../app/brand";
import { engineLabel, useEngineRoster } from "../app/engineRoster";
import { protect, rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { asIs } from "../lib/i18n/asIs";

type Translate = ReturnType<typeof useT>;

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
  /** Kept as a message (`keep`), rendered in the language active when shown; a server's text
   *  stays a plain string. */
  text: Said;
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

/** A count's plural arguments: `count` picks the case, `n` is the number as the card prints it. */
const pl = (n: number) => ({ count: n, n: n.toLocaleString() });

function ResultLines({ lines }: { lines: ResultLine[] }) {
  const t = useT();
  return (
    <ul className={styles.resultList} aria-live="polite">
      {lines.map((l, i) => (
        <li key={i} className={styles.resultLine} data-tone={l.tone}>
          <span className={`hud-led ${l.tone}`} aria-hidden="true" />
          <span>{said(t, l.text)}</span>
        </li>
      ))}
    </ul>
  );
}

function busyLine(job: string | undefined): ResultLine {
  return {
    tone: "attention",
    text: job
      ? keep("maintenance.busy.job", {
          job: job === SCHEDULE_JOB ? keep("maintenance.busy.schedule") : job,
        })
      : keep("maintenance.busy.any"),
  };
}

function RefreshButton({ onClick, label }: { onClick: () => void; label: string }) {
  const t = useT();
  return (
    <button
      type="button"
      className={`${styles.secBtnGhost} ${styles.actionBtn}`}
      onClick={onClick}
      aria-label={label}
    >
      <RefreshCw size={16} /> {t("maintenance.refresh")}
    </button>
  );
}

/** Archive old missions (#993): finished missions older than N days, with their sessions. A
 *  running mission is never touched; a mission with an unresolved turn is skipped by the server's
 *  own fence and reported as such. Reversible — archived missions can be unarchived. */
export function ArchiveMissionsCard() {
  const t = useT();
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
    const timer = setInterval(() => setReload((n) => n + 1), BUSY_POLL_MS);
    return () => clearInterval(timer);
  }, [runner]);

  const run = async () => {
    setBusy(true);
    setResult(null);
    try {
      const r = await api.archiveOldMissions(days);
      const lines: ResultLine[] = [
        {
          tone: "up",
          text: keep("maintenance.archive.done", {
            ...pl(r.archived),
            sessionsN: r.sessions_archived.toLocaleString(),
            terminals: r.terminals_stopped,
            terminalsN: r.terminals_stopped.toLocaleString(),
          }),
        },
      ];
      for (const s of r.skipped) {
        lines.push({
          tone: "idle",
          text: keep("maintenance.archive.skipped", { id: s.mission_id, reason: s.reason }),
        });
      }
      for (const f of r.failed) {
        lines.push({
          tone: "down",
          text: f.session_key
            ? keep("maintenance.archive.sessionFailed", {
                key: f.session_key,
                id: f.mission_id,
                reason: f.reason,
              })
            : keep("maintenance.archive.missionFailed", { id: f.mission_id, reason: f.reason }),
        });
      }
      setResult(lines);
    } catch (e) {
      setResult([
        e instanceof ApiError && e.status === 409
          ? busyLine((e.record as { busy?: { job?: string } } | undefined)?.busy?.job)
          : { tone: "down", text: keep("maintenance.archive.failed") },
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
      <h2 id="missions-archive-h">{t("maintenance.archive.title")}</h2>
      <p className={styles.hint}>{t("maintenance.archive.hint")}</p>
      {confirming && info ? (
        <div>
          <p className={styles.confirmText}>
            {t("maintenance.archive.confirm", {
              ...pl(eligible),
              days,
              daysN: days.toLocaleString(),
            })}
          </p>
          <p className={styles.hint}>
            {t("maintenance.archive.confirmHint", {
              ...pl(info.sessions),
              live: info.live_sessions,
              liveN: info.live_sessions.toLocaleString(),
            })}
            {unresolved ? ` ${t("maintenance.archive.confirmUnresolved", pl(unresolved))}` : ""}
          </p>
          <span className={styles.confirmRow}>
            <button
              type="button"
              className={`${styles.danger} ${styles.actionBtn}`}
              disabled={busy}
              onClick={() => void run()}
            >
              <Archive size={16} />{" "}
              {busy ? t("maintenance.archive.archiving") : t("maintenance.archive.confirmButton")}
            </button>
            <button
              type="button"
              className={`${styles.secBtnGhost} ${styles.actionBtn}`}
              onClick={() => setConfirming(false)}
              disabled={busy}
            >
              {t("maintenance.cancel")}
            </button>
          </span>
        </div>
      ) : (
        <div className={styles.cleanupRow}>
          <label className={styles.cleanupLabel}>
            {t("maintenance.archive.olderThan")}
            <input
              className={styles.hoursInput}
              type="number"
              min={1}
              max={DAYS_MAX}
              value={days}
              onChange={(e) => setDays(Number(e.target.value))}
              aria-label={t("maintenance.archive.ageLabel")}
            />
            {t("maintenance.days")}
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
            <Archive size={16} /> {t("maintenance.archive.button", { n: eligible })}
          </button>
          {(runner !== null || loadError) && (
            <RefreshButton
              onClick={() => setReload((n) => n + 1)}
              label={t("maintenance.archive.refresh")}
            />
          )}
          {info && (
            <span className={styles.inlineHint}>
              {t("maintenance.archive.counts", {
                ...pl(info.sessions),
                live: info.live_sessions.toLocaleString(),
              })}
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
                ? keep("maintenance.archive.refreshFailed")
                : keep("maintenance.archive.countFailed"),
            },
          ]}
        />
      )}
      {runner && !confirming && <ResultLines lines={[busyLine(runner.job)]} />}
      {info && eligible === 0 && !loadError && !runner && (
        <p className={styles.hint}>{t("maintenance.archive.none", pl(days))}</p>
      )}
      {result && <ResultLines lines={result} />}
    </section>
  );
}

/** The cache rows: `label` and `hint` are kept messages, rendered with the card's `t`. */
const CATEGORIES: { id: PruneCategory; label: Said; hint: Said }[] = [
  {
    id: "stale_sockets",
    label: keep("maintenance.cat.staleSockets.label"),
    hint: keep("maintenance.cat.staleSockets.hint"),
  },
  {
    id: "archived_scrollback",
    label: keep("maintenance.cat.archivedScrollback.label"),
    hint: keep("maintenance.cat.archivedScrollback.hint"),
  },
  {
    // #2415: a worker dir is removed only when its worker is proved stopped and no session
    // record names it; every check is the server's (`native_gc.py`).
    id: "native_worker_state",
    label: keep("maintenance.cat.nativeWorkerState.label"),
    hint: keep("maintenance.cat.nativeWorkerState.hint"),
  },
];

/** A category's label as a kept message; an id the card doesn't know shows as itself. */
const labelOf = (id: string): Said => CATEGORIES.find((c) => c.id === id)?.label ?? id;

// ---- SCHEDULE (#1042) ----------------------------------------------------------------------

const INTERVAL_MAX = 168;

/** The schedule's own short names (the reviewed boards'), distinct from the cache rows above so
 *  no two controls in the card share an accessible name. */
const SCHEDULE_LABEL: Record<PruneCategory, Said> = {
  stale_sockets: keep("maintenance.schedule.cat.staleSockets"),
  archived_scrollback: keep("maintenance.schedule.cat.archivedScrollback"),
  native_worker_state: keep("maintenance.schedule.cat.nativeWorkerState"),
};

/** What one schedule change authorizes, line by line — the consent shows ALL of it. */
const CONSENT_COPY: Record<PruneCategory, Said> = {
  stale_sockets: keep("maintenance.consent.staleSockets"),
  archived_scrollback: keep("maintenance.consent.archivedScrollback"),
  native_worker_state: keep("maintenance.consent.nativeWorkerState"),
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
function sessionsPreviewText(
  t: Translate,
  p: PruneSessionsPreview | null | undefined,
  days: number,
): string {
  if (!p || p.days !== days) return t("maintenance.dryRun.counting");
  if (p.error) return t("maintenance.dryRun.failed");
  const parts = [t("maintenance.dryRun.eligible", { n: (p.eligible ?? 0).toLocaleString() })];
  if (p.running_skipped)
    parts.push(t("maintenance.dryRun.running", { n: p.running_skipped.toLocaleString() }));
  if (p.unknown_skipped)
    parts.push(t("maintenance.dryRun.unknown", { n: p.unknown_skipped.toLocaleString() }));
  if (p.mission_skipped)
    parts.push(t("maintenance.dryRun.missions", { n: p.mission_skipped.toLocaleString() }));
  return t("maintenance.dryRun.parts", { parts: parts.join(" · ") });
}

function at(ts: number): string {
  return new Date(ts * 1000).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function inTime(t: Translate, ts: number, now: number): string {
  const s = ts - now;
  if (s <= 0) return t("maintenance.inTime.due");
  if (s < 3600) return t("maintenance.inTime.minutes", { n: String(Math.max(1, Math.round(s / 60))) });
  if (s < 48 * 3600) return t("maintenance.inTime.hours", { n: String(Math.round(s / 3600)) });
  return t("maintenance.inTime.days", { n: String(Math.round(s / 86400)) });
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const list = (v: unknown) => (Array.isArray(v) ? (v as Record<string, unknown>[]) : []);

/** LAST RUN, step by step. A skip never reads as success and a failure is never counted as freed;
 *  `interrupted` says nothing was rolled back. */
function runLines(run: PruneScheduleRun, product: string): ResultLine[] {
  const lines: ResultLine[] = [];
  const { caches, missions, compact } = run.steps;
  if (run.state === "running") {
    lines.push({
      tone: "attention",
      text: keep("maintenance.run.running", { when: at(run.started_at) }),
    });
  }
  if (caches.result) {
    const r = caches.result;
    lines.push({
      tone: "up",
      text: keep("maintenance.prune.removed", {
        ...pl(num(r.removed)),
        bytes: compactBytes(num(r.bytes_freed)),
      }),
    });
    for (const s of list(r.skipped)) {
      lines.push({
        tone: "idle",
        text: keep("maintenance.prune.skipped", {
          n: num(s.count).toLocaleString(),
          category: labelOf(String(s.category)),
          reason: String(s.reason),
        }),
      });
    }
    const failed = num(r.failed_total) || list(r.failed).length;
    if (failed) {
      const first = list(r.failed)[0];
      lines.push({
        tone: "down",
        text: first
          ? keep("maintenance.run.removeFailedFirst", {
              ...pl(failed),
              item: String(first.item),
              reason: String(first.reason),
            })
          : keep("maintenance.run.removeFailed", pl(failed)),
      });
    }
  }
  if (missions.result) {
    const r = missions.result;
    lines.push({
      tone: "up",
      text: keep("maintenance.run.missionsArchived", {
        ...pl(num(r.archived)),
        sessions: num(r.sessions_archived),
        sessionsN: num(r.sessions_archived).toLocaleString(),
      }),
    });
    const skipped = num(r.skipped_total) || list(r.skipped).length;
    if (skipped) {
      lines.push({ tone: "idle", text: keep("maintenance.run.missionsSkipped", pl(skipped)) });
    }
    const failed = num(r.failed_total) || list(r.failed).length;
    if (failed) {
      lines.push({ tone: "down", text: keep("maintenance.run.missionsFailed", pl(failed)) });
    }
    if (num(r.not_started)) {
      lines.push({
        tone: "attention",
        text: keep("maintenance.run.missionsNotStarted", pl(num(r.not_started))),
      });
    }
  }
  const sessions = run.steps.sessions;
  if (sessions?.result) {
    const r = sessions.result;
    lines.push({
      tone: "up",
      text: keep("maintenance.run.sessionsArchived", pl(num(r.archived))),
    });
    for (const s of list(r.skipped)) {
      lines.push({
        tone: "idle",
        text: keep("maintenance.run.sessionsSkipped", {
          ...pl(num(s.count)),
          reason: String(s.reason),
        }),
      });
    }
    const failed = list(r.failed).length;
    if (failed) {
      lines.push({ tone: "down", text: keep("maintenance.run.sessionsFailed", pl(failed)) });
    }
    if (num(r.not_started)) {
      lines.push({
        tone: "attention",
        text: keep("maintenance.run.sessionsNotReached", pl(num(r.not_started))),
      });
    }
  }
  if (compact.state === "skipped") {
    const b = list(compact.result?.blockers)[0];
    lines.push({
      tone: "idle",
      text: keep("maintenance.run.compactSkipped", {
        detail: b ? String(b.detail) : compact.detail ?? keep("maintenance.run.notAdmitted"),
      }),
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
          ? keep("maintenance.run.compactRolledBack")
          : keep("maintenance.run.compactUnfinished"),
    });
  }
  for (const [name, step] of Object.entries(run.steps)) {
    if (!step) continue;
    if (step.state === "failed" && !step.result) {
      lines.push({
        tone: "down",
        text: keep("maintenance.run.stepFailed", {
          step: stepLabel(name),
          detail: step.detail ?? keep("maintenance.unknown"),
        }),
      });
    } else if (step.state === "interrupted" && !step.result) {
      lines.push({
        tone: "attention",
        text: keep("maintenance.run.stepCut", { step: stepLabel(name) }),
      });
    } else if (step.state === "not_started") {
      lines.push({ tone: "idle", text: keep("maintenance.run.stepNotStarted", { step: stepLabel(name) }) });
    }
  }
  if (run.state === "interrupted") {
    lines.push({
      tone: "attention",
      text: keep("maintenance.run.interrupted", { product }),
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
      text:
        typeof freed === "number"
          ? keep("maintenance.vacuum.done", { bytes: compactBytes(freed) })
          : keep("maintenance.vacuum.doneUnmeasured"),
    },
  ];
  if (result.checkpoint === "done")
    lines.push({ tone: "up", text: keep("maintenance.vacuum.checkpointDone") });
  else if (result.checkpoint === "deferred" || result.checkpoint === "failed")
    lines.push({
      tone: "attention",
      text:
        result.checkpoint === "deferred"
          ? keep("maintenance.vacuum.checkpointDeferred")
          : keep("maintenance.vacuum.checkpointFailed"),
    });
  else
    lines.push({
      tone: "attention",
      text: keep("maintenance.vacuum.checkpointUnknown"),
    });
  return lines;
}

const STEP_LABEL: Record<string, Said> = {
  caches: keep("maintenance.step.caches"),
  missions: keep("maintenance.step.missions"),
  sessions: keep("maintenance.step.sessions"),
  compact: keep("maintenance.step.compact"),
};
/** A step's name as a kept message; a step this card doesn't know (a newer server) shows its own
 *  name. */
const stepLabel = (name: string): Said => STEP_LABEL[name] ?? name;

/** A run's state word for the LAST RUN line; a state this card doesn't know shows as the server
 *  sent it. */
const RUN_STATE: Record<string, Said> = {
  running: keep("maintenance.runState.running"),
  done: keep("maintenance.runState.done"),
  failed: keep("maintenance.runState.failed"),
  interrupted: keep("maintenance.runState.interrupted"),
};
const runState = (t: Translate, state: string) => said(t, RUN_STATE[state] ?? state);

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
  const t = useT();
  const brand = useBrand();
  const usable = usableSchedule(schedule);
  const saved = usable ? settingsOf(schedule) : null;
  const [draft, setDraft] = useState<PruneScheduleSettings | null>(null);
  const [consenting, setConsenting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<ResultLine | null>(null);
  const [now, setNow] = useState(() => Date.now() / 1000);

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now() / 1000), 30_000);
    return () => clearInterval(timer);
  }, []);

  // The idle-session dry run follows the age being edited, debounced; never for an invalid age.
  const wantedDays = (draft ?? schedule ?? null)?.session_archive_days ?? null;
  const previewedDays = sessionsPreview?.days ?? null;
  useEffect(() => {
    if (wantedDays === null || !validDays(wantedDays) || wantedDays === previewedDays) return;
    const timer = setTimeout(() => onPreview(wantedDays), 400);
    return () => clearTimeout(timer);
  }, [wantedDays, previewedDays, onPreview]);

  if (!usable || !saved) {
    return (
      <>
        <h3 className={styles.subhead}>{t("maintenance.schedule.title")}</h3>
        <ResultLines
          lines={[
            schedule === undefined
              ? { tone: "idle", text: keep("maintenance.schedule.loading") }
              : {
                  tone: "down",
                  text: keep("maintenance.schedule.unreadable"),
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
        text: settings.enabled
          ? keep("maintenance.schedule.saved")
          : keep("maintenance.schedule.turnedOff"),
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
          text: keep("maintenance.schedule.changedMeanwhile"),
        });
      } else {
        setMessage({
          tone: "down",
          text: keep("maintenance.schedule.saveFailed"),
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
  const consentValues = protect({ ...pl(proposed.interval_hours), product: brand.name });

  return (
    <>
      <h3 className={styles.subhead}>{t("maintenance.schedule.title")}</h3>
      <div className={styles.scheduleToggleRow}>
        <div role="group" aria-labelledby="schedule-run-label" className={styles.scheduleToggle}>
          <button
            type="button"
            aria-pressed={!on}
            disabled={saving || !on}
            onClick={() => void save({ ...saved, enabled: false }, false)}
          >
            {t("maintenance.schedule.off")}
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
            {t("maintenance.schedule.on")}
          </button>
        </div>
        <span id="schedule-run-label" className={styles.pruneName}>
          {t("maintenance.schedule.runAutomatically")}
        </span>
        {!on && <span className={styles.inlineHint}>{t("maintenance.schedule.offByDefault")}</span>}
      </div>
      <div className={styles.cleanupRow}>
        <label className={styles.cleanupLabel}>
          {t("maintenance.schedule.every")}
          <input
            className={`${styles.hoursInput} ${styles.scheduleNum}`}
            type="number"
            min={1}
            max={INTERVAL_MAX}
            value={Number.isNaN(current.interval_hours) ? "" : current.interval_hours}
            disabled={saving || consentOpen}
            onChange={(e) => edit({ interval_hours: e.target.valueAsNumber })}
            aria-label={t("maintenance.schedule.intervalLabel")}
          />
          {t("maintenance.schedule.hours")}
        </label>
      </div>
      <ul className={styles.scheduleOptions} aria-label={t("maintenance.schedule.optionsLabel")}>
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
              {said(t, SCHEDULE_LABEL[c.id])}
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
            {t("maintenance.schedule.compact")}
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
            {t("maintenance.schedule.missionsOlderThan")}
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
              aria-label={t("maintenance.schedule.missionAgeLabel")}
            />
            <span className={styles.inlineHint}>{t("maintenance.days")}</span>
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
            {t("maintenance.schedule.sessionsIdleFor")}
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
              aria-label={t("maintenance.schedule.sessionAgeLabel")}
            />
            <span className={styles.inlineHint}>{t("maintenance.days")}</span>
          </span>
          {current.session_archive_days !== null && (
            <span className={styles.scheduleOptionHint}>
              {t("maintenance.schedule.sessionsHint")}
              {validDays(current.session_archive_days) && (
                <span className={styles.scheduleDryRun} data-testid="schedule-sessions-dry-run">
                  {sessionsPreviewText(t, sessionsPreview, current.session_archive_days)}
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
              text: keep("maintenance.schedule.invalid", {
                hours: String(INTERVAL_MAX),
                days: DAYS_MAX.toLocaleString(),
              }),
            },
          ]}
        />
      )}
      {consentOpen ? (
        <div className={styles.consentPanel} role="group" aria-labelledby="schedule-consent-h">
          <p id="schedule-consent-h" className={styles.confirmText}>
            {rich(
              on
                ? t("maintenance.consent.widen", consentValues)
                : t("maintenance.consent.turnOn", consentValues),
              [(s) => <strong>{s}</strong>],
            )}
          </p>
          <ul className={styles.consentList}>
            {proposed.categories.map((c) => (
              <li key={c}>{said(t, CONSENT_COPY[c])}</li>
            ))}
            {proposed.compact && <li>{t("maintenance.consent.compact")}</li>}
            {proposed.mission_archive_days !== null && (
              <li>{t("maintenance.consent.missions", pl(proposed.mission_archive_days))}</li>
            )}
            {proposed.session_archive_days !== null && (
              <li>{t("maintenance.consent.sessions", pl(proposed.session_archive_days))}</li>
            )}
          </ul>
          <p className={styles.hint}>
            {previewDue <= now
              ? t("maintenance.consent.nextSoon")
              : t("maintenance.consent.nextDue", { when: inTime(t, previewDue, now) })}{" "}
            {t("maintenance.consent.historyKept")}
          </p>
          {nothing && <p className={styles.hint}>{t("maintenance.consent.nothing")}</p>}
          <span className={styles.confirmRow}>
            <button
              type="button"
              className={`${styles.secBtn} ${styles.actionBtn}`}
              disabled={saving || nothing}
              onClick={() => void save(proposed, true)}
            >
              {saving
                ? t("maintenance.saving")
                : on
                  ? t("maintenance.consent.confirm")
                  : t("maintenance.consent.turnOnButton")}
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
              {t("maintenance.cancel")}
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
              {saving ? t("maintenance.saving") : t("maintenance.schedule.save")}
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
              {t("maintenance.schedule.discard")}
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
              text: keep("maintenance.schedule.loopOff"),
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
              text: keep("maintenance.schedule.consentInvalid"),
            },
          ]}
        />
      )}
      {schedule.scheduler_error && (
        <ResultLines lines={[{ tone: "down", text: schedule.scheduler_error }]} />
      )}
      <p className={styles.scheduleMeta} data-testid="schedule-meta">
        <span>
          <span className={styles.scheduleMetaKey}>{t("maintenance.schedule.lastRun")}</span> //{" "}
          {schedule.last_run
            ? `${at(schedule.last_run.started_at)} · ${runState(t, schedule.last_run.state)}`
            : t("maintenance.schedule.never")}
        </span>
        <span>
          <span className={styles.scheduleMetaKey}>{t("maintenance.schedule.next")}</span> //{" "}
          {!on
            ? t("maintenance.schedule.nextOff")
            : schedule.effective_enabled && schedule.next_due !== null
              ? running
                ? t("maintenance.schedule.afterThisRun")
                : inTime(t, schedule.next_due, now)
              : "—"}
        </span>
      </p>
      {schedule.last_run && <ResultLines lines={runLines(schedule.last_run, brand.name)} />}
    </>
  );
}

/** Prune (#993): BattleLab's own leftovers — never session history. Dry-run counts come from
 *  the server before anything runs; the confirm says exactly what will be removed. */
export function PruneCard() {
  const t = useT();
  const brand = useBrand();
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
    const timer = setInterval(() => setReload((n) => n + 1), BUSY_POLL_MS);
    return () => clearInterval(timer);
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
    const timer = setInterval(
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
      clearInterval(timer);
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
          text: keep("maintenance.prune.removed", {
            ...pl(r.removed),
            bytes: compactBytes(r.bytes_freed),
          }),
        },
      ];
      for (const s of r.skipped) {
        lines.push({
          tone: "idle",
          text: keep("maintenance.prune.skipped", {
            n: s.count.toLocaleString(),
            category: labelOf(s.category),
            reason: s.reason,
          }),
        });
      }
      for (const f of r.failed) {
        lines.push({
          tone: "down",
          text: keep("maintenance.prune.itemFailed", {
            item: f.item,
            category: labelOf(f.category),
            reason: f.reason,
          }),
        });
      }
      if (r.failed_total > r.failed.length) {
        lines.push({
          tone: "down",
          text: keep("maintenance.prune.moreFailures", pl(r.failed_total - r.failed.length)),
        });
      }
      setResult(lines);
    } catch (e) {
      setResult([
        e instanceof ApiError && e.status === 409
          ? busyLine((e.record as { busy?: { job?: string } } | undefined)?.busy?.job)
          : { tone: "down", text: keep("maintenance.prune.failed") },
      ]);
    } finally {
      setBusy(false);
      setConfirming(false);
      setReload((n) => n + 1);
    }
  };

  return (
    <section className={styles.section} aria-labelledby="prune-h">
      <h2 id="prune-h">{t("maintenance.prune.title")}</h2>
      <p className={styles.hint}>{t("maintenance.prune.hint", { product: brand.name })}</p>
      <h3 className={styles.subhead}>{t("maintenance.prune.caches")}</h3>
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
                  <span className={styles.pruneName}>{said(t, c.label)}</span>
                  <span className={styles.pruneHint}>{said(t, c.hint)}</span>
                </span>
              </label>
              <span className={styles.pruneCount} data-testid={`prune-count-${c.id}`}>
                {m
                  ? m.error
                    ? t("maintenance.prune.unmeasured")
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
            {t("maintenance.prune.confirm", { ...pl(items), bytes: compactBytes(bytes) })}
          </p>
          <p className={styles.hint}>
            {t("maintenance.prune.confirmHint", {
              labels: chosen.map((c) => said(t, c.label)).join(" · "),
            })}
          </p>
          <span className={styles.confirmRow}>
            <button
              type="button"
              className={`${styles.danger} ${styles.actionBtn}`}
              disabled={busy}
              onClick={() => void run()}
            >
              <Trash2 size={16} />{" "}
              {busy ? t("maintenance.prune.pruning") : t("maintenance.prune.confirmButton")}
            </button>
            <button
              type="button"
              className={`${styles.secBtnGhost} ${styles.actionBtn}`}
              onClick={() => setConfirming(false)}
              disabled={busy}
            >
              {t("maintenance.cancel")}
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
            <Trash2 size={16} /> {t("maintenance.prune.button", { n: chosen.length })}
          </button>
          {(runner !== null || loadError || unmeasured.length > 0) && (
            <RefreshButton
              onClick={() => setReload((n) => n + 1)}
              label={t("maintenance.prune.refresh")}
            />
          )}
          {info && (
            <span className={styles.inlineHint}>
              {t("maintenance.prune.counts", { ...pl(items), bytes: compactBytes(bytes) })}
            </span>
          )}
        </div>
      )}
      {unmeasured.length > 0 && !confirmOpen && (
        <ResultLines
          lines={[
            {
              tone: "down",
              text: keep("maintenance.prune.unmeasuredHint", {
                labels: unmeasured.map((c) => said(t, c.label)).join(" · "),
              }),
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
                ? keep("maintenance.prune.refreshFailed")
                : keep("maintenance.prune.measureFailed"),
            },
          ]}
        />
      )}
      {runner && !confirming && <ResultLines lines={[busyLine(runner.job)]} />}
      {info && items === 0 && unmeasured.length === 0 && !runner && (
        <p className={styles.hint}>{t("maintenance.prune.nothing")}</p>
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
const measuredBytes = (t: Translate, n: number | null) =>
  n === null ? t("maintenance.unknown") : compactBytes(n);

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
  const t = useT();
  const brand = useBrand();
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
  const [error, setError] = useState<Said | null>(null);
  const [notice, setNotice] = useState<Said | null>(null);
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
          throw new Error(asIs("Incomplete database measurement")); // internal: the catch shows a catalog line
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
          setNotice(keep("maintenance.compact.lost"));
          setJob(null);
          wanted.current = undefined;
          rememberJob(undefined, engine);
        }
        setError(keep("maintenance.compact.refreshFailed"));
      });
    return () => {
      cancelled = true;
    };
  }, [reload, engine, onTargets]);

  const running = jobRunning(job);
  const runner = info?.runner;
  useEffect(() => {
    if (!running && !runner) return;
    const timer = setInterval(() => setReload((n) => n + 1), BUSY_POLL_MS);
    return () => clearInterval(timer);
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
        throw new Error(asIs("Missing compaction job")); // internal: the catch shows a catalog line
      wanted.current = r.job.id;
      rememberJob(r.job.id, engine);
      setJob(r.job);
      setInfo(null);
      setReload((n) => n + 1);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        setNotice(keep("maintenance.compact.refused"));
        wanted.current = undefined;
        rememberJob(undefined, engine);
        setInfo(null);
        setReload((n) => n + 1);
      } else {
        setUncertain(true);
        setError(keep("maintenance.compact.uncertain"));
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
      text:
        job?.state === "checkpoint"
          ? t("maintenance.compact.runningCheckpoint", { product: brand.name, who })
          : job?.state === "checking"
            ? t("maintenance.compact.runningChecking", { product: brand.name, who })
            : t("maintenance.compact.runningVacuum", { product: brand.name, who }),
    });
  if (result?.vacuum === "done") {
    lines.push(...vacuumDoneLines(result));
  } else if (result?.vacuum === "rolled_back") {
    lines.push({
      tone: "down",
      text: t("maintenance.compact.rolledBack"),
    });
  } else if (result) {
    lines.push({
      tone: "attention",
      text:
        result.vacuum === "not_started"
          ? t("maintenance.compact.notStarted")
          : t("maintenance.compact.outcomeUnknown"),
    });
  }
  for (const b of result?.blockers ?? [])
    lines.push({ tone: "attention", text: b.detail });

  // Labelled from the roster (#853 P4), never a hardcoded product name.
  const title = t("maintenance.compact.title", { who });
  return (
    <div className={styles.databaseSection} aria-label={title}>
      <h3 className={styles.subhead}>{title}</h3>
      <dl className={styles.databaseStats}>
        <div>
          <dt>{t("maintenance.compact.size")}</dt>
          <dd>{c ? measuredBytes(t, c.db_bytes) : "…"}</dd>
        </div>
        <div>
          <dt>{t("maintenance.compact.wal")}</dt>
          <dd>{c ? measuredBytes(t, c.wal_bytes) : "…"}</dd>
        </div>
        <div>
          <dt>{t("maintenance.compact.reclaimable")}</dt>
          <dd>{c ? measuredBytes(t, c.reclaimable_bytes) : "…"}</dd>
        </div>
        <div>
          <dt>{t("maintenance.compact.holders")}</dt>
          <dd>
            {!c
              ? "…"
              : !c.holders || c.holders.unknown
                ? t("maintenance.unknown")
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
          {t("maintenance.compact.disk", {
            required: compactBytes(c.disk.database_required),
            free: compactBytes(c.disk.database_free),
          })}{" "}
          {c.disk.shared_filesystem
            ? t("maintenance.compact.diskShared")
            : t("maintenance.compact.diskTemp", {
                required: compactBytes(c.disk.temp_required),
                free: compactBytes(c.disk.temp_free),
              })}
        </p>
      )}
      <p className={styles.hint}>{t("maintenance.compact.hint", { who, product: brand.name })}</p>
      {confirmOpen ? (
        <div>
          <p className={styles.confirmText}>
            {t("maintenance.compact.confirm", {
              who,
              bytes: compactBytes(c.reclaimable_bytes!),
            })}
          </p>
          <p className={styles.hint}>
            {t("maintenance.compact.confirmHint", { who, product: brand.name })}
          </p>
          <div className={styles.confirmRow}>
            <button
              type="button"
              className={`${styles.danger} ${styles.actionBtn}`}
              onClick={() => void submit()}
            >
              {t("maintenance.compact.confirmButton")}
            </button>
            <button
              type="button"
              className={`${styles.secBtnGhost} ${styles.actionBtn}`}
              onClick={() => setConfirming(false)}
            >
              {t("maintenance.cancel")}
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
              ? t("maintenance.compact.starting")
              : running
                ? t("maintenance.compact.compacting")
                : t("maintenance.compact.button")}
          </button>
          <RefreshButton
            label={t("maintenance.compact.refresh")}
            onClick={() => setReload((n) => n + 1)}
          />
        </div>
      )}
      {notice && <ResultLines lines={[{ tone: "attention", text: notice }]} />}
      {error && <ResultLines lines={[{ tone: "down", text: error }]} />}
      {runner && !running && <ResultLines lines={[busyLine(runner.job)]} />}
      {job && (
        <p className={styles.hint}>
          {t("maintenance.compact.job", {
            id: job.id.slice(0, 8),
            when: new Date(job.started_at * 1000).toLocaleString(),
          })}
        </p>
      )}
      {lines.length > 0 && <ResultLines lines={lines} />}
    </div>
  );
}
