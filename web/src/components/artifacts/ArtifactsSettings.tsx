/** Settings → System → Artifacts (#1932 P2, board 4 F, decision 9): the global switch, which agents
 *  can take the tool, the limits and the store's usage, and where the public links are.
 *
 *  The limits are the server's (`artifact_store` caps, set by the host's environment), so they are
 *  read here, not edited: `PUT /api/artifacts/settings` takes only `{enabled}`. */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { isActive, useEngineRoster } from "../../app/engineRoster";
import { api } from "../../lib/api";
import { formatNumber, siteLocale } from "../../lib/i18n/format";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { ARTIFACTS_PATH } from "../../lib/routes";
import type { ArtifactSettings } from "../../types/artifacts";
import { Callsign, Panel } from "../hud/Panel";
import { Switch } from "../hud/Controls";
import { formatSize, hasToolChannel } from "./artifactModel";
import { StoreGauge } from "./StoreGauge";
import styles from "./artifacts.module.css";

const message = (e: unknown): Said =>
  e instanceof Error ? e.message : keep("sharing.artifacts.requestFailed");

/** A count as this page has always printed one (`1,234` in English). */
const count = (n: number) => formatNumber(n, undefined, siteLocale("US"));

export function ArtifactsSettings() {
  const t = useT();
  const roster = useEngineRoster();
  const [s, setS] = useState<ArtifactSettings | null>(null);
  const [error, setError] = useState<Said>("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    api
      .artifactSettings()
      .then((v) => live && setS(v))
      .catch((e) => live && setError(message(e)));
    return () => {
      live = false;
    };
  }, []);

  const toggle = async (enabled: boolean) => {
    if (!s || busy) return;
    setBusy(true);
    setError("");
    try {
      const r = await api.setArtifactsEnabled(enabled);
      setS({ ...s, enabled: r.enabled });
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  };

  // Agents that run a process (a `chat` agent runs none), named by their manifest label. An API
  // client is a mode of its source agent (#1408), so it is not listed on its own.
  const agents = roster.engines.filter(
    (e) =>
      e.kind === "agent" &&
      e.runtime !== "chat" &&
      e.runtime !== "api" &&
      isActive(e),
  );
  const apiWithTool = roster.engines.some(
    (e) => e.runtime === "api" && isActive(e) && hasToolChannel(e) === true,
  );
  const withTool = agents
    .filter((e) => hasToolChannel(e) === true)
    .map((e) => e.label);
  const without = agents
    .filter((e) => hasToolChannel(e) === false)
    .map((e) => e.label);

  if (!s)
    return (
      <p
        className={styles.status}
        role="status"
        data-testid="artifacts-settings-loading"
      >
        {said(t, error) || t("sharing.artifacts.loading")}
      </p>
    );
  return (
    <div className={styles.settings} data-testid="artifacts-settings">
      <Panel faceClassName={styles.face} tone="quiet" rail="short">
        <Callsign
          title={t("sharing.artifacts.title")}
          value={s.enabled ? t("sharing.artifacts.on") : t("sharing.artifacts.off")}
        />
        <div className={styles.setRow}>
          <div className={styles.setLbl}>
            <b id="artifacts-switch-label">{t("sharing.artifacts.switch")}</b>
            <span>{t("sharing.artifacts.switchHint")}</span>
          </div>
          <Switch
            checked={s.enabled}
            onChange={(v) => void toggle(v)}
            label={t("sharing.artifacts.switch")}
            disabled={busy}
            testId="artifacts-switch"
          />
        </div>
        {(withTool.length > 0 || without.length > 0) && (
          <dl className={styles.kv}>
            <dt>{t("sharing.artifacts.agents")}</dt>
            <dd>
              {withTool.length > 0
                ? apiWithTool
                  ? t("sharing.artifacts.withToolApi", { agents: withTool.join(", ") })
                  : t("sharing.artifacts.withTool", { agents: withTool.join(", ") })
                : t("sharing.artifacts.noAgent")}
              {without.length > 0 &&
                ` ${t("sharing.artifacts.without", { count: without.length, agents: without.join(", ") })}`}
            </dd>
          </dl>
        )}
        {error && (
          <p className={styles.error} role="alert">
            {said(t, error)}
          </p>
        )}
      </Panel>

      <Panel faceClassName={styles.face} tone="quiet" rail="none">
        <Callsign title={t("sharing.artifacts.limits")} value={t("sharing.artifacts.thisBox")} />
        <p className={styles.note}>{t("sharing.artifacts.limitsNote")}</p>
        <div className={styles.usage}>
          <span className={styles.meta}>
            {rich(
              t(
                "sharing.artifacts.used",
                protect({ used: formatSize(s.bytes), total: formatSize(s.caps.total_bytes) }),
              ),
              [(x) => <b>{x}</b>],
            )}
            <span className={styles.dot}>
              {t("sharing.artifacts.count", { count: s.artifacts, n: String(s.artifacts) })}
            </span>
          </span>
          <StoreGauge
            bytes={s.bytes}
            total={s.caps.total_bytes}
            segments={24}
          />
        </div>
        <dl className={styles.caps}>
          <div>
            <dt>{t("sharing.artifacts.sizePerRevision")}</dt>
            <dd>{formatSize(s.caps.revision_bytes)}</dd>
          </div>
          <div>
            <dt>{t("sharing.artifacts.filesPerRevision")}</dt>
            <dd>
              {count(s.caps.revision_files)}
              <small>{t("sharing.artifacts.files")}</small>
            </dd>
          </div>
          <div>
            <dt>{t("sharing.artifacts.revisionsKept")}</dt>
            <dd>
              {s.caps.revisions}
              <small>{t("sharing.artifacts.revisions")}</small>
            </dd>
            <p>{t("sharing.artifacts.pruned")}</p>
          </div>
          <div>
            <dt>{t("sharing.artifacts.total")}</dt>
            <dd>{formatSize(s.caps.total_bytes)}</dd>
            <p>{t("sharing.artifacts.totalNote")}</p>
          </div>
        </dl>
      </Panel>

      <Panel faceClassName={styles.face} tone="quiet" rail="none">
        <Callsign
          title={t("sharing.artifacts.publicLinks")}
          value={t("sharing.artifacts.live", { n: String(s.public) })}
        />
        <p className={styles.note}>
          {rich(t("sharing.artifacts.publicNote"), [
            (x) => (
              <Link className={styles.link} to={`${ARTIFACTS_PATH}?visibility=public`}>
                {x}
              </Link>
            ),
          ])}
        </p>
      </Panel>
    </div>
  );
}
