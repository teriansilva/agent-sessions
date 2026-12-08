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
import type { MissionChecksForge, MissionChecksForgeRow } from "../types/api";

import f from "./ForgeSettings.module.css";
import styles from "./Settings.module.css";
import { settingsPath } from "./settingsTabs";

const CONNECTORS = settingsPath("ai-hq", "hq-connectors");

function facts(r: MissionChecksForgeRow): string {
  const who = r.login || r.label;
  const read = r.read_on ? "read on" : "read is off";
  return [`connector ${who}`, read, r.tested ? "tested" : "not tested"].join(" · ");
}

function Row({ r }: { r: MissionChecksForgeRow }) {
  const tone = r.readable ? "up" : "att";
  return (
    <li className={f.row} data-testid="mc-forge-row" data-readable={r.readable ? "true" : "false"}>
      <span className={`hud-led ${tone}`} aria-hidden="true" />
      <span className={f.what}>
        <b>
          {r.label} · {r.host}
        </b>
        <span className={f.meta}>{facts(r)}</span>
      </span>
    </li>
  );
}

export function ForgeSettings() {
  const block: MissionChecksForge | undefined = useConfig()?.mission_checks_forge;
  const legacyCfg = useConfig()?.forge;
  const refreshConfig = useConfigRefresh();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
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
        setError(e instanceof ApiError && e.message ? e.message : "That could not be saved.");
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
      <h2 id="forge-h">Forge for mission checks</h2>
      {error && (
        <p className={styles.err} role="alert" data-testid="forge-error">
          {error}
        </p>
      )}

      {state === "ready" || state === "read_off" ? (
        <>
          <p className={styles.hint}>
            {rows.length > 1
              ? "Mission checks read pull requests, checks and reviews through your connectors."
              : "Mission checks read pull requests, checks and reviews through your connector. Nothing to configure here."}
          </p>
          <ul className={f.rows}>
            {used.map((r) => (
              <Row r={r} key={r.id} />
            ))}
          </ul>
          {state === "read_off" ? (
            <p className={styles.hint} data-testid="mc-forge-read-off">
              One switch: turning read off pauses HQ&apos;s reads <strong>and</strong> mission
              checks, which answer <strong>unknown</strong> until read is on again. The old
              connection is not used instead.
            </p>
          ) : (
            <p className={styles.hint}>
              Missions in a project use the forge of the project&apos;s git remote.
            </p>
          )}
          <div className={f.actions}>
            <Link className={styles.secBtnGhost} to={CONNECTORS} data-testid="mc-forge-open">
              Open Connectors
            </Link>
          </div>
        </>
      ) : null}

      {state === "missing" ? (
        <>
          <p className={styles.hint}>
            Mission checks read pull requests, checks and reviews through a connector.
          </p>
          <ul className={f.rows}>
            <li className={f.row} data-testid="mc-forge-missing">
              <span className="hud-led idle" aria-hidden="true" />
              <span className={f.what}>
                <b>No forge connector</b>
                <span className={f.meta}>forge checks answer “unknown”</span>
              </span>
            </li>
          </ul>
          <p className={styles.hint}>
            Unknown is not failed: objectives stay open with this reason until a connector exists.
          </p>
          <div className={f.actions}>
            <Link className={styles.secBtn} to={CONNECTORS} data-testid="mc-forge-add">
              Add a Forgejo connector
            </Link>
          </div>
        </>
      ) : null}

      {state === "ambiguous" ? (
        <>
          <p className={styles.hint}>
            {group.length} connectors reach {block?.ambiguous_host}. Choose the one mission checks
            read with.
          </p>
        </>
      ) : null}

      {pickable ? (
        <>
          {state !== "ambiguous" ? (
            block?.needs_pick ? (
              <p className={styles.hint} data-testid="mc-forge-needs-pick">
                Checks with no project checkout can&apos;t tell which forge to read: they answer
                unknown until you choose one.
              </p>
            ) : (
              <p className={styles.hint}>
                The pick settles a forge several connectors reach, and is what checks with no
                project checkout read.
              </p>
            )
          ) : null}
          <fieldset className={f.picks} data-testid="mc-forge-pick">
            <legend>Connector mission checks read with</legend>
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
                  <span className={f.meta}>{facts(r).replace(/^connector [^·]+ · /, "")}</span>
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
              Use this connector
            </button>
          </div>
        </>
      ) : null}

      {state === "legacy" && legacy ? (
        <>
          <p className={styles.hint}>
            No connector reaches this forge, so the old Mission checks connection is still used.
          </p>
          <ul className={f.rows}>
            <li className={`${f.row} ${f.legacy}`} data-testid="mc-forge-legacy">
              <span className="hud-led att" aria-hidden="true" />
              <span className={f.what}>
                <b>Legacy connection · {legacy.host}</b>
                <span className={f.meta}>
                  {[legacy.owner ? `owner ${legacy.owner}` : "", legacy.token_set ? "stored token" : "no token"]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </span>
            </li>
          </ul>
          <p className={styles.hint}>Add it as a connector; then this connection can be removed.</p>
        </>
      ) : null}

      {state === "unreadable" ? (
        <p className={styles.err} data-testid="mc-forge-unreadable">
          The connector store can&apos;t be read, so forge checks answer unknown. Open Connectors
          to see why.
        </p>
      ) : null}

      {legacy && (state === "legacy" || legacy.shadowed) ? (
        <div className={f.actions}>
          {state === "legacy" ? (
            <Link className={styles.secBtn} to={CONNECTORS} data-testid="mc-forge-legacy-add">
              Add as connector
            </Link>
          ) : (
            <p className={styles.hint} data-testid="mc-forge-legacy-shadowed">
              The old Mission checks connection to {legacy.host} is no longer read: a connector
              reaches the same forge.
            </p>
          )}
          <button
            type="button"
            className={styles.secBtnGhost}
            disabled={busy || !legacyCfg}
            onClick={() => void run({ forge: { enabled: false, token: null } })}
            data-testid="mc-forge-legacy-remove"
          >
            Remove legacy connection
          </button>
        </div>
      ) : null}
    </section>
  );
}
