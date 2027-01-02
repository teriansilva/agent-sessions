/** What a step gets and hands over (#3054), in its properties: everything the canvas does by pulling,
 *  without pulling. */
import { useId, useState } from "react";
import { useBrand } from "../../app/brand";
import { said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import buttons from "../ui/actionButton.module.css";
import type { AuthoringSchema, Give, Step } from "./playbookDraft";
import { Choice, TextField } from "./PlaybookStepEditor";
import editor from "./playbookEditor.module.css";
import {
  MAX_GIVES,
  MAX_TAKES,
  gets,
  give,
  has,
  leave,
  nameProblem,
  newGive,
  offers,
  renameGive,
  spell,
  typeWord,
  valueWord,
} from "./stepValues";
import { useFieldError } from "./playbookValidation";
import styles from "./stepValues.module.css";

type Props = {
  step: Step;
  steps: Step[];
  schema: AuthoringSchema;
  field: string;
  /** The saved playbook has an older format than values need. */
  upgrades: boolean;
  /** All steps: renaming a value reaches the steps that get it. */
  onSteps: (steps: Step[]) => void;
};

/** Text that is only taken over while it is usable; what was typed stays visible. */
function useTyped(value: string, same: (typed: string) => boolean) {
  const [typed, setTyped] = useState(value);
  // Undo, or another step's edit, changed it under the field.
  return [same(typed) ? typed : value, setTyped] as const;
}

function NameField({ step, steps, index, onSteps }: { step: Step; steps: Step[]; index: number; onSteps: Props["onSteps"] }) {
  const t = useT();
  const product = useBrand().name;
  const id = useId();
  const name = step.gives![index].name;
  const [bad, setBad] = useState<{ text: string; of: string; why: Said } | null>(null);
  const [typed, setTyped] = useTyped(valueWord(t, name), (text) => spell(text) === name);
  const open = bad?.of === name ? bad : null;
  return (
    <div className={editor.field}>
      <label htmlFor={id}>{t("builder.values.name")}</label>
      <input
        id={id}
        value={open ? open.text : typed}
        maxLength={60}
        aria-invalid={!!open}
        aria-describedby={open ? `${id}-error` : undefined}
        onChange={(e) => {
          const text = e.target.value;
          const next = spell(text);
          const why = nameProblem(step, index, next, product);
          setTyped(text);
          setBad(why ? { text, of: name, why } : null);
          if (!why) onSteps(renameGive(steps, step.id, index, next));
        }}
      />
      {open && (
        <span id={`${id}-error`} className={editor.fieldError}>
          {said(t, open.why)}
        </span>
      )}
    </div>
  );
}

const entries = (text: string) => text.split("\n").map((l) => l.trim()).filter(Boolean);

function GiveFields({ step, steps, index, schema, field, onSteps }: Props & { index: number }) {
  const t = useT();
  const value = step.gives![index];
  const patch = (next: Give) =>
    onSteps(steps.map((s) => (s.id === step.id ? { ...s, gives: s.gives!.map((g, i) => (i === index ? next : g)) } : s)));
  const choices = value.choices ?? [];
  const [list, setList] = useTyped(choices.join("\n"), (text) => entries(text).join("\n") === choices.join("\n"));
  return (
    <div className={styles.fields}>
      <NameField step={step} steps={steps} index={index} onSteps={onSteps} />
      <Choice
        label={t("builder.values.type")}
        field={`${field}.gives[${index}].type`}
        value={value.type ?? "text"}
        choices={(schema.value_types ?? []).map((v) => ({ value: v, label: typeWord(t, v) }))}
        onChange={(type) => {
          const next: Give = { ...value, type };
          if (type !== "choice") delete next.choices;
          patch(next);
        }}
      />
      {value.type === "choice" && (
        <TextField
          label={t("builder.values.choices")}
          multiline
          value={list}
          onChange={(text) => {
            setList(text);
            patch({ ...value, choices: entries(text) });
          }}
          field={`${field}.gives[${index}].choices`}
        />
      )}
      <TextField
        label={t("builder.values.about")}
        value={value.about ?? ""}
        onChange={(about) => {
          const next: Give = { ...value, about };
          if (!about) delete next.about;
          patch(next);
        }}
        field={`${field}.gives[${index}].about`}
      />
      <label className={editor.check}>
        <input
          type="checkbox"
          checked={!!value.optional}
          onChange={(e) => {
            const next: Give = { ...value, optional: true };
            if (!e.target.checked) delete next.optional;
            patch(next);
          }}
        />
        {t("builder.values.optional")}
      </label>
    </div>
  );
}

function Tags({ type, fact }: { type: string; fact: boolean }) {
  const t = useT();
  return (
    <span className={styles.tags}>
      <span className={styles.tag}>{typeWord(t, type)}</span>
      {fact && (
        <span className={styles.tag} data-fact>
          {t("builder.values.checked")}
        </span>
      )}
    </span>
  );
}

export function StepValues(props: Props) {
  const product = useBrand().name;
  const { step, steps, schema, field, upgrades, onSteps } = props;
  const t = useT();
  const agent = step.actor.kind === "agent";
  const [edited, setEdited] = useState<number | null>(null);
  const [choosing, setChoosing] = useState(false);
  const error = [useFieldError(`${field}.gives`), useFieldError(`${field}.takes`)].filter(Boolean).join(" ");
  const mine = has(step);
  const taken = gets(steps, step);
  const open = offers(steps, step);
  const facts = mine.filter((v) => v.fact);
  const only = (next: Step) => onSteps(steps.map((s) => (s.id === step.id ? next : s)));
  if (!agent && !facts.length) return null;
  return (
    <section className={editor.propertyGroup} aria-label={t("builder.values.heading")} data-testid="step-values">
      {error && (
        <p className={editor.fieldError} data-field={`${field}.gives`} tabIndex={-1}>
          {error}
        </p>
      )}
      <h3>{t("builder.values.gives")}</h3>
      {agent && <p className={editor.hint}>{t("builder.values.givesHint")}</p>}
      {agent && upgrades && <p className={editor.hint}>{t("builder.values.format", { product })}</p>}
      <ul className={styles.cards}>
        {facts.map((v) => (
          <li key={v.name} className={styles.card}>
            <div className={styles.head}>
              <strong>{valueWord(t, v.name)}</strong>
              <Tags type={v.type} fact />
            </div>
            <p>{t("builder.values.factHint", { product })}</p>
          </li>
        ))}
        {agent &&
          (step.gives ?? []).map((g, i) => (
            <li key={i} className={styles.card} data-open={edited === i}>
              <div className={styles.head}>
                <strong>{valueWord(t, g.name)}</strong>
                <Tags type={g.type ?? "text"} fact={false} />
              </div>
              {edited !== i && (g.about || g.choices?.length || g.optional) && (
                <p>
                  {[g.choices?.join(", "), g.about, g.optional && t("builder.values.optionalShort")].filter(Boolean).join(" · ")}
                </p>
              )}
              {edited === i && <GiveFields {...props} index={i} />}
              <div className={editor.actions}>
                <button
                  type="button"
                  className={buttons.ghost}
                  aria-expanded={edited === i}
                  aria-label={
                    edited === i
                      ? t("builder.values.doneOne", { name: valueWord(t, g.name) })
                      : t("builder.values.changeOne", { name: valueWord(t, g.name) })
                  }
                  onClick={() => setEdited(edited === i ? null : i)}
                >
                  {edited === i ? t("builder.values.done") : t("builder.values.change")}
                </button>
                <button
                  type="button"
                  className={buttons.ghost}
                  aria-label={t("builder.values.removeOne", { name: valueWord(t, g.name) })}
                  onClick={() => {
                    setEdited(null);
                    const next = { ...step, gives: step.gives!.filter((_, j) => j !== i) };
                    if (!next.gives.length) delete (next as Step).gives;
                    only(next);
                  }}
                >
                  {t("builder.remove")}
                </button>
              </div>
            </li>
          ))}
      </ul>
      {agent && (
        <button
          type="button"
          className={buttons.ghost}
          disabled={(step.gives?.length ?? 0) >= (schema.limits.gives ?? MAX_GIVES)}
          onClick={() => {
            setEdited(step.gives?.length ?? 0);
            only({ ...step, gives: [...(step.gives ?? []), newGive(step)] });
          }}
        >
          {t("builder.values.add")}
        </button>
      )}
      {agent && (
        <>
          <h3>{t("builder.values.gets")}</h3>
          {!taken.length && <p className={editor.hint}>{t("builder.values.getsNone")}</p>}
          <ul className={styles.cards}>
            {taken.map((g) => (
              <li key={g.from} className={styles.card} data-missing={!g.value}>
                <div className={styles.head}>
                  <strong>{valueWord(t, g.name)}</strong>
                  {g.value && <Tags type={g.value.type} fact={g.value.fact} />}
                </div>
                <p>
                  {g.value
                    ? t("builder.values.from", { title: g.step!.title })
                    : t("builder.values.gone", { title: g.step?.title ?? g.source })}
                </p>
                <div className={editor.actions}>
                  <button
                    type="button"
                    className={buttons.ghost}
                    aria-label={t("builder.values.removeOne", { name: valueWord(t, g.name) })}
                    onClick={() => only(leave(step, g.from))}
                  >
                    {t("builder.remove")}
                  </button>
                </div>
              </li>
            ))}
          </ul>
          {choosing && (
            <div className={styles.choose} role="group" aria-label={t("builder.values.choose")}>
              <p className={editor.hint}>{open.length ? t("builder.values.chooseHint") : t("builder.values.chooseNone")}</p>
              {open.map(({ step: from, value }) => (
                <button
                  key={`${from.id}.${value.name}`}
                  type="button"
                  className={buttons.ghost}
                  onClick={() => {
                    setChoosing(false);
                    onSteps(give(steps, from.id, value.name, step.id));
                  }}
                >
                  {t("builder.values.offer", {
                    name: valueWord(t, value.name),
                    type: typeWord(t, value.type),
                    title: from.title,
                  })}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            className={buttons.ghost}
            aria-expanded={choosing}
            disabled={taken.length >= (schema.limits.takes ?? MAX_TAKES)}
            onClick={() => setChoosing(!choosing)}
          >
            {choosing ? t("builder.close") : t("builder.values.choose")}
          </button>
        </>
      )}
    </section>
  );
}
