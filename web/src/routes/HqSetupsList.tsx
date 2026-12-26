/** Settings → AI → HQ → On its own → Set up by HQ (#2792, epic #2494 P14). What HQ set up from the
 *  workflow gallery itself is ordinary building blocks, and the automation is the truth (#2653):
 *  this is a view of the automations whose recorded origin is HQ (`made_from.by`), read from the
 *  automations list itself. Nothing is stored here. Each row links to its automation, where it is
 *  changed, turned off or deleted with its own controls; the Undo on HQ's line in its conversation
 *  removes it while it is unchanged. */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { api } from "../lib/api";
import { useT } from "../lib/i18n/useT";
import { automationPath } from "../lib/routes";
import type { Automation } from "../types/automations";
import styles from "./Settings.module.css";

const when = (ts: number) =>
  new Date(ts * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

function stateOf(t: ReturnType<typeof useT>, a: Automation): string {
  if (a.needs_reapproval) return t("hqSettings.setups.waiting");
  if (!a.enabled) return t("hqSettings.setups.off");
  if (a.paused) return t("hqSettings.setups.paused");
  return t("hqSettings.setups.on");
}

export function HqSetupsList() {
  const t = useT();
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
      <h3 className={styles.subhead}>{t("hqSettings.setups.title")}</h3>
      <p className={styles.hint}>{t("hqSettings.setups.hint")}</p>
      {readError ? (
        <div role="alert" className={styles.err} data-testid="hq-setups-unreadable">
          <p>{t("hqSettings.setups.unreadable")}</p>
          <button type="button" className={styles.secBtnGhost} onClick={() => void load()}>
            {t("hqSettings.setups.retry")}
          </button>
        </div>
      ) : rows === null ? null : rows.length === 0 ? (
        <p className={styles.hint} data-testid="hq-setups-empty">
          {t("hqSettings.setups.empty")}
        </p>
      ) : (
        <ul className={styles.initiativeList} aria-label={t("hqSettings.setups.title")}>
          {rows.map((a) => (
            <li key={a.id} className={styles.initiativeItem} data-testid={`hq-setup-${a.id}`}>
              <span className={styles.authorityName}>
                <Link to={automationPath(a.id)}>{a.name}</Link>
              </span>
              <span className={styles.initiativeMeta}>
                {stateOf(t, a)}
                {a.made_from?.title ? ` · ${t("hqSettings.setups.from", { title: a.made_from.title })}` : ""}
                {a.made_from?.at ? ` · ${t("hqSettings.setups.setUp", { when: when(a.made_from.at) })}` : ""}
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
