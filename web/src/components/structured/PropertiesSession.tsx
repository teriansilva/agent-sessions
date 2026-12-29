/** Properties → Session (#2567): the API session's brief, moved out of its modal and into the
 *  Properties rail as the first tab, extended with what the session runs on — who drives it,
 *  which login it uses, its model, its permission mode, the worker, who has it open.
 *
 *  Read-only facts from what the pane already holds (the snapshot and the session row), plus one
 *  lookup: the login, from `GET /api/agent-accounts/<agent>/session-account` (id + label only).
 *  An agent that holds no accounts answers 404 and the row says "Default login". The brief half
 *  (summary, recap timeline, Review now) is `useSessionBrief`, shared with the terminal's brief
 *  modal. All recap text is model-derived DATA, rendered through `inlineMarkup` only. */
import { AlertTriangle, RefreshCw } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { api } from "../../lib/api";
import type { ApiModel } from "../../lib/apiModel";
import { engineLabel } from "../../app/engineRoster";
import { relTime } from "../../lib/format";
import { t as tr } from "../../lib/i18n/runtime";
import { useT } from "../../lib/i18n/useT";
import { inlineMarkup } from "../../lib/inlineMarkup";
import { presenceTitle } from "../../lib/shareFormat";
import type { Session, StructuredSnapshot } from "../../types/api";
import { Callsign } from "../hud/Panel";
import { recapSteps, useSessionBrief } from "../terminal/useSessionBrief";
import { DriverChip, DriverHandBack, DriverHint } from "./DriverBanner";
import { SessionSwitch } from "./SessionSwitch";
import styles from "./PropertiesSession.module.css";

/** The login answer: an account (or the default login, `account: "default"`); `single` when the
 *  agent holds no accounts at all (the endpoint's documented 404), so the session runs on the
 *  agent's one login; `unavailable` for anything else (refused, network): never a guess. */
type Login = { account: string; label: string } | "single" | "unavailable";

/** Why this session's account or model cannot be switched right now (#2588), or null: anything
 *  running or waiting in it. A display hint only: the server refuses on its own, under the
 *  session's lock, whatever this says. */
function switchBusy(snap: StructuredSnapshot | null): string | null {
  if (!snap) return tr("structuredRail.busy.loading");
  if (snap.read_only) return tr("structuredRail.busy.readOnly");
  if (snap.pending_start || snap.start_in_flight || snap.start_incomplete) return tr("structuredRail.busy.notStarted");
  if (snap.permission_change?.state === "stopping") return tr("structuredRail.busy.permissions");
  if (snap.active_turn || snap.state === "running" || snap.state === "awaiting_approval") {
    return tr("structuredRail.busy.turn");
  }
  if (snap.pending_requests?.length) return tr("structuredRail.busy.request");
  const native = snap.native;
  if (native?.background_active || (native?.background_tasks ?? []).some((t) => t.state === "running")) {
    return tr("structuredRail.busy.background");
  }
  if ((native?.stop_inventory?.processes ?? []).length > 0) return tr("structuredRail.busy.processes");
  if (native?.wakeup) return tr("structuredRail.busy.wakeup");
  return null;
}

function Row({ label, children, testId }: { label: string; children: ReactNode; testId?: string }) {
  return (
    <div className={styles.row} data-testid={testId}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** The login this session runs on, asked once per session while the Session tab is shown (the tab
 *  mounts only then), never on snapshot or stream updates — and again after a switch moved it
 *  (`moved`, #2588). `null` while asking; keyed to the session, so a late answer for another
 *  session never shows here. */
function useSessionLogin(agent: string | null, sessionKey: string, moved: number) {
  const [login, setLogin] = useState<{ key: string; value: Login } | null>(null);
  useEffect(() => {
    if (!agent || !sessionKey) return;
    let alive = true;
    api
      .agentSessionAccount(agent, sessionKey)
      .then((value) => alive && setLogin({ key: sessionKey, value }))
      .catch((e: { status?: number }) =>
        alive && setLogin({ key: sessionKey, value: e?.status === 404 ? "single" : "unavailable" }),
      );
    return () => {
      alive = false;
    };
  }, [agent, sessionKey, moved]);
  return login?.key === sessionKey ? login.value : null;
}

export function PropertiesSession({
  sessionKey,
  engine,
  agent,
  loginAgent,
  title,
  row,
  snap,
  running,
  worker,
  onSwitched,
  onDriverChanged,
}: {
  /** The engine-qualified key actions use (the review endpoint, the login lookup). */
  sessionKey: string;
  engine: string;
  /** The console agent's display name ("Claude Code"). */
  agent: string;
  /** The agent whose logins this session draws on (the roster's `api.source`), or null. */
  loginAgent: string | null;
  title: string;
  row: Session | undefined;
  snap: StructuredSnapshot | null;
  running: ApiModel;
  /** The pane's own worker reading (LED class + word), so the two never disagree. */
  worker: { cls: string; text: string };
  /** A switch landed (#2588): the pane reads the session again (its worker stopped, its model). */
  onSwitched?: () => void;
  /** Hand back to HQ was pressed here: the pane reads who drives it again. */
  onDriverChanged?: () => void;
}) {
  const t = useT();
  const brief = useSessionBrief(sessionKey, {
    summary: row?.ai_summary,
    recap: row?.ai_recap,
    interventionRequired: row?.intervention_required,
    interventionReason: row?.intervention_reason,
    reviewedAt: row?.reviewed_at,
  });
  const { state } = brief;
  const [moved, setMoved] = useState(0);
  const login = useSessionLogin(loginAgent, sessionKey, moved);
  const excluded = !!row?.review_excluded;
  const steps = recapSteps(state.recap);
  const presence = snap?.presence;
  const driver = snap?.driver;
  const loginText =
    login === null
      ? t("structuredRail.properties.loginChecking")
      : login === "unavailable"
        ? t("structuredRail.properties.loginUnavailable")
        : login === "single"
          ? t("structuredRail.properties.ownLogin", { agent })
          : login.account === "default"
            ? t("structuredRail.properties.defaultLogin", { agent })
            : login.label || login.account;

  return (
    <div className={styles.session} data-testid="api-rail-session">
      <h3 className={styles.title}>{title}</h3>
      <p className={state.summary || excluded ? styles.subtitle : styles.subtitleMuted}>
        {excluded ? t("structuredRail.properties.excluded") : state.summary || t("structuredRail.properties.noSummary")}
      </p>
      {state.interventionRequired && (
        <p className={styles.needs} role="status">
          <AlertTriangle size={13} aria-hidden="true" />
          <span>
            {state.interventionReason
              ? t("structuredRail.properties.needsYouReason", { reason: state.interventionReason })
              : t("structuredRail.properties.needsYou")}
          </span>
        </p>
      )}

      <section aria-label={t("structuredRail.properties.title")}>
        <Callsign as="h3" className={styles.sectionHead} title={t("structuredRail.properties.title")} />
        <dl className={styles.facts}>
          <Row label={t("structuredRail.properties.driving")} testId="api-rail-driver">
            {driver && driver.who !== "unknown" ? (
              <span className={styles.driver}>
                <DriverChip driver={driver} room={row?.room} />
                <DriverHint driver={driver} />
                <DriverHandBack sessionKey={sessionKey} driver={driver} onChanged={onDriverChanged} />
              </span>
            ) : (
              <span className={styles.quiet}>{t("structuredRail.properties.notReported")}</span>
            )}
          </Row>
          {loginAgent && (
            <Row label={t("structuredRail.properties.login")} testId="api-rail-login">
              <span className={login === null || login === "unavailable" ? styles.quiet : undefined}>
                {loginText}
              </span>
            </Row>
          )}
          <Row label={t("structuredRail.properties.model")} testId="api-rail-model">
            <span>
              {running.model ? (
                <>
                  {running.model} · {running.effort}
                  {running.agentDefault && (
                    <span className={styles.quiet}>
                      {" · "}
                      {t("structuredRail.properties.agentDefaultTag")}
                    </span>
                  )}
                </>
              ) : (
                t("structuredRail.properties.agentDefault")
              )}
            </span>
          </Row>
          <Row label={t("structuredRail.properties.permissions")} testId="api-rail-permissions">
            {snap?.bypass ? (
              <span className={styles.warnWord}>{t("structuredRail.properties.bypass")}</span>
            ) : (
              <span>{t("structuredRail.properties.asks")}</span>
            )}
          </Row>
          <Row label={t("structuredRail.properties.worker")} testId="api-rail-worker">
            <span className={styles.ledRun}>
              <span className={`${styles.led} ${worker.cls}`} aria-hidden="true" />
              {worker.text}
            </span>
          </Row>
          {presence && (presence.shared || presence.visitors.length > 0) && (
            <Row label={t("structuredRail.properties.openBy")} testId="api-rail-presence">
              <span title={presenceTitle(presence)}>
                {presence.visitors.length > 0
                  ? t("structuredRail.properties.visitors", { n: String(presence.visitors.length) })
                  : t("structuredRail.properties.sharedByLink")}
              </span>
            </Row>
          )}
          {snap?.reads && (
            <Row label={t("structured.receipt.rowLabel")} testId="api-rail-reads">
              <span>{t("structured.receipt.othersSee")}</span>
            </Row>
          )}
          <Row label={t("structuredRail.properties.client")}>
            <span>{engineLabel(engine)}</span>
          </Row>
          {snap?.cwd && (
            <Row label={t("structuredRail.properties.folder")}>
              <code className={styles.code} title={snap.cwd}>
                {snap.cwd}
              </code>
            </Row>
          )}
          <Row label={t("structuredRail.properties.updated")}>
            <span>
              {row?.last_mtime != null ? relTime(row.last_mtime) : "—"}
              <span className={styles.quiet}>
                {" · "}
                {state.reviewedAt
                  ? t("structuredRail.properties.reviewed", { when: relTime(state.reviewedAt) })
                  : t("structuredRail.properties.notReviewed")}
              </span>
            </span>
          </Row>
        </dl>
      </section>

      <SessionSwitch
        sessionKey={sessionKey}
        agent={agent}
        busy={switchBusy(snap)}
        onSwitched={() => {
          setMoved((n) => n + 1);
          onSwitched?.();
        }}
      />

      <section aria-label={t("structuredRail.properties.recap")} data-testid="api-rail-recap">
        <Callsign
          as="h3"
          className={styles.sectionHead}
          title={t("structuredRail.properties.recap")}
          value={t("structuredRail.properties.recapOrder")}
        />
        {steps.length > 0 ? (
          <ol className={styles.timeline}>
            {steps.map((step, i) => (
              <li key={i} className={i === steps.length - 1 ? styles.stepLast : undefined}>
                {inlineMarkup(step)}
              </li>
            ))}
          </ol>
        ) : (
          <p className={styles.quiet}>
            {excluded ? t("structuredRail.properties.recapExcluded") : t("structuredRail.properties.noRecap")}
          </p>
        )}
        {brief.error && (
          <p className={styles.error} role="alert">
            {brief.error}
          </p>
        )}
        <button
          type="button"
          className={styles.review}
          onClick={() => void brief.reviewNow()}
          disabled={brief.reviewing || excluded}
          title={excluded ? t("structuredRail.properties.reviewExcluded") : t("structuredRail.properties.reviewHint")}
        >
          <RefreshCw size={13} className={brief.reviewing ? styles.spin : ""} aria-hidden="true" />
          {brief.reviewing ? t("structuredRail.properties.reviewing") : t("structuredRail.properties.review")}
        </button>
      </section>
    </div>
  );
}
