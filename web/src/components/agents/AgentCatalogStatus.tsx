import { useBrand } from "../../app/brand";
import { useT } from "../../lib/i18n/useT";
import type { PluginCatalog } from "../../types/plugins";
import button from "../ui/actionButton.module.css";
import s from "../plugins/PluginSetup.module.css";

type T = (id: string, values?: Record<string, unknown>) => string;

const date = (value: number | null | undefined, t: T) =>
  value ? new Date(value * 1000).toLocaleString() : t("agents.catalog.notChecked");

/** The public agent catalog (#1994): always checked, and installed agents update themselves. No
 *  switches here: pausing is Settings → Updates (one switch for BattleLab and its agents), and the
 *  publisher's expiry warnings are the publisher host's own config. */
export function AgentCatalogStatus({ feed, busy, refresh }: {
  feed: PluginCatalog["feed"] | undefined; busy: boolean;
  refresh: () => void;
}) {
  const t = useT();
  const product = useBrand().name;
  return <section className={`${s.panel} ${s.stack}`} aria-label={t("agents.catalog.title")}>
    <div className={s.row}>
      <h2>{t("agents.catalog.title")}</h2>
      <span>{feed?.state === "unavailable" ? t("agents.catalog.trustUnavailable") : feed?.source === "bundled" ? t("agents.catalog.bundled") : feed?.sequence ? t("agents.catalog.signed", { sequence: String(feed.sequence) }) : t("agents.catalog.loading")}</span>
    </div>
    <p>{t("agents.catalog.lede", { product })}</p>
    {feed?.refresh && !feed.refresh.automatic && <p className={s.note} role="status">{t("agents.catalog.paused")}</p>}
    {feed?.stale && <p className={s.note}>{t("agents.catalog.expired")}</p>}
    {feed?.refresh?.error && <p className={s.note} role="status">{feed.refresh.error}</p>}
    {feed?.refresh && <dl className={s.kv}>
      <dt>{t("agents.catalog.lastAttempt")}</dt><dd>{date(feed.refresh.last_attempt, t)}</dd>
      <dt>{t("agents.catalog.lastSuccess")}</dt><dd>{date(feed.refresh.last_success, t)}</dd>
    </dl>}
    <div className={s.row}>
      {feed?.definitions_url && <a className={button.ghost} href={feed.definitions_url} target="_blank" rel="noreferrer">{t("agents.catalog.definitions")}</a>}
      {feed?.history_url && <a className={button.ghost} href={feed.history_url} target="_blank" rel="noreferrer">{t("agents.catalog.history")}</a>}
      {feed?.updates_url && <a className={button.ghost} href={feed.updates_url} target="_blank" rel="noreferrer">{t("agents.catalog.releases")}</a>}
    </div>
    <div className={s.row}>
      <button className={button.ghost} disabled={busy} onClick={refresh}>{busy ? t("agents.catalog.refreshing") : t("agents.catalog.refresh")}</button>
    </div>
    {feed?.digest && <details className={s.details}><summary>{t("agents.catalog.evidence")}</summary>
      <p>{t("agents.catalog.release", { product, version: feed.release_version ?? t("agents.catalog.unknown") })}</p>
      <p className={s.digest}>{t("agents.catalog.digest", { digest: feed.digest })}</p>
      {feed.bundled_digest && <p className={s.digest}>{t("agents.catalog.bundledDigest", { digest: feed.bundled_digest })}</p>}
      {feed.expires_at && <p>{t("agents.catalog.validity", { when: date(feed.expires_at, t) })}</p>}
    </details>}
  </section>;
}
