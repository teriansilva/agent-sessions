import { useEffect, useId, useRef } from "react";
import type { SharedVariable, VariableType } from "../../types/variables";
import { isSecret, type VariableDraft } from "./variableDraft";
import { SecretSection } from "./SecretSection";
import { VARIABLE_NAME_MAX } from "../../lib/variableNames";
import { useT } from "../../lib/i18n/useT";
import styles from "../../routes/Variables.module.css";

export function VariableForm({ draft, editing, disabled, locked = false, onChange, original, projects = [], onFile = () => {} }: {
  draft: VariableDraft;
  editing: boolean;
  disabled: boolean;
  /** A peer's shared variable (#2128 P4b): its definition is the owner's, read-only here; a
   *  secret's own value, agent access and projects stay editable. */
  locked?: boolean;
  onChange: (draft: VariableDraft) => void;
  original?: SharedVariable;
  projects?: { id: string; name: string }[];
  onFile?: (file: File | null) => void;
}) {
  const t = useT();
  const nameRef = useRef<HTMLInputElement>(null);
  const nameId = useId();
  const typeId = useId();
  const valueId = useId();
  const helpId = useId();
  const choicesId = useId();
  useEffect(() => { nameRef.current?.focus(); }, []);
  const update = (patch: Partial<VariableDraft>) => onChange({ ...draft, ...patch });
  const secret = isSecret(draft);
  const valueControl = (key: "value" | "defaultValue" | "example", label: string) => (
    <label className={styles.field}>
      <span id={`${valueId}-${key}`}>{label}</span>
      {draft.valueType === "bool" && !secret ? (
        <select aria-labelledby={`${valueId}-${key}`} value={draft[key]} onChange={e => update({ [key]: e.target.value })}>
          <option value="">{t("variables.form.chooseValue")}</option><option value="true">{t("variables.form.true")}</option><option value="false">{t("variables.form.false")}</option>
        </select>
      ) : draft.valueType === "enum" && !secret ? (
        <select aria-labelledby={`${valueId}-${key}`} value={draft[key]} onChange={e => update({ [key]: e.target.value })}>
          <option value="">{t("variables.form.chooseValue")}</option>
          {draft.choices.split("\n").map(s => s.trim()).filter(Boolean).map((choice, i) => <option key={i} value={choice}>{choice}</option>)}
        </select>
      ) : secret ? (
        <input aria-labelledby={`${valueId}-${key}`} type="password" autoComplete="new-password" value={draft[key]} onChange={e => update({ [key]: e.target.value })} />
      ) : (
        <textarea aria-labelledby={`${valueId}-${key}`} rows={2} spellCheck={false} inputMode={draft.valueType === "int" ? "numeric" : undefined} value={draft[key]} onChange={e => update({ [key]: e.target.value })} />
      )}
    </label>
  );
  return (
    <fieldset disabled={disabled} className={styles.fields}>
      <div className={styles.twoColumns}>
        <label className={styles.field}><span id={nameId}>{t("variables.form.name")}</span>
          <input ref={nameRef} aria-labelledby={nameId} aria-describedby={`${nameId}-help`} value={draft.name} readOnly={editing} maxLength={VARIABLE_NAME_MAX} autoComplete="off" spellCheck={false} onChange={e => update({ name: e.target.value })} />
          <small id={`${nameId}-help`}>{locked ? t("variables.form.nameLocked") : editing ? t("variables.form.nameFixed") : t("variables.form.nameRule", { max: String(VARIABLE_NAME_MAX) })}</small>
        </label>
        <label className={styles.field}><span id={typeId}>{t("variables.form.valueType")}</span>
          <select aria-labelledby={typeId} value={draft.valueType} disabled={secret} onChange={e => update({ valueType: e.target.value as VariableType, value: "", defaultValue: "", example: "", hasDefault: false, hasExample: false, pattern: "" })}>
            <option value="text">{t("variables.form.type.text")}</option><option value="url">{t("variables.form.type.url")}</option><option value="path">{t("variables.form.type.path")}</option><option value="enum">{t("variables.form.type.enum")}</option><option value="int">{t("variables.form.type.int")}</option><option value="bool">{t("variables.form.type.bool")}</option>
          </select>
          {secret && <small>{t("variables.form.secretText")}</small>}
        </label>
      </div>
      <label className={styles.field}><span>{t("variables.form.label")}</span><input value={draft.label} disabled={locked} onChange={e => update({ label: e.target.value })} /></label>
      <label className={styles.field}><span id={helpId}>{t("variables.form.help")}</span><textarea aria-labelledby={helpId} rows={2} value={draft.help} disabled={locked} onChange={e => update({ help: e.target.value })} /></label>
      {!secret && draft.valueType === "enum" && <label className={styles.field}><span id={choicesId}>{t("variables.form.choices")}</span><textarea aria-labelledby={choicesId} rows={4} value={draft.choices} onChange={e => update({ choices: e.target.value })} /></label>}
      {draft.kind !== "secret_file" && <label className={styles.check}><input type="checkbox" checked={draft.required} disabled={locked} onChange={e => update({ required: e.target.checked })} /> {t("variables.form.required")}</label>}
      {secret ? <SecretSection draft={draft} original={original} editing={editing} disabled={disabled} projects={projects} onChange={update} onFile={onFile} /> : <div className={styles.valueSection}>
        <label className={styles.check}><input type="checkbox" checked={draft.storeValue} onChange={e => update({ storeValue: e.target.checked })} /> {t("variables.form.storeGlobal")}</label>
        <p className={styles.help}>{draft.storeValue ? t("variables.form.globalReuse") : t("variables.form.noGlobal")}</p>
        {draft.storeValue && valueControl("value", secret && editing ? t("variables.form.replacement") : t("variables.form.globalValue"))}
        {editing && !draft.storeValue && <p className={styles.help}>{t("variables.form.removeGlobal")}</p>}
      </div>}
      <details className={styles.advanced}>
        <summary>{secret ? t("variables.form.validation") : t("variables.form.validationAll")}</summary>
        {draft.kind !== "secret_file" && (draft.valueType === "text" || draft.valueType === "path") && <label className={styles.field}><span>{t("variables.form.pattern")}</span><input value={draft.pattern} spellCheck={false} disabled={locked} onChange={e => update({ pattern: e.target.value })} /></label>}
        {!secret && <><label className={styles.check}><input type="checkbox" checked={draft.hasDefault} onChange={e => update({ hasDefault: e.target.checked })} /> {t("variables.form.defineDefault")}</label>
        {draft.hasDefault && valueControl("defaultValue", t("variables.form.default"))}
        <label className={styles.check}><input type="checkbox" checked={draft.hasExample} onChange={e => update({ hasExample: e.target.checked })} /> {t("variables.form.addExample")}</label>
        {draft.hasExample && valueControl("example", t("variables.form.example"))}
        </>}
      </details>
    </fieldset>
  );
}
