/** PLAN APPROVAL (#1951, #1613 P6 D3; mockups `docs/mockups/plan-approval-1951/`).
 *
 * Approving the enumerated plan is the tap. The card shows what an approval of the latest plan
 * revision would pin, in the server's own words (each step's specialist, effective model and grade,
 * the equipment, the allowed actions, the bounds and what is NOT covered), and one **Approve plan**
 * button that sends the revision and digest the card showed. Once approved, the card shows the
 * approval re-checked on this read: in force, or stale with each change old → new.
 *
 * Standing consent (inert until an automation uses it) is given here too, on the server's scope
 * lines, with an expiry of at most 30 days, and revoked here.
 *
 * **The client decides nothing.** Every line, state and reason is server text from
 * `GET …/plan/approval`; the server re-checks every pin on approve and refuses a stale digest.
 */
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { settingsPath } from "../../routes/settingsTabs";
import type {
  ApprovalLines,
  ApprovalReason,
  MissionApproval,
  StandingConsent,
} from "../../types/missionApproval";
import { Disclosure } from "../hud/Controls";
import action from "../ui/actionButton.module.css";
import styles from "./missionApproval.module.css";

const PLANNING = new Set(["draft", "planned"]);
const GRADE_CODES = new Set(["grade_below_min", "ungraded"]);
/** Codes the Team card above can resolve (a specialist, its model or its grade). */
const TEAM_CODES = new Set([
  "specialist_version_changed",
  "specialist_archived",
  "model_changed",
  "model_unavailable",
  "grade_below_min",
  "ungraded",
  "skill_pin_stale",
  "unassigned",
]);

function when(ts: number): string {
  return new Date(ts * 1000).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function short(digest: string): string {
  return `${digest.slice(0, 19)}…${digest.slice(-4)}`;
}

function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    const body = (e.record ?? {}) as { detail?: string };
    return body.detail || e.message;
  }
  return e instanceof Error ? e.message : String(e);
}

function oldNew(r: ApprovalReason, t: ReturnType<typeof useT>) {
  const show = (v: unknown) =>
    typeof v === "string" || typeof v === "number" ? String(v) : null;
  const o = show(r.old);
  const n = show(r.new);
  if (o === null || n === null || GRADE_CODES.has(r.code)) return null;
  return (
    <p className={styles.chg}>
      <s>{o}</s>
      <span className={styles.arrow} aria-label={t("missionPlan.approval.changedTo")}>
        →
      </span>
      {n}
    </p>
  );
}

function Reasons({ reasons }: { reasons: ApprovalReason[] }) {
  const t = useT();
  return (
    <ul className={styles.pins}>
      {reasons.map((r, i) => (
        <li key={`${r.code}-${r.step ?? ""}-${i}`} className={`${styles.pin} ${styles.bad}`}>
          <span className={styles.k}>
            {r.step ??
              (r.code === "equipment_changed"
                ? t("missionPlan.approval.reasonEquipment")
                : t("missionPlan.approval.reasonPlan"))}
          </span>
          <span className={styles.v}>{r.text}</span>
          <span className={styles.code}>{r.code}</span>
          {oldNew(r, t)}
        </li>
      ))}
    </ul>
  );
}

function Lines({ lines }: { lines: ApprovalLines }) {
  const t = useT();
  return (
    <>
      {lines.groups.map((g) => (
        <div key={g.objective} className={styles.sect}>
          <p className={styles.sh}>
            {t("missionPlan.approval.objectiveHead", { objective: g.objective, project: g.project })}
          </p>
          <ul className={styles.pins}>
            {g.rows.map((r, i) => (
              <li key={`${r.key}-${i}`} className={styles.pin}>
                <span className={styles.k}>{r.key}</span>
                <span className={styles.v}>{r.text}</span>
                <span className={styles.b}>{r.bound ?? ""}</span>
                {r.span?.length ? (
                  // #2033: every step a rework round may run again, listed before the tap.
                  <ol
                    className={styles.span}
                    aria-label={t("missionPlan.approval.reworkSpan")}
                    data-testid="approval-rework-span"
                  >
                    {r.span.map((x) => (
                      <li key={x.step} className={styles.spanStep}>
                        <span>
                          <span className={styles.sid}>{x.text}</span>
                          <span className={styles.role}>{x.role}</span>
                        </span>
                        <span className={styles.b}>{x.bound}</span>
                      </li>
                    ))}
                  </ol>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ))}
      <div className={styles.sect}>
        <p className={styles.sh}>{t("missionPlan.approval.bounds")}</p>
        <p className={styles.tsum}>{lines.bounds}</p>
      </div>
      <p className={styles.cover} data-testid="approval-not-covered">
        {rich(t("missionPlan.approval.notCovered", protect({ text: lines.not_covered })), [
          (x) => <b>{x}</b>,
        ])}
      </p>
    </>
  );
}

function ConsentState({
  consent,
  busy,
  onRevoke,
}: {
  consent: StandingConsent;
  busy: boolean;
  onRevoke: () => void;
}) {
  const t = useT();
  const label = {
    active: t("missionPlan.approval.consentActive"),
    expired: t("missionPlan.approval.consentExpired"),
    revoked: t("missionPlan.approval.consentRevoked"),
    void: t("missionPlan.approval.consentVoid"),
    absent: t("missionPlan.approval.consentAbsent"),
  }[consent.state];
  const text =
    consent.state === "active"
      ? t("missionPlan.approval.consentActiveText", { when: when(consent.expires_at) })
      : consent.state === "expired"
        ? t("missionPlan.approval.consentExpiredText", { when: when(consent.expires_at) })
        : consent.state === "revoked"
          ? t("missionPlan.approval.consentRevokedText", {
              when: consent.revoked_at ? when(consent.revoked_at) : "",
            })
          : t("missionPlan.approval.consentVoidText");
  return (
    <div className={styles.sect} data-testid="consent-state">
      <div className={styles.thead}>
        <span className={styles.ttl}>{t("missionPlan.approval.standingConsent")}</span>
        <span
          className={`${styles.stamp} ${consent.state === "active" ? styles.live : styles.warnStamp}`}
        >
          {label}
        </span>
      </div>
      <p className={styles.tsum}>{text}</p>
      {consent.state !== "active" && consent.reasons.length ? (
        <Reasons reasons={consent.reasons} />
      ) : null}
      {consent.state === "active" ? (
        <div className={styles.foot}>
          <span className={styles.digest}>
            {t("missionPlan.approval.scope", { digest: short(consent.scope_digest) })}
          </span>
          <button
            type="button"
            className={`${action.ghost} ${styles.btn}`}
            disabled={busy}
            onClick={onRevoke}
          >
            {t("missionPlan.approval.revokeConsent")}
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function MissionApprovalCard({
  missionId,
  state,
  refresh = 0,
}: {
  missionId: string;
  state: string;
  /** Bumped by the parent after a team write: the card re-reads. */
  refresh?: number;
}) {
  const t = useT();
  const [data, setData] = useState<MissionApproval | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [consenting, setConsenting] = useState(false);
  // The operator's expiry choice; null until they pick one (then a re-read never resets it).
  const [days, setDays] = useState<number | null>(null);
  const [reads, setReads] = useState(0);

  useEffect(() => {
    let alive = true;
    api
      .missionApproval(missionId)
      .then((r) => {
        if (!alive) return;
        setData(r);
        setLoadError("");
      })
      .catch((e: unknown) => alive && setLoadError(errorText(e)));
    return () => {
      alive = false;
    };
  }, [missionId, reads, refresh]);

  const act = useCallback(async (fn: () => Promise<unknown>) => {
    setBusy(true);
    setError("");
    try {
      await fn();
      setConsenting(false);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
      setReads((n) => n + 1);
    }
  }, []);

  if (loadError) {
    return (
      <section className={styles.appr} aria-label={t("missionPlan.approval.aria")}>
        <p className={styles.alert} role="alert">
          {t("missionPlan.approval.loadFailed", { error: loadError })}
        </p>
      </section>
    );
  }
  if (!data || data.revision === null || !data.card) return null;
  const card = data.card;
  const approval = data.approval;
  const planning = PLANNING.has(state);
  const live = approval && approval.revoked_at === null ? approval : null;
  const current = live && live.revision === data.revision;
  const showOffer = planning && !(current && live.state === "in_force");
  const offer = data.consent_offer;
  const max = data.consent_days?.max ?? 30;
  const grade = [...(live?.reasons ?? []), ...card.reasons].some((r) => GRADE_CODES.has(r.code));
  const chosenDays = days ?? data.consent_days?.default ?? 7;
  const last = approval && approval.revoked_at !== null ? approval : null;

  return (
    <section className={styles.appr} aria-label={t("missionPlan.approval.aria")} data-testid="mission-approval">
      <div className={styles.thead}>
        <span className={styles.ttl}>{t("missionPlan.approval.title")}</span>
        {live ? (
          <span
            className={`${styles.stamp} ${live.state === "in_force" ? styles.live : styles.warnStamp}`}
            data-testid="approval-state"
          >
            {live.state === "in_force" ? t("missionPlan.approval.stampApproved") : t("missionPlan.approval.stampStale")}
          </span>
        ) : null}
        <span className={styles.rev}>
          {live
            ? t("missionPlan.approval.revApproved", { revision: live.revision, when: when(live.created_at) })
            : t("missionPlan.approval.revNotApproved", { revision: data.revision })}
        </span>
      </div>
      {last ? (
        <p className={styles.tsum} data-testid="approval-last">
          {last.state === "superseded"
            ? last.revoked_at
              ? t("missionPlan.approval.lastReplacedAt", { revision: last.revision, when: when(last.revoked_at) })
              : t("missionPlan.approval.lastReplaced", { revision: last.revision })
            : last.revoked_at
              ? t("missionPlan.approval.lastRevokedAt", { revision: last.revision, when: when(last.revoked_at) })
              : t("missionPlan.approval.lastRevoked", { revision: last.revision })}
        </p>
      ) : null}

      {error ? (
        <p className={styles.alert} role="alert" data-testid="approval-error">
          <b>{t("missionPlan.approval.refused")}</b>
          {error}
        </p>
      ) : null}

      {live && live.state === "in_force" ? (
        <>
          <p className={styles.okline}>
            {rich(t("missionPlan.approval.inForce", protect({ n: String(live.agent_steps) })), [
              (x) => <b>{x}</b>,
            ])}
          </p>
          <p className={styles.tsum}>
            {t("missionPlan.approval.inForceText")}
          </p>
          {live.groups ? (
            <Disclosure
              className={styles.alt}
              summary={<span className={styles.altSummary}>{t("missionPlan.approval.whatYouApproved")}</span>}
            >
              <Lines lines={live as ApprovalLines} />
            </Disclosure>
          ) : null}
        </>
      ) : null}

      {live && live.state === "stale" ? (
        <div data-testid="approval-stale" className={styles.sect}>
          <p className={styles.alert}>
            <b>{grade ? t("missionPlan.approval.belowGrade") : t("missionPlan.approval.planChanged")}</b>
            {grade ? t("missionPlan.approval.belowGradeText") : t("missionPlan.approval.planChangedText")}
          </p>
          <Reasons reasons={live.reasons} />
          {grade ? (
            <p className={styles.ann}>
              {t("missionPlan.approval.regradeHint")}
            </p>
          ) : null}
        </div>
      ) : null}

      {showOffer ? (
        card.digest !== null && "groups" in card ? (
          <>
            <p className={styles.tsum}>
              {t("missionPlan.approval.offerLead", { revision: data.revision })}
            </p>
            <Lines lines={card} />
            {!card.ok ? (
              <>
                <p className={styles.tsum} data-testid="approval-blocked">
                  {card.reasons.some((r) => TEAM_CODES.has(r.code))
                    ? t("missionPlan.approval.blockedTeam")
                    : t("missionPlan.approval.blocked")}
                </p>
                <Reasons reasons={card.reasons} />
              </>
            ) : null}
            <div className={styles.foot}>
              <span className={styles.digest}>
                {t("missionPlan.approval.digest", { digest: short(card.digest) })}
              </span>
              {grade ? (
                <Link className={`${action.ghost} ${styles.btn}`} to={settingsPath("agents")}>
                  {t("missionPlan.approval.agentsSettings")}
                </Link>
              ) : null}
              <button
                type="button"
                className={`${action.primary} ${styles.btn}`}
                disabled={busy || !card.ok}
                onClick={() =>
                  void act(() =>
                    api.approvePlan(missionId, {
                      revision: data.revision as number,
                      digest: card.digest,
                      operation_id: crypto.randomUUID(),
                    }),
                  )
                }
              >
                {live ? t("missionPlan.approval.approveAgain") : t("missionPlan.approval.approve")}
              </button>
            </div>
          </>
        ) : (
          <div className={styles.sect} data-testid="approval-blocked">
            <p className={styles.tsum}>{t("missionPlan.approval.notYet")}</p>
            <Reasons reasons={card.reasons} />
          </div>
        )
      ) : null}

      {live ? (
        <div className={styles.foot}>
          <span className={styles.digest}>
            {t("missionPlan.approval.approvedDigest", { digest: short(live.digest) })}
          </span>
          {offer && !consenting && data.consent?.state !== "active" ? (
            <button
              type="button"
              className={`${action.ghost} ${styles.btn}`}
              disabled={busy}
              onClick={() => setConsenting(true)}
            >
              {t("missionPlan.approval.standingConsent")}
            </button>
          ) : null}
          <button
            type="button"
            className={`${action.ghost} ${styles.btn}`}
            disabled={busy}
            onClick={() => void act(() => api.revokeApproval(missionId, live.id))}
          >
            {t("missionPlan.approval.revokeApproval")}
          </button>
        </div>
      ) : null}

      {consenting && offer ? (
        <div className={styles.sect} data-testid="consent-offer">
          <div className={styles.thead}>
            <span className={styles.ttl}>{t("missionPlan.approval.standingConsent")}</span>
            <span className={styles.rev}>{t("missionPlan.approval.consentFor")}</span>
          </div>
          <p className={styles.tsum}>
            {t("missionPlan.approval.consentLead")}
          </p>
          <ol className={styles.scope}>
            {offer.lines.map((l) => (
              <li key={l}>{l}</li>
            ))}
          </ol>
          <div className={styles.field}>
            <label htmlFor={`consent-days-${missionId}`}>{t("missionPlan.approval.expiresAfter")}</label>
            <select
              id={`consent-days-${missionId}`}
              className={styles.select}
              value={chosenDays}
              onChange={(e) => setDays(Number(e.target.value))}
            >
              {[1, 3, 7, 14, 30]
                .filter((n) => n <= max)
                .map((n) => (
                  <option key={n} value={n}>
                    {t("missionPlan.approval.days", { count: n, n: String(n) })}
                  </option>
                ))}
            </select>
            <span className={styles.code}>{t("missionPlan.approval.atMost", { max })}</span>
          </div>
          <div className={styles.foot}>
            <span className={styles.digest}>
              {t("missionPlan.approval.scope", { digest: short(offer.digest) })}
            </span>
            <button
              type="button"
              className={`${action.ghost} ${styles.btn}`}
              onClick={() => setConsenting(false)}
            >
              {t("missionPlan.approval.cancel")}
            </button>
            <button
              type="button"
              className={`${action.primary} ${styles.btn}`}
              disabled={busy}
              onClick={() =>
                void act(() =>
                  api.giveConsent(missionId, {
                    approval_id: offer.approval_id,
                    scope_digest: offer.digest,
                    days: chosenDays,
                    operation_id: crypto.randomUUID(),
                  }),
                )
              }
            >
              {t("missionPlan.approval.giveConsent")}
            </button>
          </div>
        </div>
      ) : null}

      {data.consent ? (
        <ConsentState
          consent={data.consent}
          busy={busy}
          onRevoke={() =>
            void act(() => api.revokeConsent(missionId, (data.consent as StandingConsent).id))
          }
        />
      ) : null}
    </section>
  );
}
