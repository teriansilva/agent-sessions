/** A specialist's Used by tab (#2670): the missions, automations and sessions that pin a version
 *  of it, and an update to the current version for the ones that can take it.
 *
 *  An update goes through the user's OWN route, as the operator, and nothing more:
 *  - a mission step: the Team panel's `assign` op (the same choices listing, by index), which makes
 *    a new plan revision. Its approval no longer covers it; approving again is the operator's tap
 *    on the mission.
 *  - an automation: its ordinary `PATCH`. An enabled one asks for consent again in the server's own
 *    consent dialog (its scope lines and digest), confirmed by the operator here.
 *  - a session: never. It keeps its version until it ends. */
import { useCallback, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { engineName } from "../../app/engineRoster";
import { ApiError, api } from "../../lib/api";
import { SCOPE_MOVED_NOTE, consentFromError, errorMessage, reconsent } from "../../lib/automations";
import { sessionPathFromKey } from "../../lib/format";
import { formatNumber } from "../../lib/i18n/format";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { missionLink } from "../../lib/missionLink";
import { automationPath } from "../../lib/routes";
import { repinnedAction } from "../../lib/specialistVersions";
import type { Automation, ConsentRequired } from "../../types/automations";
import type {
  SpecialistUsage,
  SpecialistVersion,
  UsageAutomation,
  UsageMission,
} from "../../types/specialists";
import { ConsentDialog } from "../automations/ConsentDialog";
import { UsedByGroup, type UsedByRow } from "../library/VersionHistory";
import buttons from "../ui/actionButton.module.css";
import styles from "../library/versions.module.css";

type Target = UsageMission | UsageAutomation;
type Ask = { name: string; consent: ConsentRequired; error: Said | null };

const key = (t: Target) => (t.kind === "mission" ? `m:${t.id}:${t.step}:${t.role}` : `a:${t.id}`);

/** The user is no longer as this list showed it (someone changed it since it was read): an update
 *  needs the list read again and a new decision, never a write over that change. */
class Changed extends Error {}

export function SpecialistUsedBy({
  sid,
  usage,
  loadError,
  versions,
  onChanged,
}: {
  sid: string;
  usage: SpecialistUsage | null;
  loadError: string;
  /** The versions the page has read: only for the "runs on" note. An update reads the exact
   *  version it moves to itself, since this list may be older than the usage read. */
  versions: SpecialistVersion[];
  onChanged: () => void;
}) {
  const t = useT();
  const [busy, setBusy] = useState<string | null>(null);
  // Kept as messages, rendered when shown (#2614): they read in the language active then.
  const [errors, setErrors] = useState<Record<string, Said>>({});
  const [done, setDone] = useState<Record<string, Said>>({});
  const [ask, setAsk] = useState<Ask | null>(null);
  // One operation id per (mission, step, plan revision): a retry of the same unchanged update
  // repeats it, so the server answers with its first result instead of applying it twice.
  const opIds = useRef(new Map<string, string>());
  // The plan revisions this tab's own updates made, per mission (from → to). A row shows the
  // revision it was read at; an update is sent only while the plan is still that revision or one
  // these updates produced from it, so Update all can do several steps of one mission and no
  // other change to the plan is ever written over (#2670 review 10445).
  const moved = useRef(new Map<string, Map<number, number>>());
  // The pending consent answer: the digest the operator confirmed, or null for Cancel.
  const answer = useRef<((digest: string | null) => void) | null>(null);

  const askConsent = useCallback(
    (name: string, consent: ConsentRequired, error: Said | null) =>
      new Promise<string | null>((resolve) => {
        answer.current = resolve;
        setAsk({ name, consent, error });
      }),
    [],
  );
  const settle = (digest: string | null) => {
    const r = answer.current;
    answer.current = null;
    setAsk(null);
    r?.(digest);
  };

  const opId = (k: string) => {
    let v = opIds.current.get(k);
    if (!v) {
      v = crypto.randomUUID();
      opIds.current.set(k, v);
    }
    return v;
  };

  const expectedRevision = (m: UsageMission): number => {
    const edges = moved.current.get(m.id);
    let r = m.plan_revision;
    for (let hops = 0; edges?.has(r) && hops < 64; hops++) r = edges.get(r) as number;
    return r;
  };

  const updateMission = async (m: UsageMission, to: number): Promise<Said> => {
    const expected = expectedRevision(m);
    // Read fresh every time (the listing is per revision), but only act on the plan this row
    // showed: any revision but the expected one is someone else's change.
    const choices = await api.missionTeamChoices(m.id, m.step);
    if (choices.revision !== expected) throw new Changed();
    const pick = choices.candidates.choices.find(
      (c) => c.specialist.id === sid && c.specialist.version === to,
    );
    if (!pick) throw new Error(t("specialists.usedBy.notOffered", { n: String(to) }));
    if (!pick.ok)
      throw new Error(
        pick.reasons.map((r) => r.text).join("; ") || t("specialists.usedBy.cantTake", { n: String(to) }),
      );
    const out = await api.missionTeamOp(m.id, {
      op: "assign",
      step: m.step,
      index: pick.index,
      listing: choices.candidates.listing,
      operation_id: opId(`${m.id}:${m.step}:${expected}:${to}`),
      expected_revision: expected,
      // The operator's note on the new plan revision, in the operator's language.
      reason: t("specialists.usedBy.reason", { n: String(to) }),
    });
    if (out.revision !== expected) {
      const edges = moved.current.get(m.id) ?? new Map<number, number>();
      edges.set(expected, out.revision);
      moved.current.set(m.id, edges);
    }
    return keep("specialists.usedBy.missionDone", { n: formatNumber(out.revision) });
  };

  const updateAutomation = async (u: UsageAutomation, cur: SpecialistVersion): Promise<Said> => {
    const a: Automation = await api.automation(u.id);
    // Only the automation this row showed: an edit since then is someone else's change.
    if (a.revision !== u.revision) throw new Changed();
    const action = repinnedAction(a.action, sid, cur);
    if (!action) return keep("specialists.usedBy.noLonger");
    let digest: string | undefined;
    let prev: ConsentRequired | null = null;
    for (;;) {
      try {
        await api.patchAutomation(u.id, {
          revision: a.revision,
          action,
          ...(digest ? { consent: true, scope_digest: digest } : {}),
        });
        return keep(digest ? "specialists.usedBy.updatedApproved" : "specialists.usedBy.updatedOff");
      } catch (e) {
        const need = consentFromError(e);
        if (!need) throw e;
        // An enabled automation: the server's own scope lines and digest, confirmed by the operator.
        prev = digest ? reconsent(need, prev) : need;
        const got = await askConsent(a.name, prev, digest ? SCOPE_MOVED_NOTE : null);
        if (!got) return keep("specialists.usedBy.cancelled");
        digest = got;
      }
    }
  };

  const update = async (targets: Target[]) => {
    if (!usage) return;
    // The version every button names: the usage read's current one, read here by its number so
    // the pin and the agent sent are exactly that version's, never an older page's.
    const to = usage.current_version;
    let body: SpecialistVersion | null = null;
    for (const target of targets) {
      const k = key(target);
      setBusy(k);
      setErrors((m) => ({ ...m, [k]: "" }));
      try {
        if (target.kind === "automation" && !body) body = await api.specialistVersion(sid, to);
        const msg =
          target.kind === "mission"
            ? await updateMission(target, to)
            : await updateAutomation(target, body as SpecialistVersion);
        setDone((m) => ({ ...m, [k]: msg }));
      } catch (e) {
        const words =
          e instanceof Changed
            ? keep("specialists.usedBy.changed")
            : e instanceof ApiError && e.status === 409
            ? keep("specialists.usedBy.stale", { error: e.message })
            : errorMessage(e, keep("specialists.usedBy.failed"));
        setErrors((m) => ({ ...m, [k]: words }));
      }
    }
    setBusy(null);
    onChanged();
  };

  if (loadError)
    return (
      <p className={styles.error} role="alert" data-testid="used-by-error">
        {loadError}
      </p>
    );
  if (!usage) return <p className={styles.empty}>{t("specialists.usedBy.reading")}</p>;

  const cur = usage.current_version;
  // Only for the note: the page's copy of that same version, if it has read it yet.
  const curBody = versions.find((v) => v.version === cur);
  const g = usage.groups;
  const updatable: Target[] = [
    ...g.missions.rows.filter((r) => r.update.available),
    ...g.automations.rows.filter((r) => r.update.available),
  ];
  const action = (target: Target) => {
    const k = key(target);
    const status = errors[k] ? (
      <span className={styles.error} role="alert">
        {said(t, errors[k])}
      </span>
    ) : done[k] ? (
      <span className={styles.note} role="status">
        {said(t, done[k])}
      </span>
    ) : null;
    if (!target.update.available) return status;
    return (
      <>
        {status}
        <button
          type="button"
          className={buttons.ghost}
          disabled={busy !== null}
          onClick={() => void update([target])}
          data-testid="used-by-update"
        >
          {busy === k ? t("specialists.usedBy.updating") : t("specialists.usedBy.update", { n: String(cur) })}
        </button>
      </>
    );
  };
  const why = (r: { current: boolean; update: { available: boolean; reason: string } }) =>
    !r.current && !r.update.available ? r.update.reason : "";

  const missions: UsedByRow[] = g.missions.rows.map((r) => ({
    key: key(r),
    title: (
      <>
        <Link to={missionLink(r.id)}>{r.label}</Link> ·{" "}
        {t(r.role === "alternate" ? "specialists.usedBy.alternateStep" : "specialists.usedBy.step", {
          step: r.step_title,
        })}
      </>
    ),
    note: [
      t("specialists.usedBy.planRevision", { state: r.state, n: formatNumber(r.plan_revision) }),
      r.approved
        ? t("specialists.usedBy.approved")
        : r.approved_revision !== null &&
          t("specialists.usedBy.approvalCovers", { n: formatNumber(r.approved_revision) }),
      r.update.available &&
        t(r.approved ? "specialists.usedBy.makesRevisionApprove" : "specialists.usedBy.makesRevision"),
      r.update.available && r.override && t("specialists.usedBy.clearsOverride"),
      why(r),
    ]
      .filter(Boolean)
      .join(" · "),
    version: r.version,
    current: r.current,
    action: action(r),
  }));
  const automations: UsedByRow[] = g.automations.rows.map((r) => ({
    key: key(r),
    title: (
      <>
        <Link to={automationPath(r.id)}>{r.label}</Link> ·{" "}
        {r.where
          .map((w) =>
            w === "start_session"
              ? t("specialists.usedBy.startSession")
              : t("specialists.usedBy.playbookStep", { step: w.slice(5) }),
          )
          .join(", ")}
      </>
    ),
    note: [
      r.state,
      r.update.available &&
        t(r.state === "off" ? "specialists.usedBy.enableLater" : "specialists.usedBy.approveAgain"),
      curBody && r.update.available && r.where.includes("start_session")
        ? t("specialists.usedBy.runsOn", { n: String(cur), agent: engineName(curBody.engine) })
        : "",
      why(r),
    ]
      .filter(Boolean)
      .join(" · "),
    version: r.version,
    versionLabel:
      (r.versions?.length ?? 1) > 1
        ? r.versions.map((n) => t("specialists.versions.vn", { n: String(n) })).join(" · ")
        : undefined,
    current: r.current,
    action: action(r),
  }));
  const sessions: UsedByRow[] = g.sessions.rows.map((r) => {
    const to = sessionPathFromKey(r.id);
    return {
      key: `s:${r.id}`,
      title: to ? <Link to={to}>{r.label}</Link> : r.label,
      note: `${r.state} · ${r.update.reason}`,
      version: r.version,
      current: r.current,
      neutral: !r.current,
    };
  });

  return (
    <div data-testid="specialist-used-by">
      <div className={styles.bar}>
        <div>
          <h2 className={styles.h2}>{t("specialists.usedBy.title")}</h2>
          <p className={styles.sub}>{t("specialists.usedBy.intro", { n: String(cur) })}</p>
        </div>
        {updatable.length > 1 && (
          <button
            type="button"
            className={buttons.primary}
            disabled={busy !== null}
            onClick={() => void update(updatable)}
            data-testid="used-by-update-all"
          >
            {t("specialists.usedBy.updateAll", { n: String(cur), count: formatNumber(updatable.length) })}
          </button>
        )}
      </div>
      <UsedByGroup
        title={t("specialists.usedBy.missions")}
        rows={missions}
        unavailable={g.missions.unavailable}
        skipped={g.missions.skipped}
        testId="used-by-missions"
      />
      <UsedByGroup
        title={t("specialists.usedBy.automations")}
        rows={automations}
        unavailable={g.automations.unavailable}
        skipped={g.automations.skipped}
        testId="used-by-automations"
      />
      <UsedByGroup
        title={t("specialists.usedBy.sessions")}
        rows={sessions}
        unavailable={g.sessions.unavailable}
        skipped={g.sessions.skipped}
        testId="used-by-sessions"
      />
      {ask && (
        <ConsentDialog
          name={ask.name}
          mode="save"
          consent={ask.consent}
          error={ask.error}
          onCancel={() => settle(null)}
          onConfirm={(d) => settle(d)}
        />
      )}
    </div>
  );
}
