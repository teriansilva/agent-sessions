/** Settings → AI → HQ → On its own → Follow-ups HQ left itself (#2792, epic #2494 P14). HQ leaves
 *  itself a follow-up when it says it will look at something again; at its next look it starts
 *  a turn on it. The Commander sees every open one here and can Cancel it (a compare-and-set on
 *  its revision). HQ's note is shown as HQ's own words. A one-shot follow-up whose look was
 *  interrupted, stopped or failed has no next look: it says so, and waits for HQ's next turn or a
 *  Cancel. A repeating one moves on to its next time instead. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { Stamp } from "../components/hud/Meters";
import { ApiError, api } from "../lib/api";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import { hqConversationPath } from "../lib/routes";
import type { HqFollowup, HqFollowupRepeat, HqFollowups } from "../types/hq";
import styles from "./Settings.module.css";

const when = (ts: number) =>
  new Date(ts * 1000).toLocaleString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

type T = ReturnType<typeof useT>;

/** Why a one-shot follow-up has no next look; `at` is the time of its last look, if it had one. */
function lastWhy(t: T, last: { outcome: string; at: string } | null): string {
  if (!last) return t("hqSettings.followups.last.none");
  switch (last.outcome) {
    case "interrupted":
      return t("hqSettings.followups.last.interrupted", { at: last.at });
    case "stopped":
      return t("hqSettings.followups.last.stopped", { at: last.at });
    case "failed":
      return t("hqSettings.followups.last.failed", { at: last.at });
    default:
      return t("hqSettings.followups.last.noneAt", { at: last.at });
  }
}

function dayName(t: T, d: string): string {
  switch (d) {
    case "mon":
      return t("hqSettings.followups.day.mon");
    case "tue":
      return t("hqSettings.followups.day.tue");
    case "wed":
      return t("hqSettings.followups.day.wed");
    case "thu":
      return t("hqSettings.followups.day.thu");
    case "fri":
      return t("hqSettings.followups.day.fri");
    case "sat":
      return t("hqSettings.followups.day.sat");
    case "sun":
      return t("hqSettings.followups.day.sun");
    default:
      return d;
  }
}

/** A repeat in the Commander's words (the server's local time, as HQ set it). */
function repeatLabel(t: T, r: HqFollowupRepeat | null | undefined): string {
  if (!r) return t("hqSettings.followups.repeat.once");
  if ("every_days" in r)
    return r.every_days > 1
      ? t("hqSettings.followups.repeat.everyDays", { days: r.every_days, at: r.at })
      : t("hqSettings.followups.repeat.everyDay", { at: r.at });
  return t("hqSettings.followups.repeat.weekdays", { days: r.weekdays.map((d) => dayName(t, d)).join(", "), at: r.at });
}

function isFollowups(v: unknown): v is HqFollowups {
  return typeof v === "object" && v !== null && Array.isArray((v as HqFollowups).followups);
}

function stateLine(t: T, f: HqFollowup): string | null {
  if (f.looking) return t("hqSettings.followups.looking");
  if (f.next_look === null) return lastWhy(t, f.last ? { outcome: f.last.outcome, at: when(f.last.at) } : null);
  if (f.late) return t("hqSettings.followups.late", { when: when(f.next_look) });
  return null;
}

export function HqFollowupsList({ on, names }: { on: boolean; names: Map<string, string> }) {
  const t = useT();
  const [data, setData] = useState<HqFollowups | null>(null);
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const live = useRef(true);
  useEffect(() => {
    // Set on setup too: StrictMode replays effects, and a ref left false would drop every read.
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    try {
      const next = await api.hqFollowups();
      if (!live.current) return;
      if (isFollowups(next)) {
        setData(next);
        setReadError(false);
      } else setReadError(true);
    } catch {
      if (live.current) setReadError(true);
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  const cancel = async (f: HqFollowup) => {
    setBusy(true);
    setError(null);
    try {
      await api.cancelHqFollowup(f.id, f.revision);
    } catch (e) {
      if (live.current)
        setError(
          e instanceof ApiError && e.status === 409
            ? keep("hqSettings.followups.changed")
            : keep("hqSettings.followups.cancelFailed"),
        );
    } finally {
      await load();
      if (live.current) setBusy(false);
    }
  };

  const unreadable = readError || data?.unreadable;
  const rows = data?.followups ?? [];
  return (
    <div data-testid="hq-followups">
      <h3 className={styles.subhead}>{t("hqSettings.followups.title")}</h3>
      <p className={styles.hint}>{t("hqSettings.followups.hint")}</p>
      {unreadable ? (
        <div role="alert" className={styles.err} data-testid="hq-followups-unreadable">
          <p>{t("hqSettings.followups.unreadable")}</p>
          <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
            {t("hqSettings.followups.retry")}
          </button>
        </div>
      ) : data === null ? null : (
        <>
          {!on && rows.length > 0 && (
            <p className={styles.authorityLater} data-testid="hq-followups-paused">
              {t("hqSettings.followups.paused")}
            </p>
          )}
          {rows.length === 0 ? (
            <p className={styles.hint} data-testid="hq-followups-empty">
              {t("hqSettings.followups.empty")}
            </p>
          ) : (
            <>
              <p className={styles.initiativeMeta}>
                {t("hqSettings.followups.count", { open: rows.length, max: data.open_max })}
              </p>
              <ul className={styles.initiativeList} aria-label={t("hqSettings.followups.title")}>
                {rows.map((f) => {
                  const line = stateLine(t, f);
                  return (
                    <li key={f.id} className={styles.initiativeItem} data-testid={`hq-followup-${f.id}`}>
                      <span className={styles.authorityName}>
                        {f.title}
                        {f.tainted ? <Stamp tone="warn">{t("hqSettings.followups.tainted")}</Stamp> : null}
                      </span>
                      {f.why ? (
                        <span className={styles.initiativeBody}>
                          <b>{t("hqSettings.followups.note")}</b> {f.why}
                        </span>
                      ) : null}
                      {line ? (
                        <span className={styles.initiativeBody} data-testid="hq-followup-state">
                          {line}
                        </span>
                      ) : null}
                      <span className={styles.initiativeMeta}>
                        {f.next_look !== null
                          ? t("hqSettings.followups.nextLook", { when: when(f.next_look) })
                          : t("hqSettings.followups.noNextLook")}
                        {` · ${repeatLabel(t, f.repeat)}`}
                        {f.projects.length
                          ? ` · ${f.projects.map((p) => names.get(p) ?? t("hqSettings.followups.removedProject")).join(", ")}`
                          : ""}
                        {f.cid ? (
                          <>
                            {" · "}
                            <Link to={hqConversationPath(f.cid)}>{t("hqSettings.followups.conversation")}</Link>
                          </>
                        ) : null}
                      </span>
                      <div className={styles.twofaActions}>
                        <button
                          type="button"
                          className={styles.secBtnGhost}
                          disabled={busy}
                          onClick={() => void cancel(f)}
                          data-testid="hq-followup-cancel"
                        >
                          {t("hqSettings.followups.cancel")}
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </>
      )}
      {error && (
        <p role="alert" className={styles.err}>
          {said(t, error)}
        </p>
      )}
    </div>
  );
}
