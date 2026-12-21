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

const LAST: Record<string, string> = {
  interrupted: "The look was interrupted by a restart. It isn't retried on its own",
  stopped: "The look was stopped",
  failed: "The look failed",
};

const DAY: Record<string, string> = {
  mon: "Mon",
  tue: "Tue",
  wed: "Wed",
  thu: "Thu",
  fri: "Fri",
  sat: "Sat",
  sun: "Sun",
};

/** A repeat in the Commander's words (the server's local time, as HQ set it). */
function repeatLabel(r: HqFollowupRepeat | null | undefined): string {
  if (!r) return "Once";
  if ("every_days" in r)
    return r.every_days > 1 ? `Every ${r.every_days} days at ${r.at}` : `Every day at ${r.at}`;
  return `Every ${r.weekdays.map((d) => DAY[d] ?? d).join(", ")} at ${r.at}`;
}

function isFollowups(v: unknown): v is HqFollowups {
  return typeof v === "object" && v !== null && Array.isArray((v as HqFollowups).followups);
}

function stateLine(f: HqFollowup): string | null {
  if (f.looking) return "HQ is looking at it now.";
  if (f.next_look === null) {
    const why = (f.last && LAST[f.last.outcome]) ?? "It has no next look";
    return `${why}${f.last ? ` at ${when(f.last.at)}` : ""}. HQ's next turn sees it and sets a new look, or you cancel it.`;
  }
  if (f.late) return `Due since ${when(f.next_look)}. One look when HQ on its own is on again.`;
  return null;
}

export function HqFollowupsList({ on, names }: { on: boolean; names: Map<string, string> }) {
  const [data, setData] = useState<HqFollowups | null>(null);
  const [readError, setReadError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
            ? "It changed meanwhile. The list was read again; cancel it again if you still want to."
            : "It could not be cancelled. Nothing changed.",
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
      <h3 className={styles.subhead}>Follow-ups HQ left itself</h3>
      <p className={styles.hint}>
        When HQ says it will look at something again, it leaves itself a follow-up. At its next look
        HQ starts a turn on it, like a standing instruction, under the same Authority. Recurring
        work repeats at most once a day and moves to its next time after each look. Cancel stops
        every later look; what HQ already did stays.
      </p>
      {unreadable ? (
        <div role="alert" className={styles.err} data-testid="hq-followups-unreadable">
          <p>Couldn&rsquo;t read the follow-ups. None of them runs until they can be read again.</p>
          <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
            Retry
          </button>
        </div>
      ) : data === null ? null : (
        <>
          {!on && rows.length > 0 && (
            <p className={styles.authorityLater} data-testid="hq-followups-paused">
              HQ on its own is off. Follow-ups wait: one whose time passes gets one look when HQ on
              its own is on again. Nothing is caught up in a burst.
            </p>
          )}
          {rows.length === 0 ? (
            <p className={styles.hint} data-testid="hq-followups-empty">
              No follow-ups. HQ leaves one when it tells you it will look again.
            </p>
          ) : (
            <>
              <p className={styles.initiativeMeta}>
                {rows.length} open of {data.open_max}
              </p>
              <ul className={styles.initiativeList} aria-label="Follow-ups HQ left itself">
                {rows.map((f) => {
                  const line = stateLine(f);
                  return (
                    <li key={f.id} className={styles.initiativeItem} data-testid={`hq-followup-${f.id}`}>
                      <span className={styles.authorityName}>
                        {f.title}
                        {f.tainted ? <Stamp tone="warn">AFTER UNTRUSTED TEXT</Stamp> : null}
                      </span>
                      {f.why ? (
                        <span className={styles.initiativeBody}>
                          <b>HQ&rsquo;s note:</b> {f.why}
                        </span>
                      ) : null}
                      {line ? (
                        <span className={styles.initiativeBody} data-testid="hq-followup-state">
                          {line}
                        </span>
                      ) : null}
                      <span className={styles.initiativeMeta}>
                        {f.next_look !== null ? `Next look ${when(f.next_look)}` : "No next look"}
                        {` · ${repeatLabel(f.repeat)}`}
                        {f.projects.length
                          ? ` · ${f.projects.map((p) => names.get(p) ?? "a removed project").join(", ")}`
                          : ""}
                        {f.cid ? (
                          <>
                            {" · "}
                            <Link to={hqConversationPath(f.cid)}>From its conversation</Link>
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
                          Cancel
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
          {error}
        </p>
      )}
    </div>
  );
}
