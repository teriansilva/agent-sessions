/** "What is going on right now" above the mission thread (#1064 Phase 2).
 *
 *  One line per held session, polled from `GET /api/missions/{id}/now` every `NOW_POLL_MS` while
 *  the tab is visible. Neutral on purpose: only `producing` carries the live colour. "At a prompt"
 *  is information here, not an alert — the bell and the decision cards own asking the operator for
 *  something, and a second amber surface would compete with them.
 *
 *  Fenced per mission: every reading carries the mission it was requested for and renders only on
 *  that mission, and the effect's `live` flag drops a response that lands after a switch — mission
 *  A's sessions never paint on B. */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { api } from "../../lib/api";
import { sessionPathFromKey } from "../../lib/format";
import { t as tr } from "../../lib/i18n/runtime";
import { useT } from "../../lib/i18n/useT";
import type { MissionNow } from "../../types/api";

import action from "../ui/actionButton.module.css";
import styles from "./mission.module.css";
import {
  NOW_POLL_MS,
  nowPhrase,
  recapPhrase,
  sessionLabel,
} from "./missionNow";
import { useEngineRoster } from "../../app/engineRoster";

const DOT: Record<string, string> = {
  producing: styles.nowProducing,
  at_prompt: styles.nowAtPrompt,
  quiet: styles.nowQuiet,
  unobserved: styles.nowUnobserved,
};

const REPORT_STATE: Record<string, () => string> = {
  blocked: () => tr("missions.now.report.blocked"),
  needs_decision: () => tr("missions.now.report.needsDecision"),
  done: () => tr("missions.now.report.done"),
};

interface Reading {
  /** The mission this reading was requested for. A reading for any other mission is not shown. */
  id: string;
  now: MissionNow | null;
  failed: boolean;
}

export function MissionNowStrip({ missionId }: { missionId: string }) {
  // `sessionLabel` strips each engine's id prefix from the roster (#853 P4): re-render when it lands.
  useEngineRoster();
  // Also subscribes the strip to the language: the phrases (`missionNow.ts`) read it at render.
  const t = useT();
  const [reading, setReading] = useState<Reading | null>(null);
  const mine = reading?.id === missionId ? reading : null;
  const now = mine?.now ?? null;
  const failed = mine?.failed ?? false;

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      timer = null;
      try {
        const r = await api.missionNow(missionId);
        if (!live) return;
        // A body without a sessions array is not a reading; never render it as "no session".
        if (!Array.isArray(r?.sessions)) throw new Error("malformed");
        setReading({ id: missionId, now: r, failed: false });
      } catch {
        // A failed poll keeps the last reading rather than blanking the strip.
        if (live)
          setReading((prev) => ({
            id: missionId,
            now: prev?.id === missionId ? prev.now : null,
            failed: true,
          }));
      }
      if (live && !document.hidden) timer = setTimeout(tick, NOW_POLL_MS);
    };
    const onVis = () => {
      if (document.hidden) {
        if (timer) clearTimeout(timer);
        timer = null;
      } else if (!timer) {
        void tick();
      }
    };
    void tick();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [missionId]);

  if (!now) {
    return failed ? (
      <div className={styles.nowStrip} data-testid="mission-now" role="status">
        <span className={styles.nowHead}>{t("missions.now.head")}</span>
        <span className={styles.nowMuted}>{t("missions.now.unavailable")}</span>
      </div>
    ) : null;
  }
  return (
    <div
      className={styles.nowStrip}
      data-testid="mission-now"
      role="status"
      aria-live="off"
    >
      <span className={styles.nowHead}>{t("missions.now.head")}</span>
      {now.sessions.length === 0 ? (
        <span className={styles.nowMuted}>
          {t("missions.now.noSession")}
        </span>
      ) : (
        <ul className={styles.nowList}>
          {now.sessions.map((s) => {
            const recap = recapPhrase(s);
            const label = sessionLabel(s.session_key);
            // An API member (#1900) has no screen to peek at: its turns and approvals live in its
            // conversation, so the row offers the way there.
            const pane = s.api ? sessionPathFromKey(s.session_key) : null;
            return (
              <li
                key={s.session_key}
                className={styles.nowRow}
                data-testid="mission-now-row"
                data-status={s.status}
              >
                <span
                  className={`${styles.nowDot} ${DOT[s.status] ?? styles.nowUnobserved}`}
                  aria-hidden
                />
                <span className={styles.nowWho}>{label}</span>
                {s.api ? (
                  <span className={styles.nowApi} data-testid="mission-now-api">
                    {t("missions.now.api")}
                  </span>
                ) : null}
                <span className={styles.nowWhat}>{nowPhrase(s)}</span>
                {recap ? (
                  <span
                    className={`${styles.nowMuted} ${s.recap_older_than_output ? styles.nowStale : ""}`}
                  >
                    {recap}
                  </span>
                ) : null}
                {/* The agent's current report to HQ (#1882): its own words, as text. The
                    mission's escalation decides what reaches the Commander. */}
                {s.report ? (
                  <span className={styles.nowReport} data-testid="mission-now-report">
                    <span className={styles.nowReportTag}>
                      {s.report.state === "progress"
                        ? t("missions.now.agentSays")
                        : t("missions.now.agentSaysState", { state: REPORT_STATE[s.report.state]?.() })}
                    </span>{" "}
                    {s.report.summary}
                    {s.report.question ? t("missions.now.question", { question: s.report.question }) : ""}
                  </span>
                ) : null}
                {pane ? (
                  <Link
                    to={pane}
                    className={`${action.ghost} ${action.compact} ${styles.nowLink}`}
                    aria-label={t("missions.now.openConversationAria", { label })}
                    data-testid="mission-now-conversation"
                  >
                    {t("missions.now.conversation")}
                  </Link>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {failed ? (
        <span className={styles.nowMuted}>{t("missions.now.refreshFailed")}</span>
      ) : null}
    </div>
  );
}
