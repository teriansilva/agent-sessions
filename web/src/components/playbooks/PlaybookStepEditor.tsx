/** Contextual step Properties; completion probes retain their serialized checklist identity. */
import { useId } from "react";
import { useFieldError } from "./playbookValidation";
import type {
  AuthoringSchema,
  Item,
  Step,
  UpgradeStep,
  Variable,
} from "./playbookDraft";
import { ROLE_FORMAT, ancestors, freshId } from "./playbookDraft";
import { PlaybookPrompts } from "./PlaybookPrompts";
import { LegacyActor, RoleSection } from "./PlaybookRole";
import { StepValues } from "./StepValues";
import buttons from "../ui/actionButton.module.css";
import styles from "./playbookEditor.module.css";
import { useT } from "../../lib/i18n/useT";

export function TextField({
  label,
  value,
  onChange,
  multiline = false,
  readOnly = false,
  field,
}: {
  label: string;
  value: string;
  onChange?: (value: string) => void;
  multiline?: boolean;
  readOnly?: boolean;
  field?: string;
}) {
  const id = useId();
  const error = useFieldError(field);
  const props = {
    id,
    value,
    readOnly,
    "data-field": field,
    "aria-invalid": !!error,
    "aria-describedby": error ? `${id}-error` : undefined,
    onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
      onChange?.(e.target.value),
  };
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      {multiline ? <textarea {...props} rows={4} /> : <input {...props} />}
      {error && (
        <span id={`${id}-error`} className={styles.fieldError}>
          {error}
        </span>
      )}
    </div>
  );
}
export function Choice({
  label,
  value,
  choices,
  onChange,
  optional = false,
  field,
}: {
  label: string;
  value: string;
  choices: (string | { value: string; label: string })[];
  onChange: (value: string) => void;
  optional?: boolean;
  field?: string;
}) {
  const t = useT();
  const id = useId();
  const error = useFieldError(field);
  const options = choices.map((c) =>
    typeof c === "string" ? { value: c, label: c } : c,
  );
  return (
    <div className={styles.field}>
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        data-field={field}
        aria-invalid={!!error}
        aria-describedby={error ? `${id}-error` : undefined}
      >
        {optional && <option value="">{t("playbookEditor.field.none")}</option>}
        {value && !options.some((c) => c.value === value) && (
          <option value={value}>{t("playbookEditor.field.unavailable", { value })}</option>
        )}
        {!optional && !value && <option value="">{t("playbookEditor.field.choose")}</option>}
        {options.map((c) => (
          <option key={c.value} value={c.value}>
            {c.label}
          </option>
        ))}
      </select>
      {error && (
        <span id={`${id}-error`} className={styles.fieldError}>
          {error}
        </span>
      )}
    </div>
  );
}
function Checks({
  label,
  values,
  choices,
  onChange,
  field,
}: {
  label: string;
  field?: string;
  values: string[];
  choices: { id: string; title: string }[];
  onChange: (values: string[]) => void;
}) {
  const t = useT();
  const error = useFieldError(field);
  const all = [
    ...choices,
    ...values
      .filter((v) => !choices.some((c) => c.id === v))
      .map((v) => ({ id: v, title: t("playbookEditor.field.unavailable", { value: v }) })),
  ];
  return (
    <fieldset data-field={field} tabIndex={-1} aria-invalid={!!error}>
      <legend>{label}</legend>
      {error && <p className={styles.fieldError}>{error}</p>}
      {all.map((c) => (
        <label className={styles.check} key={c.id}>
          <input
            type="checkbox"
            checked={values.includes(c.id)}
            onChange={(e) =>
              onChange(
                e.target.checked
                  ? [...values, c.id]
                  : values.filter((v) => v !== c.id),
              )
            }
          />
          {c.title}
        </label>
      ))}
      {!all.length && <p>{t("playbookEditor.field.noChoices")}</p>}
    </fieldset>
  );
}
export function PlaybookStepEditor({
  step,
  onBack,
  steps,
  variables,
  schema,
  onChange,
  onSteps,
  valuesUpgrade,
  onRemove,
  onCopy,
  onDuplicate,
  onMove,
  field,
  format = 4,
  upgradeSteps,
  onUpgrade,
}: {
  /** The flow's format: 5 shows a role (#1654); ≤4 shows the recorded agent read-only. */
  format?: number;
  /** Every agent step the explicit upgrade changes, each confirmed per reference. */
  upgradeSteps?: UpgradeStep[];
  /** The explicit, whole-document upgrade to format 5, with every step's chosen role skills. */
  onUpgrade?: (picks: Record<string, string[]>) => void;
  step: Step;
  onBack: () => void;
  steps: Step[];
  variables: Variable[];
  schema: AuthoringSchema;
  onChange: (step: Step) => void;
  /** An edit that reaches other steps too: a value's name (#3054). */
  onSteps: (steps: Step[]) => void;
  /** Passing values would save this playbook in a newer format. */
  valuesUpgrade: boolean;
  onRemove: () => void;
  onCopy: () => void;
  onDuplicate: () => void;
  onMove: (direction: -1 | 1) => void;
  field: string;
}) {
  const t = useT();
  const patch = (value: Partial<Step>) => onChange({ ...step, ...value });
  const parents = ancestors(steps, step.id);
  const previous = steps.filter((s) => parents.has(s.id));
  const actor = step.actor;
  const roles = format >= ROLE_FORMAT || !!step.role;
  const checklist = step.checklist ?? [];
  const changeItem = (index: number, item: Item) =>
    patch({ checklist: checklist.map((old, i) => (i === index ? item : old)) });
  const availableOutputs = [
    ...new Set(
      checklist.flatMap(
        (item) => schema.probes[item.probe ?? "none"]?.outputs ?? [],
      ),
    ),
  ];
  return (
    <section
      className={styles.inspector}
      aria-label={t("playbookEditor.step.properties")}
      data-panel="step"
    >
      <h2 tabIndex={-1}>{t("playbookEditor.step.heading")}</h2>
      <p className={styles.hint}>
        {t("playbookEditor.step.position", {
          n: String(steps.indexOf(step) + 1),
          total: String(steps.length),
          title: step.title,
        })}
      </p>
      <button type="button" className={buttons.ghost} onClick={onBack}>
        {t("playbookEditor.step.back")}
      </button>
      <TextField
        label={t("playbookEditor.step.title")}
        value={step.title}
        onChange={(title) => patch({ title })}
        field={`${field}.title`}
      />
      <section
        className={styles.propertyGroup}
        aria-label={t("playbookEditor.step.who")}
      >
        <h3>{t("playbookEditor.step.who")}</h3>
        <p className={styles.hint}>
          {format >= 5
            ? t("playbookEditor.step.whoHintRoles")
            : t("playbookEditor.step.whoHint")}
        </p>
        <Choice
          label={t("playbookEditor.step.whoChoice")}
          field={`${field}.actor.kind`}
          value={actor.kind}
          choices={schema.actors.map((kind) => ({
            value: kind,
            label:
              kind === "none"
                ? t("playbooks.actor.none")
                : kind === "agent"
                  ? t("playbooks.actor.agent")
                  : kind === "external"
                    ? t("playbooks.actor.external")
                    : kind === "operator"
                      ? t("playbooks.actor.operator")
                      : kind.charAt(0).toUpperCase() + kind.slice(1),
          }))}
          onChange={(kind) =>
            patch({
              ...(kind === "agent" && roles
                ? { role: step.role ?? { skills: [] } }
                : { role: undefined }),
              actor:
                kind === "agent"
                  ? roles
                    ? { kind }
                    : { kind, engine: "" }
                  : kind === "external"
                    ? { kind, label: t("playbookEditor.step.externalDefault") }
                    : { kind },
            })
          }
        />
        {actor.kind === "agent" && roles && (
          <RoleSection
            step={step}
            schema={schema}
            field={field}
            onChange={(role) => patch({ actor: { kind: "agent" }, role })}
          />
        )}
        {actor.kind === "agent" && !roles && (
          <LegacyActor
            step={step}
            upgradeSteps={upgradeSteps}
            onUpgrade={onUpgrade}
          />
        )}
        {actor.kind === "external" && (
          <TextField
            label={t("playbookEditor.step.externalLabel")}
            field={`${field}.actor.label`}
            value={actor.label ?? ""}
            onChange={(label) => patch({ actor: { ...actor, label } })}
          />
        )}
      </section>
      <section className={styles.propertyGroup} aria-label={t("playbookEditor.step.instructions")}>
        <h3>{t("playbookEditor.step.instructions")}</h3>
        <TextField
          label={t("playbookEditor.step.instructionsField")}
          multiline
          value={step.brief ?? ""}
          onChange={(brief) => patch({ brief })}
          field={`${field}.brief`}
        />
        <p className={styles.hint}>
          {t("playbookEditor.step.instructionsHint")}
        </p>
        <PlaybookPrompts
          prompts={step.prompts ?? []}
          variables={variables}
          limit={schema.limits.prompts ?? 0}
          field={`${field}.prompts`}
          onChange={(prompts) => patch({ prompts })}
        />
      </section>
      {roles && <StepValues step={step} steps={steps} schema={schema} field={field} upgrades={valuesUpgrade} onSteps={onSteps} />}
      <section className={styles.propertyGroup} aria-label={t("playbookEditor.step.rules")}>
        <h3>{t("playbookEditor.step.rules")}</h3>
        <p className={styles.hint}>
          {t("playbookEditor.step.rulesHint")}
        </p>
        {checklist.map((item, i) => {
          const probe = item.probe ?? "none";
          return (
            <fieldset key={item.key} aria-label={t("playbookEditor.step.rule", { n: String(i + 1) })}>
              <legend>{t("playbookEditor.step.ruleLegend", { n: String(i + 1) })}</legend>
              <TextField
                label={t("playbookEditor.step.evidence")}
                value={item.title}
                onChange={(title) => changeItem(i, { ...item, title })}
                field={`${field}.checklist[${i}].title`}
              />
              <Choice
                label={t("playbookEditor.step.evidenceCheck")}
                field={`${field}.checklist[${i}].probe`}
                value={probe}
                choices={Object.keys(schema.probes)}
                onChange={(probe) =>
                  changeItem(i, { ...item, probe, probe_args: {} })
                }
              />
              <label className={styles.check}>
                <input
                  type="checkbox"
                  data-field={`${field}.checklist[${i}].required`}
                  checked={item.required ?? true}
                  onChange={(e) =>
                    changeItem(i, { ...item, required: e.target.checked })
                  }
                />
                {t("playbookEditor.step.requiredEvidence")}
              </label>
              {Object.entries(schema.probes[probe]?.args ?? {}).map(
                ([name, spec]) => {
                  const options = [
                    ...variables
                      .filter(
                        (v) =>
                          v.kind !== "secret" &&
                          spec.variable_types.includes(v.type ?? "text"),
                      )
                      .map((v) => `{{${v.name}}}`),
                    ...previous.flatMap((s) =>
                      (s.outputs ?? [])
                        .filter((slot) => spec.slots.includes(slot))
                        .map((slot) => `{{steps.${s.id}.${slot}}}`),
                    ),
                  ];
                  const val = item.probe_args?.[name];
                  const update = (value: string) => {
                    const args = { ...item.probe_args };
                    if (!value) delete args[name];
                    else
                      args[name] =
                        spec.literal &&
                        spec.type === "int" &&
                        /^-?\d+$/.test(value)
                          ? Number(value)
                          : value;
                    changeItem(i, { ...item, probe_args: args });
                  };
                  return (
                    <div key={name}>
                      <Choice
                        label={spec.required ? t("playbookEditor.step.argRequired", { name }) : name}
                        value={
                          typeof val === "string" && val.startsWith("{{")
                            ? val
                            : ""
                        }
                        choices={options}
                        optional
                        onChange={update}
                        field={`${field}.checklist[${i}].probe_args.${name}`}
                      />
                      {spec.literal && (
                        <TextField
                          label={t("playbookEditor.step.argLiteral", { name })}
                          value={
                            val !== undefined && !String(val).startsWith("{{")
                              ? String(val)
                              : ""
                          }
                          onChange={update}
                        />
                      )}
                      {!spec.literal && !options.length && (
                        <p>{t("playbookEditor.step.argNoOptions")}</p>
                      )}
                    </div>
                  );
                },
              )}
              <button
                type="button"
                className={buttons.ghost}
                onClick={() =>
                  patch({
                    checklist: checklist.filter((_, index) => index !== i),
                  })
                }
              >
                {t("playbookEditor.step.removeRule", { n: String(i + 1) })}
              </button>
            </fieldset>
          );
        })}
        <button
          type="button"
          className={buttons.ghost}
          disabled={checklist.length >= schema.limits.items}
          onClick={() =>
            patch({
              checklist: [
                ...checklist,
                {
                  key: freshId("check"),
                  title: t("playbookEditor.step.ruleDefault"),
                  probe: "supervisor_judged",
                },
              ],
            })
          }
        >
          {t("playbookEditor.step.addRule")}
        </button>
      </section>
      <section className={styles.propertyGroup} aria-label={t("playbookEditor.step.next")}>
        <h3>{t("playbookEditor.step.next")}</h3>
        <p className={styles.hint}>
          {t("playbookEditor.step.nextHint")}
        </p>
        <Checks
          label={t("playbookEditor.step.startsAfter")}
          field={`${field}.after`}
          values={step.after ?? []}
          choices={steps.filter(
            (s) =>
              s.id !== step.id &&
              !(s.actor.kind === "none" && !s.checklist?.length) &&
              !ancestors(steps, s.id).has(step.id),
          )}
          onChange={(after) => patch({ after })}
        />
        <fieldset>
          <legend>{t("playbookEditor.step.ifChanges")}</legend>
          <Choice
            label={t("playbookEditor.step.reworkTo")}
            field={`${field}.rework.to`}
            value={step.rework?.to ?? ""}
            choices={previous.map((s) => ({ value: s.id, label: s.title }))}
            optional
            onChange={(to) => {
              if (!to) {
                const copy = { ...step };
                delete copy.rework;
                onChange(copy);
              } else
                patch({
                  rework: {
                    to,
                    when: step.rework?.when ?? checklist[0]?.key ?? "",
                    max_rounds: step.rework?.max_rounds ?? 3,
                  },
                });
            }}
          />
          {step.rework && (
            <>
              <Choice
                label={t("playbookEditor.step.reworkWhen")}
                field={`${field}.rework.when`}
                value={step.rework.when}
                choices={checklist.map((c) => ({
                  value: c.key,
                  label: c.title,
                }))}
                onChange={(when) =>
                  patch({ rework: { ...step.rework!, when } })
                }
              />
              <label>
                {t("playbookEditor.step.maxRounds")}
                <input
                  type="number"
                  data-field={`${field}.rework.max_rounds`}
                  min={schema.limits.rework_min}
                  max={schema.limits.rework_max}
                  value={step.rework.max_rounds}
                  onChange={(e) =>
                    patch({
                      rework: {
                        ...step.rework!,
                        max_rounds: e.target.valueAsNumber || 0,
                      },
                    })
                  }
                />
              </label>
            </>
          )}
        </fieldset>
        <p className={styles.hint}>
          {t("playbookEditor.step.reworkHint")}
        </p>
        <p className={styles.hint}>
          {t("playbookEditor.step.orderHint")}
        </p>
        <div className={styles.actions}>
          {([-1, 1] as const).map((direction) => (
            <button
              key={direction}
              type="button"
              className={buttons.ghost}
              disabled={
                steps.indexOf(step) + direction < 0 ||
                steps.indexOf(step) + direction >= steps.length
              }
              onClick={() => onMove(direction)}
            >
              {direction < 0
                ? t("playbookEditor.step.moveUp", { title: step.title })
                : t("playbookEditor.step.moveDown", { title: step.title })}
            </button>
          ))}
          <button type="button" className={buttons.ghost} onClick={onCopy}>
            {t("playbookEditor.step.copy")}
          </button>
          <button type="button" className={buttons.ghost} onClick={onDuplicate}>
            {t("playbookEditor.step.duplicate")}
          </button>
          <button type="button" className={buttons.ghost} onClick={onRemove}>
            {t("playbookEditor.step.remove")}
          </button>
        </div>
      </section>
      <details>
        <summary>{t("playbookEditor.step.advanced")}</summary>
        <TextField
          label={t("playbookEditor.step.id")}
          value={step.id}
          readOnly
          field={`${field}.id`}
        />
        <Checks
          label={t("playbookEditor.step.outputs")}
          field={`${field}.outputs`}
          values={step.outputs ?? []}
          choices={availableOutputs.map((id) => ({ id, title: id }))}
          onChange={(outputs) => patch({ outputs })}
        />
        <fieldset>
          <legend>{t("playbookEditor.step.distinct")}</legend>
          {(step.distinct_from ?? []).map((d, i) => (
            <div className={styles.rule} key={i}>
              <Choice
                label={t("playbookEditor.step.distinctStep")}
                field={`${field}.distinct_from[${i}].step`}
                value={d.step}
                choices={steps
                  .filter((s) => s.id !== step.id)
                  .map((s) => ({ value: s.id, label: s.title }))}
                onChange={(value) =>
                  patch({
                    distinct_from: step.distinct_from!.map((old, j) =>
                      i === j ? { ...old, step: value } : old,
                    ),
                  })
                }
              />
              <Choice
                label={t("playbookEditor.step.distinctConstraint")}
                field={`${field}.distinct_from[${i}].constraint`}
                value={d.constraint}
                choices={
                  roles
                    ? (schema.distinct_role ?? [
                        "specialist",
                        "engine",
                        "model",
                      ])
                    : schema.distinct
                }
                onChange={(constraint) =>
                  patch({
                    distinct_from: step.distinct_from!.map((old, j) =>
                      i === j ? { ...old, constraint } : old,
                    ),
                  })
                }
              />
              <button
                type="button"
                className={buttons.ghost}
                onClick={() =>
                  patch({
                    distinct_from: step.distinct_from!.filter(
                      (_, j) => i !== j,
                    ),
                  })
                }
              >
                {t("playbookEditor.step.removeConstraint", { n: String(i + 1) })}
              </button>
            </div>
          ))}
          <button
            type="button"
            className={buttons.ghost}
            disabled={
              (step.distinct_from?.length ?? 0) >= schema.limits.distinct ||
              steps.length < 2
            }
            onClick={() =>
              patch({
                distinct_from: [
                  ...(step.distinct_from ?? []),
                  {
                    step: steps.find((s) => s.id !== step.id)!.id,
                    constraint: roles ? "specialist" : "session",
                  },
                ],
              })
            }
          >
            {t("playbookEditor.step.addConstraint")}
          </button>
        </fieldset>
        <Choice
          label={t("playbookEditor.step.memory")}
          field={`${field}.memory`}
          value={step.memory ?? "none"}
          choices={schema.memory}
          onChange={(memory) => patch({ memory })}
        />
      </details>
    </section>
  );
}
