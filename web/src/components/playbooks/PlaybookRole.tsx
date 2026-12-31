/** Format 5 (#1654): an agent step names a ROLE — required skills by exact id and an optional
 *  minimum grade — never an engine or model. The specialist that fills it is chosen per mission
 *  (HQ, from the pool). Format ≤4 steps show their recorded engine/model as a read-only hint and
 *  upgrade only by an explicit, per-reference confirmation: advisory skills are never promoted. */
import { useState } from "react";
import type { AuthoringSchema, Step } from "./playbookDraft";
import { MAX_ROLE_SKILLS, SKILL_ID, defaultRoleSkills } from "./playbookDraft";
import type { UpgradeStep } from "./playbookDraft";
import { Choice } from "./PlaybookStepEditor";
import { engineName } from "../../app/engineRoster";
import buttons from "../ui/actionButton.module.css";
import styles from "./playbookEditor.module.css";
import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";

type Translate = ReturnType<typeof useT>;

/** The grades in the active language, read at render. */
const grades = (t: Translate) =>
  [
    { value: "", label: t("playbooks.actor.anyGrade") },
    { value: "fast", label: t("playbooks.actor.gradeFast") },
    { value: "strong", label: t("playbooks.actor.gradeStrong") },
    { value: "frontier", label: t("playbooks.actor.gradeFrontier") },
  ] as const;
/** What a minimum grade means, read at render; nothing for a grade this build doesn't know. */
function gradeHint(t: Translate, grade: string): string | undefined {
  switch (grade) {
    case "":
      return t("playbookEditor.role.hintAny");
    case "fast":
      return t("playbookEditor.role.hintFast");
    case "strong":
      return t("playbookEditor.role.hintStrong");
    case "frontier":
      return t("playbookEditor.role.hintFrontier");
    default:
      return undefined;
  }
}

export type Role = { skills: string[]; min_grade?: string };
type LegacySkill = { id: string; revision?: string; required?: boolean };

export function RoleSection({
  step,
  schema,
  onChange,
  field,
}: {
  step: Step & { role?: Role };
  schema: AuthoringSchema & { skills?: { id: string; label: string }[] };
  onChange: (role: Role) => void;
  field: string;
}) {
  const t = useT();
  const role: Role = step.role ?? { skills: [] };
  const library = schema.skills ?? [];
  const known = (id: string) => library.some((s) => s.id === id);
  const grade = role.min_grade ?? "";
  return (
    <div className={styles.role} data-testid="step-role">
      <p className={styles.hint}>
        {t("playbookEditor.role.intro")}
      </p>
      <fieldset
        className={styles.roleSkills}
        data-field={`${field}.role.skills`}
      >
        <legend>{t("playbookEditor.role.skills")}</legend>
        {schema.skills_unavailable && (
          <p className={styles.warning}>{schema.skills_unavailable}</p>
        )}
        {role.skills.length === 0 && (
          <p className={styles.hint}>
            {t("playbookEditor.role.noSkills")}
          </p>
        )}
        <ul className={styles.skillList}>
          {role.skills.map((id) => (
            <li
              key={id}
              className={known(id) ? styles.skill : styles.skillMissing}
            >
              <span className={styles.skillId}>{id}</span>
              {known(id) ? (
                <span className={styles.skillLabel}>
                  {library.find((s) => s.id === id)?.label}
                </span>
              ) : (
                <span className={styles.warning}>
                  {t("playbookEditor.role.notInLibrary")}
                </span>
              )}
              <button
                type="button"
                className={buttons.ghost}
                aria-label={t("playbookEditor.role.removeSkill", { id })}
                onClick={() =>
                  onChange({
                    ...role,
                    skills: role.skills.filter((s) => s !== id),
                  })
                }
              >
                {t("playbookEditor.role.remove")}
              </button>
            </li>
          ))}
        </ul>
        {role.skills.length < MAX_ROLE_SKILLS ? (
          <Choice
            label={t("playbookEditor.role.addSkill")}
            value=""
            choices={library
              .filter((s) => !role.skills.includes(s.id))
              .map((s) => ({ value: s.id, label: `${s.label} (${s.id})` }))}
            onChange={(id) =>
              id && onChange({ ...role, skills: [...role.skills, id] })
            }
            field={`${field}.role.add`}
          />
        ) : (
          <p className={styles.hint}>
            {t("playbookEditor.role.maxSkills", { n: String(MAX_ROLE_SKILLS) })}
          </p>
        )}
      </fieldset>
      <fieldset
        className={styles.grades}
        data-field={`${field}.role.min_grade`}
      >
        <legend>{t("playbookEditor.role.minGrade")}</legend>
        <div
          className={styles.gradeRow}
          role="radiogroup"
          aria-label={t("playbookEditor.role.minGrade")}
        >
          {grades(t).map((g) => (
            <button
              key={g.value}
              type="button"
              role="radio"
              aria-checked={grade === g.value}
              className={grade === g.value ? styles.gradeOn : styles.grade}
              onClick={() =>
                onChange({ ...role, min_grade: g.value || undefined })
              }
            >
              {g.label}
            </button>
          ))}
        </div>
        <p className={styles.hint}>{gradeHint(t, grade)}</p>
      </fieldset>
    </div>
  );
}

/** The explicit, whole-document upgrade: every step it changes, each reference confirmed. */
export function UpgradeRoles({
  upgradeSteps,
  onUpgrade,
  onCancel,
}: {
  /** Every step the upgrade changes, in document order. */
  upgradeSteps: UpgradeStep[];
  onUpgrade: (picks: Record<string, string[]>) => void;
  onCancel: () => void;
}) {
  const t = useT();
  // References on non-agent steps cannot migrate: the operator acknowledges their removal.
  const dropped = upgradeSteps.filter(
    (s) => !s.agent && (s.step.skills ?? []).length,
  );
  const [acknowledged, setAcknowledged] = useState(false);
  const problem = (r: LegacySkill) =>
    !SKILL_ID.test(r.id)
      ? t("playbookEditor.role.rename", {
          id: r.id,
          suggested: r.id.toLowerCase().replace(/[^a-z0-9-]/g, "-"),
        })
      : r.revision && !/^[0-9a-f]{64}$/.test(r.revision)
        ? t("playbookEditor.role.pinned", { revision: r.revision })
        : "";
  const [picked, setPicked] = useState<Record<string, string[]>>(() =>
    Object.fromEntries(
      upgradeSteps
        .filter((s) => s.agent)
        .map((s) => [s.key, defaultRoleSkills(s.step)]),
    ),
  );
  const toggle = (key: string, id: string, on: boolean) =>
    setPicked((all) => ({
      ...all,
      [key]: on
        ? [...(all[key] ?? []), id]
        : (all[key] ?? []).filter((x) => x !== id),
    }));
  return (
    <div
      className={styles.upgrade}
      role="group"
      aria-label={t("playbookEditor.role.upgrade")}
    >
      <p className={styles.hint}>
        {rich(t("playbookEditor.role.upgradeHint"), [(x) => <em>{x}</em>])}
      </p>
      {upgradeSteps.map((s) => {
        const refs: LegacySkill[] = s.step.skills ?? [];
        const where = (
          <legend>
            {s.flow} · {s.step.title || s.step.id}{" "}
            <span className={styles.skillId}>
              {s.path.slice(6, -5)}:{s.step.id}
            </span>
          </legend>
        );
        if (!s.agent)
          return (
            <fieldset
              key={s.key}
              className={styles.upgradeStep}
              data-testid="upgrade-step"
            >
              {where}
              <p className={styles.warning}>
                {t("playbookEditor.role.removedRefs")}{" "}
                {refs.map((r, i) => (
                  <span key={r.id}>
                    {i ? ", " : ""}
                    <span className={styles.skillId}>{r.id}</span>
                  </span>
                ))}
                .
              </p>
            </fieldset>
          );
        return (
          <fieldset
            key={s.key}
            className={styles.upgradeStep}
            data-testid="upgrade-step"
          >
            {where}
            {refs.length === 0 && (
              <p className={styles.hint}>
                {t("playbookEditor.role.noRefs")}
              </p>
            )}
            {refs.map((r) => {
              const blocked = problem(r);
              return (
                <label
                  key={r.id}
                  className={blocked ? styles.checkBlocked : styles.check}
                >
                  <input
                    type="checkbox"
                    disabled={!!blocked}
                    checked={(picked[s.key] ?? []).includes(r.id)}
                    onChange={(e) => toggle(s.key, r.id, e.target.checked)}
                  />
                  <span>
                    <span className={styles.skillId}>{r.id}</span>{" "}
                    {r.required
                      ? t("playbookEditor.role.refRequired")
                      : t("playbookEditor.role.refSuggested")}
                    {blocked && (
                      <span className={styles.warning}> {blocked}</span>
                    )}
                  </span>
                </label>
              );
            })}
          </fieldset>
        );
      })}
      {dropped.length > 0 && (
        <label className={styles.check}>
          <input
            type="checkbox"
            checked={acknowledged}
            onChange={(e) => setAcknowledged(e.target.checked)}
          />
          <span>
            {t("playbookEditor.role.dropAck", {
              count: dropped.length,
              n: String(dropped.length),
            })}
          </span>
        </label>
      )}
      <div className={styles.upgradeActions}>
        <button
          type="button"
          className={buttons.primary}
          disabled={dropped.length > 0 && !acknowledged}
          onClick={() => onUpgrade(picked)}
        >
          {t("playbookEditor.role.upgrade")}
        </button>
        <button
          type="button"
          className={buttons.ghost}
          onClick={onCancel}
        >
          {t("playbooks.dialog.cancel")}
        </button>
      </div>
    </div>
  );
}

/** A format ≤4 agent step: the recorded engine/model is shown read-only, never used to fill a
 *  role. "Upgrade" is explicit and whole-document (`upgradeToRoles`), so the confirm lists EVERY
 *  agent step's references: nothing becomes a required skill that the operator did not see. */
export function LegacyActor({
  step,
  upgradeSteps = [],
  onUpgrade,
}: {
  step: Step & { skills?: LegacySkill[] };
  /** Every agent step the upgrade changes, in document order. */
  upgradeSteps?: UpgradeStep[];
  onUpgrade?: (picks: Record<string, string[]>) => void;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className={styles.legacy} data-testid="legacy-actor">
      {step.actor.engine ? (
        <p>
          {rich(
            t(
              "playbookEditor.role.legacyStep",
              protect({
                engine: engineName(step.actor.engine),
                model: step.actor.model ?? "default",
              }),
            ),
            [
              (x) => <strong>{x}</strong>,
              (x) => <span className={styles.skillId}>{x}</span>,
              (x) => <span className={styles.skillId}>{x}</span>,
            ],
          )}
        </p>
      ) : (
        <p>
          {rich(t("playbookEditor.role.legacyPlaybook"), [
            (x) => <strong>{x}</strong>,
          ])}
        </p>
      )}
      {!onUpgrade ? null : !open ? (
        <button
          type="button"
          className={buttons.ghost}
          onClick={() => setOpen(true)}
        >
          {t("playbookEditor.role.upgradeOpen")}
        </button>
      ) : (
        <UpgradeRoles
          upgradeSteps={upgradeSteps}
          onUpgrade={onUpgrade}
          onCancel={() => setOpen(false)}
        />
      )}
    </div>
  );
}
