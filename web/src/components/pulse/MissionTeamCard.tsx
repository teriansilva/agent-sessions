/** The mission's TEAM (#1950, #1613 P5; mockups `docs/mockups/mission-team-1950/`).
 *
 * HQ plans every mission with the Commander. This card shows the team on the latest plan revision:
 * for each agent step, the role it needs, the specialist assigned, the effective model and its
 * grade, the server's reason, up to three alternates and the notes (queueing, unknown usage). It
 * offers the same operations HQ has: **Assemble**, and **Change** per step (a specialist or a model
 * for this mission only, picked from the server's own list).
 *
 * **The client decides nothing.** Every reason, note, verdict and refusal is server text, re-derived
 * on each read (`GET …/plan/team`): a grade remapped in Settings shows as "no longer qualifies" on
 * the next read. A choice is sent as its INDEX in the list the server built, with that list's
 * `listing` digest; a disabled entry can't be chosen, and the server refuses it anyway. A refusal
 * writes nothing and is shown on its step. Nothing here approves or launches: that is P6.
 */
import { useCallback, useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { useConfig } from "../../app/config";
import { ApiError, api } from "../../lib/api";
import { protect, rich } from "../../lib/i18n/rich";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import { HQ_PATH, SPECIALISTS_PATH } from "../../lib/routes";
import type {
  MissionTeam,
  TeamChoices,
  TeamOp,
  TeamReason,
  TeamStep,
} from "../../types/missionTeam";
import type { Grade } from "../../types/specialists";
import { Disclosure } from "../hud/Controls";
import { GRADE_LABEL } from "../specialists/grades";
import action from "../ui/actionButton.module.css";
import styles from "./missionTeam.module.css";

/** The states a team may be planned in: before dispatch (the server enforces the same). */
const PLANNING = new Set(["draft", "planned"]);

type Refusal = { step: string | null; text: Said; code: string };

function GradeChip({ grade }: { grade: Grade | null }) {
  const t = useT();
  if (!grade) return <span className={styles.ungraded}>{t("missionPlan.team.ungraded")}</span>;
  return <span className={styles.grade}>{GRADE_LABEL[grade]}</span>;
}

function newId(): string {
  return crypto.randomUUID();
}

function refusalOf(e: unknown, step: string | null): Refusal {
  if (e instanceof ApiError) {
    const body = (e.record ?? {}) as { code?: string; detail?: string };
    return { step, text: body.detail || e.message, code: body.code ?? "" };
  }
  return { step, text: keep("missionPlan.team.failed"), code: "" };
}

/** The server's refusal, ending in "Nothing was written." once: some refusals already say it. The
 *  app's own refusal (a kept message) says it already. */
function refusalText(t: ReturnType<typeof useT>, text: Said): string {
  if (typeof text !== "string") return said(t, text);
  const s = text.trim().replace(/\.$/, "");
  return /nothing was written/i.test(s) ? `${s}.` : t("missionPlan.team.nothingWritten", { text: s });
}

function Role({ step }: { step: TeamStep }) {
  const t = useT();
  if (!step.role) return null;
  return (
    <>
      {step.role.skills.map((s) => (
        <span key={s} className={styles.skill}>
          {s}
        </span>
      ))}
      {step.role.min_grade ? (
        <span className={styles.grade}>
          {t("missionPlan.team.minGrade", { grade: GRADE_LABEL[step.role.min_grade] })}
        </span>
      ) : (
        <span className={styles.actor}>{t("missionPlan.team.anyGrade")}</span>
      )}
      {step.distinct_from.length ? (
        <span className={styles.actor}>
          {t("missionPlan.team.distinctFrom", {
            steps: step.distinct_from.map((d) => d.step.split(".")[1]).join(", "),
          })}
        </span>
      ) : null}
    </>
  );
}

function Codes({ reasons }: { reasons: TeamReason[] }) {
  return <span className={styles.code}>{[...new Set(reasons.map((r) => r.code))].join(" · ")}</span>;
}

/** The per-step picker: specialists, then models for this mission only. One selection at a time. */
function Picker({
  missionId,
  step,
  onPick,
  onCancel,
}: {
  missionId: string;
  step: TeamStep;
  onPick: (op: TeamOp) => void;
  onCancel: () => void;
}) {
  const t = useT();
  const [lists, setLists] = useState<TeamChoices | null>(null);
  const [error, setError] = useState("");
  const [chosen, setChosen] = useState<{ kind: "assign" | "set_override"; index: number } | null>(
    null,
  );
  useEffect(() => {
    let live = true;
    api
      .missionTeamChoices(missionId, step.id)
      .then((r) => live && setLists(r))
      .catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      live = false;
    };
  }, [missionId, step.id]);
  const name = `team-pick-${step.id}`;
  const use = () => {
    if (!lists || !chosen) return;
    const listing =
      chosen.kind === "assign" ? lists.candidates.listing : lists.overrides.listing;
    onPick({ op: chosen.kind, step: step.id, index: chosen.index, listing });
  };
  const option = (
    kind: "assign" | "set_override",
    index: number,
    label: string,
    grade: Grade | null,
    ok: boolean,
    reasons: TeamReason[],
  ) => {
    const id = `${name}-${kind}-${index}`;
    const sel = chosen?.kind === kind && chosen.index === index;
    return (
      <li key={id} className={`${styles.opt} ${ok ? "" : styles.optOff} ${sel ? styles.optOn : ""}`}>
        <input
          id={id}
          type="radio"
          name={name}
          disabled={!ok}
          checked={sel}
          onChange={() => setChosen({ kind, index })}
          aria-describedby={ok ? undefined : `${id}-why`}
        />
        <label htmlFor={id} className={styles.oname}>
          {label}
        </label>
        <GradeChip grade={grade} />
        {ok ? null : (
          <span id={`${id}-why`} className={styles.oreason}>
            {reasons[0]?.text}
          </span>
        )}
      </li>
    );
  };
  return (
    <div className={styles.picker} data-testid="team-picker">
      <div className={styles.phead}>
        <b>{step.title}</b>
        <Role step={step} />
      </div>
      {error ? (
        <p className={styles.alert} role="alert">
          {error}
        </p>
      ) : !lists ? (
        <p className={styles.dim}>{t("missionPlan.team.reading")}</p>
      ) : (
        <>
          <div className={styles.ogroup}>{t("missionPlan.team.specialist")}</div>
          {lists.candidates.choices.length ? (
            <ul className={styles.opts}>
              {lists.candidates.choices.map((c) =>
                option(
                  "assign",
                  c.index,
                  t("missionPlan.team.candidate", {
                    id: c.specialist.id,
                    version: c.specialist.version,
                    engine: c.engine,
                    model: c.model ?? t("missionPlan.team.defaultModel"),
                  }),
                  c.grade,
                  c.ok,
                  c.reasons,
                ),
              )}
            </ul>
          ) : (
            <p className={styles.dim}>{t("missionPlan.team.noSpecialists")}</p>
          )}
          {step.assignment ? (
            <>
              <div className={styles.ogroup}>{t("missionPlan.team.modelOverride")}</div>
              <ul className={styles.opts}>
                {lists.overrides.choices.map((m) =>
                  option(
                    "set_override",
                    m.index,
                    m.effort
                      ? t("missionPlan.team.overrideEffort", { engine: m.engine, model: m.model, effort: m.effort })
                      : t("missionPlan.team.override", { engine: m.engine, model: m.model }),
                    m.grade,
                    m.ok,
                    m.reasons,
                  ),
                )}
              </ul>
            </>
          ) : null}
        </>
      )}
      <div className={styles.pfoot}>
        <span className={styles.hint}>{t("missionPlan.team.pickHint")}</span>
        {step.assignment?.override ? (
          <button
            type="button"
            className={`${action.ghost} ${styles.btn}`}
            onClick={() => onPick({ op: "clear_override", step: step.id })}
          >
            {t("missionPlan.team.clearOverride")}
          </button>
        ) : null}
        <button type="button" className={`${action.ghost} ${styles.btn}`} onClick={onCancel}>
          {t("missionPlan.team.cancel")}
        </button>
        <button
          type="button"
          className={`${action.primary} ${styles.btn}`}
          disabled={!chosen}
          onClick={use}
        >
          {t("missionPlan.team.use")}
        </button>
      </div>
    </div>
  );
}

function StepRow({
  step,
  editable,
  refusal,
  picking,
  onChange,
  picker,
}: {
  step: TeamStep;
  editable: boolean;
  refusal: Refusal | null;
  picking: boolean;
  onChange: () => void;
  picker: React.ReactNode;
}) {
  const t = useT();
  if (!step.assignable) {
    return (
      <li className={`${styles.step} ${styles.quiet}`} data-testid={`team-step-${step.id}`}>
        <div className={styles.sline}>
          <span className={styles.stitle}>{step.title}</span>
          <span className={styles.sid}>{step.id}</span>
          <span className={styles.actor}>{t("missionPlan.team.actorStep", { actor: step.actor })}</span>
        </div>
      </li>
    );
  }
  const d = step.derived;
  const a = step.assignment;
  const stale = d && !d.ok;
  return (
    <li
      className={`${styles.step} ${stale || step.unassigned || refusal ? styles.warn : ""}`}
      data-testid={`team-step-${step.id}`}
    >
      <div className={styles.sline}>
        <span className={styles.stitle}>{step.title}</span>
        <span className={styles.sid}>{step.id}</span>
        <Role step={step} />
      </div>
      {editable ? (
        <div className={styles.side}>
          <button
            type="button"
            className={`${action.ghost} ${styles.btn}`}
            aria-expanded={picking}
            onClick={onChange}
          >
            {t("missionPlan.team.change")}
          </button>
        </div>
      ) : null}
      {refusal ? (
        <p className={styles.alert} role="alert" data-testid="team-refusal">
          <b>{t("missionPlan.team.refused")}</b>
          {refusalText(t, refusal.text)} {refusal.code ? <span className={styles.code}>{refusal.code}</span> : null}
        </p>
      ) : null}
      {a && d ? (
        <>
          <div className={styles.who}>
            <span className={styles.spec}>{a.specialist.id}</span>
            <span className={styles.ver}>v{a.specialist.version}</span>
            <span className={styles.runs}>
              {d.effective.engine} · {d.effective.model ?? t("missionPlan.team.defaultModel")}
              {d.effective.effort ? ` · ${d.effective.effort}` : ""}
            </span>
            <GradeChip grade={d.grade} />
            {a.override ? <span className={styles.ovr}>{t("missionPlan.team.overrideChip")}</span> : null}
          </div>
          {stale ? (
            <p className={styles.gone} data-testid="team-stale">
              {rich(
                t("missionPlan.team.stale", protect({ reasons: d.reasons.map((r) => r.text).join("; ") })),
                [(x) => <b>{x}</b>],
              )}{" "}
              <Codes reasons={d.reasons} />
            </p>
          ) : null}
          <p className={styles.why}>{a.reason}</p>
          {d.notes.length ? (
            <div className={styles.notes}>
              {d.notes.map((n) => (
                <span
                  key={n.code}
                  className={`${styles.note} ${n.code === "usage_unknown" ? styles.noteInfo : ""}`}
                  title={n.code === "usage_unknown" ? n.text : undefined}
                >
                  {n.code === "usage_unknown" ? t("missionPlan.team.usageUnknown") : n.text}
                </span>
              ))}
            </div>
          ) : null}
          <Disclosure
            className={styles.alt}
            summary={
              <span className={styles.altSummary}>
                {t("missionPlan.team.alternates", { n: a.alternates.length })}
              </span>
            }
          >
            {a.alternates.length ? (
              <ol className={styles.altList}>
                {a.alternates.map((x) => (
                  <li key={x.specialist.id}>
                    {rich(
                      t(
                        "missionPlan.team.alternate",
                        protect({ id: x.specialist.id, version: x.specialist.version, reason: x.reason }),
                      ),
                      [(y) => <b>{y}</b>],
                    )}
                  </li>
                ))}
              </ol>
            ) : (
              <p className={styles.dim}>{t("missionPlan.team.noAlternates")}</p>
            )}
          </Disclosure>
        </>
      ) : step.unassigned ? (
        <>
          <p className={styles.gone} data-testid="team-unassigned">
            {rich(
              t(
                "missionPlan.team.unassigned",
                protect({
                  summary: step.unassigned.summary.charAt(0).toUpperCase() + step.unassigned.summary.slice(1),
                }),
              ),
              [(x) => <b>{x}</b>],
            )}
          </p>
          {step.unassigned.candidates.length ? (
            <Disclosure
              className={styles.alt}
              summary={
                <span className={styles.altSummary}>
                  {t("missionPlan.team.whyRefused", { n: step.unassigned.candidates.length })}
                </span>
              }
            >
              <ol className={styles.altList}>
                {step.unassigned.candidates.map((c) => (
                  <li key={c.specialist}>
                    {rich(
                      t(
                        "missionPlan.team.refusedCandidate",
                        protect({ specialist: c.specialist, reasons: c.reasons.map((r) => r.text).join("; ") }),
                      ),
                      [(x) => <b>{x}</b>],
                    )}{" "}
                    <Codes reasons={c.reasons} />
                  </li>
                ))}
              </ol>
            </Disclosure>
          ) : null}
        </>
      ) : null}
      {picking ? picker : null}
    </li>
  );
}

export function MissionTeamCard({
  missionId,
  state,
  onWrite,
}: {
  missionId: string;
  state: string;
  /** Called after every team write, so the plan-approval card (#1951) re-reads. */
  onWrite?: () => void;
}) {
  const t = useT();
  const cfg = useConfig();
  const [data, setData] = useState<MissionTeam | null>(null);
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState<string | null>(null);
  const [refusal, setRefusal] = useState<Refusal | null>(null);
  // Bumped after every write: the effect below re-reads the team. The parent keys this card by
  // mission, so another mission is a fresh card, never this one's state.
  const [reads, setReads] = useState(0);

  useEffect(() => {
    let alive = true;
    api
      .missionTeam(missionId)
      .then((r) => {
        if (!alive) return;
        setData(r);
        setLoadError("");
      })
      .catch((e: unknown) => {
        if (alive) setLoadError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, [missionId, reads]);

  const revision = data?.revision ?? null;
  const run = useCallback(
    async (op: TeamOp, step: string | null) => {
      if (!revision) return;
      setBusy(true);
      setRefusal(null);
      try {
        await api.missionTeamOp(missionId, {
          ...op,
          operation_id: newId(),
          expected_revision: revision,
          // Stored with the change and shown later as it was written (`docs/wording.md`).
          reason: t(
            op.op === "assemble"
              ? "missionPlan.team.reasonAssembled"
              : op.op === "clear_override"
                ? "missionPlan.team.reasonCleared"
                : "missionPlan.team.reasonChanged",
          ),
        });
        setPicking(null);
      } catch (e) {
        setRefusal(refusalOf(e, step));
      } finally {
        setBusy(false);
        setReads((n) => n + 1);
        onWrite?.();
      }
    },
    [revision, missionId, onWrite, t],
  );

  if (loadError) {
    return (
      <section className={styles.team} aria-label={t("missionPlan.team.aria")}>
        <p className={styles.alert} role="alert">
          {t("missionPlan.team.loadFailed", { error: loadError })}
        </p>
      </section>
    );
  }
  if (!data || !data.team || data.revision === null) return null;
  const team = data.team;
  const editable = PLANNING.has(state);
  const agentSteps = team.steps.filter((s) => s.assignable);
  if (!agentSteps.length) return null;
  const open = agentSteps.filter((s) => !s.assignment).length;
  const specialists = new Set(agentSteps.map((s) => s.assignment?.specialist.id).filter(Boolean));
  const hq = cfg?.pulse?.configured ?? false;
  const assembleWhy = !editable
    ? t("missionPlan.team.whyNotEditable")
    : team.pool_size === 0
      ? t("missionPlan.team.whyEmptyPool")
      : open === 0
        ? t("missionPlan.team.whyAllAssigned")
        : "";
  const skills = [...new Set(agentSteps.flatMap((s) => s.role?.skills ?? []))];
  return (
    <section className={styles.team} aria-label={t("missionPlan.team.aria")} data-testid="mission-team">
      <div className={styles.thead}>
        <span className={styles.ttl}>{t("missionPlan.team.title")}</span>
        <span className={styles.rev}>
          {data.author_kind === "hq"
            ? t("missionPlan.team.revisionByHq", { revision: data.revision })
            : t("missionPlan.team.revision", { revision: data.revision })}
        </span>
        <div className={styles.tacts}>
          {hq ? (
            <Link className={`${action.ghost} ${styles.btn}`} to={HQ_PATH}>
              {t("missionPlan.team.askHq")}
            </Link>
          ) : (
            <button
              type="button"
              className={`${action.ghost} ${styles.btn}`}
              disabled
              aria-describedby="team-hq-why"
            >
              {t("missionPlan.team.askHq")}
            </button>
          )}
          <button
            type="button"
            className={`${action.primary} ${styles.btn}`}
            disabled={busy || !!assembleWhy}
            aria-describedby={assembleWhy ? "team-assemble-why" : undefined}
            onClick={() => void run({ op: "assemble" }, null)}
          >
            {t("missionPlan.team.assemble")}
          </button>
        </div>
      </div>
      {!hq ? (
        <p id="team-hq-why" className={styles.tsum}>
          {t("missionPlan.team.noHq")}
        </p>
      ) : null}
      {team.pool_size === 0 ? (
        <div className={styles.empty} data-testid="team-empty-pool">
          <p>
            {skills.length
              ? rich(
                  t("missionPlan.team.emptyPoolSkills", protect({ n: agentSteps.length, skills: skills.join(", ") })),
                  [(x) => <b>{x}</b>],
                )
              : rich(t("missionPlan.team.emptyPool", protect({ n: agentSteps.length })), [(x) => <b>{x}</b>])}
          </p>
          <p>{t("missionPlan.team.emptyPoolHint")}</p>
          <Link className={`${action.ghost} ${styles.btn}`} to={SPECIALISTS_PATH}>
            {t("missionPlan.team.openSpecialists")}
          </Link>
        </div>
      ) : null}
      {assembleWhy && team.pool_size !== 0 ? (
        <p id="team-assemble-why" className={styles.dim}>
          {assembleWhy}
        </p>
      ) : assembleWhy && team.pool_size === 0 ? (
        <span id="team-assemble-why" hidden>
          {assembleWhy}
        </span>
      ) : null}
      <p className={styles.tsum}>
        {team.pool_note
          ? t("missionPlan.team.summaryPool", {
              steps: agentSteps.length,
              specialists: specialists.size,
              peak: team.peak,
              max: team.pool_max,
              note: team.pool_note,
            })
          : t("missionPlan.team.summary", {
              steps: agentSteps.length,
              specialists: specialists.size,
              peak: team.peak,
              max: team.pool_max,
            })}
      </p>
      {refusal && refusal.step === null ? (
        <p className={styles.alert} role="alert" data-testid="team-refusal">
          <b>{t("missionPlan.team.refused")}</b>
          {refusalText(t, refusal.text)} {refusal.code ? <span className={styles.code}>{refusal.code}</span> : null}
        </p>
      ) : null}
      <ul className={styles.steps}>
        {team.steps.map((s) => (
          <StepRow
            key={s.id}
            step={s}
            editable={editable && !busy}
            refusal={refusal && refusal.step === s.id ? refusal : null}
            picking={picking === s.id}
            onChange={() => {
              setRefusal(null);
              setPicking(picking === s.id ? null : s.id);
            }}
            picker={
              <Picker
                missionId={missionId}
                step={s}
                onCancel={() => setPicking(null)}
                onPick={(op) => void run(op, s.id)}
              />
            }
          />
        ))}
      </ul>
    </section>
  );
}
