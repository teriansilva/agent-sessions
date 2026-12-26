import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { useT } from "../lib/i18n/useT";
import type { AiActivity } from "../types/api";
import styles from "./Settings.module.css";

type Translate = (id: string, values?: Record<string, unknown>) => string;

// The AI task kinds the platform registers (#441). Listed in a fixed order so the panel is
// stable; an unknown kind that turns up running is appended so nothing is hidden.
//
// Every kind the server tracks with `aitasks.track` / `aitasks.single_flight` belongs here. The
// list used to stop at the first three, so the orchestrator and every mission task showed only
// while running, under their raw id, and their last run was never shown at all (#956).
const KINDS: { kind: string; label: (t: Translate) => string }[] = [
  // `pulse-scan` (the session scan) was retired with the scan (#2179). A server older than that
  // that reports one running still shows it, under its raw id, like any unknown kind.
  { kind: "ai-review", label: (t) => t("aiSettings.activity.kind.aiReview") },
  { kind: "auto-sort", label: (t) => t("aiSettings.activity.kind.autoSort") },
  { kind: "orchestrator", label: (t) => t("aiSettings.activity.kind.orchestrator") },
  { kind: "mission-supervisor", label: (t) => t("aiSettings.activity.kind.missionSupervisor") },
  { kind: "mission-objectives", label: (t) => t("aiSettings.activity.kind.missionObjectives") },
  // #967 P2: a new mission plans itself, and Plan again runs under the same kind. A plan skipped for
  // want of an AI endpoint settles without raising, so it lists as a run, not a failure.
  { kind: "mission-plan", label: (t) => t("aiSettings.activity.kind.missionPlan") },
  { kind: "mission-question", label: (t) => t("aiSettings.activity.kind.missionQuestion") },
  // `pulse-chat` is the single-flight kind shared by mission chat turns and Ask.
  { kind: "pulse-chat", label: (t) => t("aiSettings.activity.kind.pulseChat") },
  // #1086: the Recent work summary above Ask.
  { kind: "work-recap", label: (t) => t("aiSettings.activity.kind.workRecap") },
];

const POLL_MS = 3000;

function elapsed(t: Translate, since: number): string {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - since));
  if (s < 60) return t("aiSettings.activity.seconds", { n: String(s) });
  if (s < 3600) return t("aiSettings.activity.minutes", { n: String(Math.floor(s / 60)) });
  return t("aiSettings.activity.hours", { n: String(Math.floor(s / 3600)) });
}

function ago(t: Translate, at: number): string {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - at));
  if (s < 60) return t("aiSettings.activity.justNow");
  if (s < 3600) return t("aiSettings.activity.minutesAgo", { n: String(Math.floor(s / 60)) });
  if (s < 86400) return t("aiSettings.activity.hoursAgo", { n: String(Math.floor(s / 3600)) });
  return t("aiSettings.activity.daysAgo", { n: String(Math.floor(s / 86400)) });
}

/** Shared AI-activity panel (#441 Phase 6): what AI work is running right now (mission-control
 *  scans, AI-review / auto-sort sweeps, orchestrator passes and mission tasks, plus their
 *  on-demand runs) and the last run per kind. Polls
 *  /api/ai/activity while mounted — the first home for the platform's growing set of AI
 *  features, and how the "two scans never overlap" guarantee becomes observable. */
export function AiActivityPanel() {
  const t = useT();
  const [activity, setActivity] = useState<AiActivity | null>(null);
  // A 1s ticker so a running task's elapsed time advances between the slower polls.
  const [, setTick] = useState(0);

  useEffect(() => {
    let live = true;
    const poll = () =>
      api
        .aiActivity()
        .then((a) => live && setActivity(a))
        .catch(() => {});
    void poll();
    const pid = setInterval(() => void poll(), POLL_MS);
    const tid = setInterval(() => live && setTick((n) => n + 1), 1000);
    return () => {
      live = false;
      clearInterval(pid);
      clearInterval(tid);
    };
  }, []);

  const running = activity?.running ?? [];
  const last = activity?.last ?? {};
  // Known kinds first, then any running kind we didn't anticipate.
  const extraRunning = running
    .map((r) => r.kind)
    .filter((k) => !KINDS.some((x) => x.kind === k));
  const rows = [
    ...KINDS.map((x) => ({ kind: x.kind, label: x.label(t) })),
    ...[...new Set(extraRunning)].map((k) => ({ kind: k, label: k })),
  ];

  return (
    <section className={styles.section} aria-labelledby="ai-activity-h">
      <h2 id="ai-activity-h">{t("aiSettings.activity.title")}</h2>
      <p className={styles.hint}>{t("aiSettings.activity.hint")}</p>
      <ul className={styles.activityList} aria-live="polite">
        {rows.map(({ kind, label }) => {
          const run = running.find((r) => r.kind === kind);
          const seen = last[kind];
          return (
            <li key={kind} className={styles.activityRow}>
              <span
                className={`hud-led ${run ? "up" : "idle"}`}
                aria-hidden="true"
              />
              <span className={styles.activityName}>{label}</span>
              <span className={styles.activityState}>
                {run
                  ? run.detail
                    ? t("aiSettings.activity.runningDetail", { elapsed: elapsed(t, run.started_at), detail: run.detail })
                    : t("aiSettings.activity.running", { elapsed: elapsed(t, run.started_at) })
                  : seen
                    ? seen.ok
                      ? t("aiSettings.activity.ran", { when: ago(t, seen.finished_at) })
                      : t("aiSettings.activity.failed", { when: ago(t, seen.finished_at) })
                    : t("aiSettings.activity.idle")}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
