import { useEffect, useId, useState } from "react";
import { api } from "../../lib/api";
import {
  DEFAULT_GUARDRAILS,
  GUARDRAILS_HINT,
  MAX_GUARDRAILS,
  appendGuardrails,
} from "../../lib/shareGuardrails";
import { defaultValues, substituteFields } from "../../lib/templateMessage";
import type { Template } from "../../types/api";
import dlg from "../HudDialog.module.css";
import styles from "./Shares.module.css";

/** The owner's guardrails for one share (#2518), in the public-link and the peer dialogs.
 *
 *  Free text, plus two ways to start: **Insert default** (`DEFAULT_GUARDRAILS`) and **Insert from
 *  templates**, the operator's own prompt templates. The templates come as an inline native select,
 *  not the template picker dialog: that picker is a modal of its own and would fight the share
 *  dialog for Escape and Tab. A template's body goes in with each field's default filled; a
 *  library variable stays a `{{token}}` (its value, possibly a secret, never lands here).
 *
 *  `audience` names who never sees this ("visitors", a peer's name). Rooms (#2605) reuse the
 *  field with their own `label`, `hint`, `placeholder`, default text and bound. */
export function GuardrailsField({
  value,
  onChange,
  audience,
  disabled = false,
  label,
  hint = GUARDRAILS_HINT,
  placeholder = "What the agent may and may not do for the people you share this with.",
  defaultText = DEFAULT_GUARDRAILS,
  max = MAX_GUARDRAILS,
  testId = "share-guardrails",
}: {
  value: string;
  onChange: (next: string) => void;
  audience: string;
  disabled?: boolean;
  label?: string;
  hint?: string;
  placeholder?: string;
  defaultText?: string;
  max?: number;
  /** The field's test id; its parts are `${testId}-text`, `-default` and `-template`. */
  testId?: string;
}) {
  const id = useId();
  const [templates, setTemplates] = useState<Template[] | null>(null);
  const [templatesFailed, setTemplatesFailed] = useState(false);

  useEffect(() => {
    let live = true;
    api
      .templates()
      .then((r) => live && setTemplates(r.templates ?? []))
      .catch(() => live && setTemplatesFailed(true));
    return () => {
      live = false;
    };
  }, []);

  const insertTemplate = (templateId: string) => {
    const t = templates?.find((x) => x.id === templateId);
    if (!t) return;
    onChange(
      appendGuardrails(value, substituteFields(t.body, t.fields, defaultValues(t.fields)), max),
    );
  };

  return (
    <div className={styles.guardrails} data-testid={testId}>
      <label className={dlg.label} htmlFor={`${id}-text`}>
        {label ?? `Guardrails for the agent · hidden from ${audience}`}
      </label>
      <textarea
        id={`${id}-text`}
        className={`${dlg.input} ${styles.guardrailsText}`}
        value={value}
        maxLength={max}
        rows={5}
        disabled={disabled}
        placeholder={placeholder}
        aria-describedby={`${id}-hint`}
        onChange={(e) => onChange(e.target.value)}
        data-testid={`${testId}-text`}
      />
      <div className={styles.guardrailsTools}>
        <button
          type="button"
          className={dlg.cancel}
          disabled={disabled}
          onClick={() => onChange(appendGuardrails(value, defaultText, max))}
          data-testid={`${testId}-default`}
        >
          Insert default
        </button>
        <label className="sr-only" htmlFor={`${id}-tpl`}>
          Insert from templates
        </label>
        <select
          id={`${id}-tpl`}
          className={`${dlg.input} ${styles.guardrailsSelect}`}
          value=""
          disabled={disabled || !templates?.length}
          onChange={(e) => insertTemplate(e.target.value)}
          data-testid={`${testId}-template`}
        >
          <option value="">
            {templatesFailed
              ? "Templates unavailable"
              : templates === null
                ? "Loading templates…"
                : templates.length
                  ? "Insert from templates…"
                  : "No templates yet"}
          </option>
          {(templates ?? []).map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </select>
        <span className={styles.guardrailsCount} aria-hidden="true">
          {value.length} / {max}
        </span>
      </div>
      <p id={`${id}-hint`} className={styles.disclosure}>
        {hint}
      </p>
    </div>
  );
}
