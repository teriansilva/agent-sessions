/** Settings → AI → HQ → On its own → Set up by HQ (#2792, epic #2494 P14). What HQ set up from the
 *  workflow gallery itself is ordinary building blocks, and the automation is the truth (#2653):
 *  this is a view of the automations whose recorded origin is HQ (`made_from.by`), read from the
 *  automations list itself. Nothing is stored here. Each row links to its automation, where it is
 *  changed, turned off or deleted with its own controls; the Undo on HQ's line in its conversation
 *  removes it while it is unchanged. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { automationPath } from "../lib/routes";
import type { Automation } from "../types/automations";
import styles from "./Settings.module.css";

const when = (ts: number) =>
  new Date(ts * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

function stateOf(a: Automation): string {
  if (a.needs_reapproval) return "Waiting for your approval";
  if (!a.enabled) return "Off";
  if (a.paused) return "Paused";
  return "On";
}

export function HqSetupsList() {
  const [rows, setRows] = useState<Automation[] | null>(null);
  const [readError, setReadError] = useState(false);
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
      const got = await api.automations();
      if (!live.current) return;
      if (got && Array.isArray(got.automations)) {
        setRows(got.automations.filter((a) => a.made_from?.by === "hq"));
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

  return (
    <div data-testid="hq-setups">
      <h3 className={styles.subhead}>Set up by HQ</h3>
      <p className={styles.hint}>
        Recurring work HQ set up from the workflow gallery itself. Each is an ordinary automation:
        open it to change it, turn it off or delete it. Undo on HQ&rsquo;s line in its conversation
        removes it while you haven&rsquo;t changed it.
      </p>
      {readError ? (
        <div role="alert" className={styles.err} data-testid="hq-setups-unreadable">
          <p>Couldn&rsquo;t read your automations.</p>
          <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
            Retry
          </button>
        </div>
      ) : rows === null ? null : rows.length === 0 ? (
        <p className={styles.hint} data-testid="hq-setups-empty">
          Nothing yet. When HQ sets up a gallery item itself, it shows here.
        </p>
      ) : (
        <ul className={styles.initiativeList} aria-label="Set up by HQ">
          {rows.map((a) => (
            <li key={a.id} className={styles.initiativeItem} data-testid={`hq-setup-${a.id}`}>
              <span className={styles.authorityName}>
                <Link to={automationPath(a.id)}>{a.name}</Link>
              </span>
              <span className={styles.initiativeMeta}>
                {stateOf(a)}
                {a.made_from?.title ? ` · from “${a.made_from.title}”` : ""}
                {a.made_from?.at ? ` · set up ${when(a.made_from.at)}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
