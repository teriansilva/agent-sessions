/** What happened in one run (#2981 P1b), newest first, from the server's records. An entry about a
 *  step goes to that step. */
import { stepWords } from "../../lib/automations";
import { formatTime, siteLocale } from "../../lib/i18n/format";
import { useT } from "../../lib/i18n/useT";
import type { AutomationFlow, FlowEvent } from "../../types/automationFlow";
import styles from "./flow.module.css";

/** The time, and the day as well once it isn't today. */
function clock(at: number): string {
  const day: Intl.DateTimeFormatOptions =
    new Date(at * 1000).toDateString() === new Date().toDateString() ? {} : { day: "numeric", month: "short" };
  return formatTime(at * 1000, { ...day, hour: "2-digit", minute: "2-digit", second: "2-digit" }, siteLocale("GB"));
}

export function FlowHistory({ flow, onShow }: { flow: AutomationFlow; onShow: (step: string) => void }) {
  const t = useT();
  const titles = new Map(flow.steps.map((s) => [s.id, s.title]));
  const words = (e: FlowEvent): string => {
    if (!e.step) return stepWords(e.event);
    const name = titles.get(e.step) ?? e.step;
    const title = (e.episode ?? 1) > 1 ? t("flow.history.round", { title: name, n: String(e.episode) }) : name;
    switch (e.event) {
      case "started":
        return t("flow.history.started", { title });
      case "done":
        return t("flow.history.done", { title });
      case "failed":
        return t("flow.history.failed", { title });
      case "stopped":
        return t("flow.history.stopped", { title });
      case "refused":
        return t("flow.history.refused", { title });
      default:
        return t("flow.history.unknown", { title });
    }
  };
  const omitted = flow.history_omitted;
  const time = (at: number) => {
    const when = clock(at);
    return <time dateTime={new Date(at * 1000).toISOString()}>{when}</time>;
  };
  return (
    <section className={styles.history} aria-labelledby="flow-history" data-testid="flow-history">
      <h2 id="flow-history" className={styles.rowTitle}>
        {t("flow.history.title")}
      </h2>
      {flow.history.length === 0 ? (
        <p className={styles.detail}>{t("flow.history.empty")}</p>
      ) : (
        <ol className={styles.events} reversed>
          {flow.history.map((e, i) => {
            const step = e.step;
            const key = omitted + i; // its place in the whole history, which only grows
            return (
              <li key={key} data-testid="flow-event">
                {step && titles.has(step) ? (
                  <button type="button" className={styles.event} onClick={() => onShow(step)}>
                    {time(e.at)}
                    <span>{words(e)}</span>
                  </button>
                ) : (
                  <div className={styles.event}>
                    {time(e.at)}
                    <span>{words(e)}</span>
                  </div>
                )}
              </li>
            );
          }).reverse()}
        </ol>
      )}
      {omitted > 0 && <p className={styles.detail}>{t("flow.history.omitted", { count: omitted, n: String(omitted) })}</p>}
    </section>
  );
}
