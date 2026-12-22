/** Settings → HQ → Mission checks: which forge connector mission checks read through (#2534).
 *
 * A mission's checklist says "a PR is open", "checks are green", "it is approved at the head".
 * The server checks those facts itself, never on an agent's word — through the forge
 * **connector** (Settings → Connectors), the same one HQ reads repositories and PRs through: one
 * place to configure a forge, one token, one read switch. This panel used to be a second form with
 * its own URL and token; it now only SAYS which connector mission checks use, and links to it.
 *
 * States (`mission_checks_forge.state`, computed server-side from local state only):
 * `ready` · `missing` · `read_off` · `ambiguous` (two connectors reach one forge: pick one) ·
 * `legacy` (no connector, the old connection is still read) · `unreadable` (the connector store).
 *
 * **The pick stays reachable.** With two or more connectors the picker is always shown, preselected
 * with the saved pick and changeable: it settles a forge several connectors reach, and it is the
 * only answer for a check with no project checkout, which has no host to match (`needs_pick`).
 *
 * **Unknown is not failed.** Without a readable connector a forge check answers *unknown* and the
 * objective stays open with that reason; the copy says so rather than reading as red checks.
 */
import { useCallback, useState } from "react";
import { Link } from "react-router-dom";

import { useConfig, useConfigRefresh } from "../app/config";
import { ApiError, api } from "../lib/api";
import { rich } from "../lib/i18n/rich";
import { keep, said, type Said } from "../lib/i18n/said";
import { useT } from "../lib/i18n/useT";
import type { MissionChecksForge, MissionChecksForgeRow } from "../types/api";

import f from "./ForgeSettings.module.css";
import styles from "./Settings.module.css";
import { settingsPath } from "./settingsTabs";

const CONNECTORS = settingsPath("ai-hq", "hq-connectors");

type Translate = (id: string, values?: Record<string, unknown>) => string;

/** A connector's facts, "connector x · read on · tested"; the picker leaves out the connector,
 *  which its row names already. */
function facts(t: Translate, r: MissionChecksForgeRow, withConnector = true): string {
  const who = r.login || r.label;
  const read = r.read_on ? t("connectors.forge.factReadOn") : t("connectors.forge.factReadOff");
  const tested = r.tested ? t("connectors.forge.factTested") : t("connectors.forge.factNotTested");
  return [...(withConnector ? [t("connectors.forge.factConnector", { who })] : []), read, tested].join(
    " · ",
  );
}

function Row({ r }: { r: MissionChecksForgeRow }) {
  const t = useT();
  const tone = r.readable ? "up" : "att";
  return (
    <li className={f.row} data-testid="mc-forge-row" data-readable={r.readable ? "true" : "false"}>
      <span className={`hud-led ${tone}`} aria-hidden="true" />
      <span className={f.what}>
        <b>
          {r.label} · {r.host}
        </b>
        <span className={f.meta}>{facts(t, r)}</span>
      </span>
    </li>
  );
}

export function ForgeSettings() {
  const t = useT();
  const block: MissionChecksForge | undefined = useConfig()?.mission_checks_forge;
  const legacyCfg = useConfig()?.forge;
  const refreshConfig = useConfigRefresh();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const [choice, setChoice] = useState("");

  const run = useCallback(
    async (patch: Record<string, unknown>) => {
      if (busy) return;
      setBusy(true);
      setError(null);
      try {
        await api.setPrefs(patch);
        refreshConfig();
      } catch (e) {
        setError(
          e instanceof ApiError && e.message ? e.message : keep("connectors.forge.saveFailed"),
        );
      } finally {
        setBusy(false);
      }
    },
    [busy, refreshConfig],
  );

  const state = block?.state;
  const rows = block?.connectors ?? [];
  const used = rows.filter((r) => r.used);
  const group = rows.filter((r) => r.host === block?.ambiguous_host);
  const legacy = block?.legacy ?? null;
  const saved = block?.pick ?? "";
  const picked = choice || saved;
  const pickable =
    rows.length > 1 && (state === "ready" || state === "read_off" || state === "ambiguous");

  return (
    <section className={styles.section} aria-labelledby="forge-h" data-testid="mc-forge">
      <h2 id="forge-h">{t("connectors.forge.title")}</h2>
      {error && (
        <p className={styles.err} role="alert" data-testid="forge-error">
          {said(t, error)}
        </p>
      )}

      {state === "ready" || state === "read_off" ? (
        <>
          <p className={styles.hint}>
            {rows.length > 1 ? t("connectors.forge.readsMany") : t("connectors.forge.readsOne")}
          </p>
          <ul className={f.rows}>
            {used.map((r) => (
              <Row r={r} key={r.id} />
            ))}
          </ul>
          {state === "read_off" ? (
            <p className={styles.hint} data-testid="mc-forge-read-off">
              {rich(t("connectors.forge.readOff"), [
                (s) => <strong>{s}</strong>,
                (s) => <strong>{s}</strong>,
              ])}
            </p>
          ) : (
            <p className={styles.hint}>{t("connectors.forge.remote")}</p>
          )}
          <div className={f.actions}>
            <Link className={styles.secBtnGhost} to={CONNECTORS} data-testid="mc-forge-open">
              {t("connectors.forge.open")}
            </Link>
          </div>
        </>
      ) : null}

      {state === "missing" ? (
        <>
          <p className={styles.hint}>{t("connectors.forge.missingHint")}</p>
          <ul className={f.rows}>
            <li className={f.row} data-testid="mc-forge-missing">
              <span className="hud-led idle" aria-hidden="true" />
              <span className={f.what}>
                <b>{t("connectors.forge.none")}</b>
                <span className={f.meta}>{t("connectors.forge.noneMeta")}</span>
              </span>
            </li>
          </ul>
          <p className={styles.hint}>{t("connectors.forge.unknownHint")}</p>
          <div className={f.actions}>
            <Link className={styles.secBtn} to={CONNECTORS} data-testid="mc-forge-add">
              {t("connectors.forge.addForgejo")}
            </Link>
          </div>
        </>
      ) : null}

      {state === "ambiguous" ? (
        <>
          <p className={styles.hint}>
            {t("connectors.forge.ambiguous", { n: group.length, host: block?.ambiguous_host })}
          </p>
        </>
      ) : null}

      {pickable ? (
        <>
          {state !== "ambiguous" ? (
            block?.needs_pick ? (
              <p className={styles.hint} data-testid="mc-forge-needs-pick">
                {t("connectors.forge.needsPick")}
              </p>
            ) : (
              <p className={styles.hint}>{t("connectors.forge.pickHint")}</p>
            )
          ) : null}
          <fieldset className={f.picks} data-testid="mc-forge-pick">
            <legend>{t("connectors.forge.legend")}</legend>
            {rows.map((r) => (
              <label className={f.pick} key={r.id}>
                <input
                  type="radio"
                  name="mc-forge-pick"
                  value={r.id}
                  checked={picked === r.id}
                  onChange={() => setChoice(r.id)}
                />
                <span className={f.what}>
                  <b>
                    {r.login || r.label} · {r.host}
                  </b>
                  <span className={f.meta}>{facts(t, r, false)}</span>
                </span>
              </label>
            ))}
          </fieldset>
          <div className={f.actions}>
            <button
              type="button"
              className={styles.secBtn}
              disabled={busy || !picked || picked === saved}
              onClick={() => void run({ mission_checks: { connector_id: picked } })}
              data-testid="mc-forge-use"
            >
              {t("connectors.forge.use")}
            </button>
          </div>
        </>
      ) : null}

      {state === "legacy" && legacy ? (
        <>
          <p className={styles.hint}>{t("connectors.forge.legacyHint")}</p>
          <ul className={f.rows}>
            <li className={`${f.row} ${f.legacy}`} data-testid="mc-forge-legacy">
              <span className="hud-led att" aria-hidden="true" />
              <span className={f.what}>
                <b>{t("connectors.forge.legacyRow", { host: legacy.host })}</b>
                <span className={f.meta}>
                  {[
                    legacy.owner ? t("connectors.forge.owner", { owner: legacy.owner }) : "",
                    legacy.token_set ? t("connectors.forge.storedToken") : t("connectors.forge.noToken"),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
            </li>
          </ul>
          <p className={styles.hint}>{t("connectors.forge.legacyAdd")}</p>
        </>
      ) : null}

      {state === "unreadable" ? (
        <p className={styles.err} data-testid="mc-forge-unreadable">
          {t("connectors.forge.unreadable")}
        </p>
      ) : null}

      {legacy && (state === "legacy" || legacy.shadowed) ? (
        <div className={f.actions}>
          {state === "legacy" ? (
            <Link className={styles.secBtn} to={CONNECTORS} data-testid="mc-forge-legacy-add">
              {t("connectors.forge.addAs")}
            </Link>
          ) : (
            <p className={styles.hint} data-testid="mc-forge-legacy-shadowed">
              {t("connectors.forge.shadowed", { host: legacy.host })}
            </p>
          )}
          <button
            type="button"
            className={styles.secBtnGhost}
            disabled={busy || !legacyCfg}
            onClick={() => void run({ forge: { enabled: false, token: null } })}
            data-testid="mc-forge-legacy-remove"
          >
            {t("connectors.forge.removeLegacy")}
          </button>
        </div>
      ) : null}
    </section>
  );
}
