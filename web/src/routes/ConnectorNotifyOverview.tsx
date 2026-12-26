/** "Where notifications go" (#2801): one read-only view of which kinds each sending connection
 *  carries, from which sources and with which quiet hours.
 *
 *  **Nothing is asked for it.** It is a reading of the `/api/connectors` answer the page already
 *  holds, so it can never disagree with the cards below it. A room's member count is not in that
 *  answer, so it is not shown here; the connection's own form reads it.
 *
 *  **A table on a wide screen, one card per connection at 800 px and under.** Both are rendered
 *  and the stylesheet shows exactly one (`display: none` on the other), so a screen reader meets
 *  the facts once. Every state is a word ("Sent", "Not sent"), never a colour alone.
 *
 *  **Read-only.** "Change" only moves focus to that connection's Notifications form. */
import {
  NOTIFY_CLASSES,
  NOTIFY_CLASS_ROW,
  NOTIFY_CLASS_WORD,
  notifyRouteViews,
  type ConnectorInstance,
  type ConnectorManifest,
} from "../lib/connectors";
import { protect, rich } from "../lib/i18n/rich";
import { useT } from "../lib/i18n/useT";

import styles from "./ConnectorsSettings.module.css";
import settings from "./Settings.module.css";

export function ConnectorNotifyOverview({
  instances,
  manifests,
  onChange,
}: {
  instances: readonly ConnectorInstance[];
  manifests: ReadonlyMap<string, ConnectorManifest>;
  /** Open this connection's Notifications form. */
  onChange: (instanceId: string) => void;
}) {
  const t = useT();
  const routes = notifyRouteViews(instances, manifests);
  const title = (r: (typeof routes)[number]) => `${r.connector} · ${r.audience}`;
  const change = (r: (typeof routes)[number], where: string) => (
    <button
      type="button"
      className={settings.secBtnGhost}
      onClick={() => onChange(r.id)}
      aria-label={t("connectors.overview.changeAria", { title: title(r) })}
      data-testid={`notify-overview-change-${where}`}
    >
      {t("connectors.overview.change")}
    </button>
  );
  return (
    <div className={styles.overview} data-testid="notify-overview">
      <h3 className={settings.subhead} id="notify-overview-h">
        {t("connectors.overview.title")}
      </h3>
      {routes.length === 0 ? (
        <p className={settings.hint} data-testid="notify-overview-empty">
          {t("connectors.overview.empty")}
        </p>
      ) : (
        <>
          <p className={settings.hint}>{t("connectors.overview.count", { n: routes.length })}</p>
          <div className={styles.overviewWide}>
            <table
              className={styles.overviewTable}
              aria-labelledby="notify-overview-h"
              data-testid="notify-overview-table"
            >
              <thead>
                <tr>
                  <th scope="col">{t("connectors.overview.kind")}</th>
                  {routes.map((r) => (
                    <th key={r.id} scope="col">
                      {r.connector}
                      <span className={styles.overviewSub}>{r.audience}</span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {NOTIFY_CLASSES.map((c) => (
                  <tr key={c}>
                    <th scope="row">{NOTIFY_CLASS_ROW[c]}</th>
                    {routes.map((r) =>
                      r.sent.includes(c) ? (
                        <td key={r.id} className={styles.overviewYes}>
                          {t("connectors.overview.sent")}
                        </td>
                      ) : (
                        <td key={r.id} className={styles.overviewNo}>
                          {t("connectors.overview.notSent")}
                        </td>
                      ),
                    )}
                  </tr>
                ))}
                <tr>
                  <th scope="row">
                    {t("connectors.overview.from")}
                    <span className={styles.overviewSub}>
                      {t("connectors.overview.whichSources")}
                    </span>
                  </th>
                  {routes.map((r) => (
                    <td key={r.id}>{r.from}</td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">{t("connectors.overview.quiet")}</th>
                  {routes.map((r) => (
                    <td key={r.id}>{r.quiet ?? t("connectors.overview.none")}</td>
                  ))}
                </tr>
                <tr>
                  <th scope="row">
                    <span className={styles.overviewSub}>
                      {t("connectors.overview.openForm")}
                    </span>
                  </th>
                  {routes.map((r) => (
                    <td key={r.id}>{change(r, "table")}</td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>
          <ul
            className={styles.overviewCards}
            aria-labelledby="notify-overview-h"
            data-testid="notify-overview-cards"
          >
            {routes.map((r) => (
              <li
                key={r.id}
                className={styles.overviewCard}
                data-testid="notify-overview-card"
              >
                <b className={styles.name}>{title(r)}</b>
                <ul className={styles.overviewFacts}>
                  {r.sent.length > 0 && (
                    <li>
                      {rich(
                        t(
                          "connectors.overview.sentList",
                          protect({ list: r.sent.map((c) => NOTIFY_CLASS_WORD[c]).join(", ") }),
                        ),
                        [(s) => <span className={styles.overviewYes}>{s}</span>],
                      )}
                    </li>
                  )}
                  {r.notSent.length > 0 && (
                    <li>
                      {rich(
                        t(
                          "connectors.overview.notSentList",
                          protect({ list: r.notSent.map((c) => NOTIFY_CLASS_WORD[c]).join(", ") }),
                        ),
                        [(s) => <span className={styles.overviewNo}>{s}</span>],
                      )}
                    </li>
                  )}
                  <li>
                    {r.quiet
                      ? t("connectors.overview.fromQuiet", { from: r.from, quiet: r.quiet })
                      : t("connectors.overview.fromNoQuiet", { from: r.from })}
                  </li>
                </ul>
                <div className={styles.actions}>{change(r, "card")}</div>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
