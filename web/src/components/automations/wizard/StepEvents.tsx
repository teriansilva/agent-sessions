/** Step 2 — Which events (#2221 P2b). The presets the server recognises from the webhook's last
 *  delivery; "Advanced" holds the operator's own conditions on its fields (all must hold, a closed
 *  set of operators, no expressions). An unknown sender gets Advanced only; a webhook with no
 *  delivery yet says to send a test first and still allows Advanced. A schedule or Run now never
 *  reaches this step. */
import { useState } from "react";

import { useBrand } from "../../../app/brand";
import { useT } from "../../../lib/i18n/useT";

import {
  CHOICES_MAX,
  CONDITIONS_MAX,
  ONCE_PER_MAX,
  PR_REVISION,
  OP_TAKES,
  OP_WORDS,
  chosenPreset,
  conditionValues,
  ISSUE_REVISION,
  isPrRevision,
  reviewedKind,
  valueTypeOf,
  withPreset,
  type ConditionDraft,
  type ConditionValueType,
  type ValueDraft,
} from "../../../lib/automations";
import type { ConditionOp } from "../../../types/automations";
import type { ShapeField, WebhookDetail } from "../../../types/webhooks";
import styles from "../automations.module.css";
import { Fold, StepIssues, type StepProps } from "./bits";
import w from "./wizard.module.css";

export function StepEvents({
  form,
  update,
  f,
  detail,
  detailError,
  onReload,
  problems,
  warnings,
}: StepProps & {
  detail: WebhookDetail | null;
  detailError: string;
  onReload: () => void;
  problems: string[];
  warnings: string[];
}) {
  const t = useT();
  const brand = useBrand();
  const presets = detail?.presets ?? [];
  const shape = detail?.last_shape ?? [];
  const chosen = chosenPreset(form, presets);
  const noDelivery = !!detail && (detail.last_delivery_at == null || shape.length === 0);
  // Open when the operator's own conditions are in use, or when there is nothing else to offer —
  // until the operator opens or closes it themselves.
  const [userOpen, setOpen] = useState<boolean | null>(null);
  const open = userOpen ?? (chosen === null || presets.length === 0);

  const setWhen = (when: ConditionDraft[]) => update((x) => ({ ...x, when }));
  const edit = (i: number, patch: Partial<ConditionDraft>) =>
    setWhen(form.when.map((c, j) => (j === i ? { ...c, ...patch } : c)));

  return (
    <>
      {detailError ? (
        <div className={`${styles.notice} ${styles.noticeBad}`} role="alert" data-testid="events-error">
          <strong>{t("automationWizard.events.readFailed")}</strong>
          <span>{detailError}</span>
          <div className={styles.noticeRow}>
            <button type="button" className={styles.ghost} onClick={onReload}>
              {t("automationWizard.events.retry")}
            </button>
          </div>
        </div>
      ) : !detail ? (
        <p className={styles.hint} role="status">
          {t("automationWizard.events.reading")}
        </p>
      ) : noDelivery ? (
        <div className={`${styles.notice} ${styles.noticeWarn}`} data-testid="events-no-delivery">
          <strong>{t("automationWizard.events.noDelivery")}</strong>
          <span>{t("automationWizard.events.noDeliveryBody", { name: detail.name, product: brand.name })}</span>
          <div className={styles.noticeRow}>
            <button type="button" className={styles.ghost} onClick={onReload} data-testid="events-reload">
              {t("automationWizard.events.checkAgain")}
            </button>
          </div>
        </div>
      ) : presets.length === 0 ? (
        <p className={styles.hint} data-testid="events-unknown-sender">
          {t("automationWizard.events.unknownSender", { product: brand.name })}
        </p>
      ) : null}

      {presets.length > 0 && (
        <fieldset className={w.radios} data-testid="events-presets">
          <legend className={styles.hint}>
            {t("automationWizard.events.presets", { product: brand.name })}
          </legend>
          {presets.map((p) => (
            <label key={p.id} className={w.radio}>
              <input
                type="radio"
                name={f("preset")}
                checked={chosen === p.id}
                onChange={() => update((x) => withPreset(x, p))}
                data-testid="events-preset"
                data-id={p.id}
              />
              {p.label}
            </label>
          ))}
          <label className={w.radio}>
            <input
              type="radio"
              name={f("preset")}
              checked={chosen === ""}
              onChange={() => update((x) => withPreset(x, null))}
              data-testid="events-every"
            />
            {t("automationWizard.events.every")}
          </label>
        </fieldset>
      )}
      {presets.length === 0 && form.when.length === 0 && detail && (
        <p className={styles.hint} data-testid="events-every-note">
          {t("automationWizard.events.everyNote")}
        </p>
      )}

      <Fold
        summary={t("automationWizard.events.advanced")}
        open={open}
        onToggle={setOpen}
        testId="events-advanced"
      >
        <p className={styles.hint}>
          {t("automationWizard.events.advancedHint")}
        </p>
        <datalist id={f("shape")}>
          {shape.map((s) => (
            <option key={s.path} value={s.path}>
              {s.type}
            </option>
          ))}
        </datalist>
        {form.when.map((c, i) => (
          <ConditionRow
            key={i}
            i={i}
            c={c}
            f={f}
            shape={shape}
            onChange={(patch) => edit(i, patch)}
            onRemove={() => setWhen(form.when.filter((_, j) => j !== i))}
          />
        ))}
        <div className={w.actions}>
          <button
            type="button"
            className={styles.ghost}
            disabled={form.when.length >= CONDITIONS_MAX}
            onClick={() =>
              setWhen([...form.when, { path: "", op: "is", values: [{ text: "", type: "text", unset: true }] }])
            }
            data-testid="cond-add"
          >
            {t("automationWizard.events.addCondition")}
          </button>
        </div>
        <p className={styles.hint}>
          {t("automationWizard.events.operators", { max: String(CONDITIONS_MAX) })}
        </p>
      </Fold>

      <OncePer
        paths={form.oncePer}
        shape={shape}
        f={f}
        onChange={(oncePer) => update((x) => ({ ...x, oncePer }))}
      />

      <PullRequestReviews form={form} update={update} f={f} />

      <StepIssues problems={problems} warnings={warnings} />
    </>
  );
}

/** Reviews (#2481): offered once the run is claimed per pull request or issue revision.
 *  The choice is written into the automation as plain conditions and shown in the consent. */
function PullRequestReviews({ form, update, f }: Pick<StepProps, "form" | "update" | "f">) {
  const t = useT();
  const kind = reviewedKind(form.oncePer);
  if (!kind) return null;
  const custom = form.doneWhenKept;
  return (
    <section className={w.oncePer} aria-labelledby={f("reviews-head")} data-testid="pr-reviews">
      <h3 id={f("reviews-head")} className={styles.label}>
        {kind === "pr" ? t("automationWizard.reviews.prTitle") : t("automationWizard.reviews.issueTitle")}
      </h3>
      <div className={styles.field}>
        <label htmlFor={f("reviewer")}>{t("automationWizard.reviews.account")}</label>
        <input
          id={f("reviewer")}
          className={`${styles.control} ${styles.mono}`}
          value={form.reviewer}
          maxLength={100}
          placeholder={t("automationWizard.reviews.accountPlaceholder")}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          aria-describedby={f("reviewer-hint")}
          onChange={(e) => update((x) => ({ ...x, reviewer: e.target.value.trim() }))}
          data-testid="reviewer-account"
        />
        <p id={f("reviewer-hint")} className={styles.hint}>
          {t("automationWizard.reviews.accountHint")}
        </p>
      </div>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={form.reviewVerdict}
          onChange={(e) => update((x) => ({ ...x, reviewVerdict: e.target.checked }))}
          aria-describedby={f("verdict-hint")}
          data-testid="review-verdict"
        />
        {t("automationWizard.reviews.verdict")}
      </label>
      <p id={f("verdict-hint")} className={styles.hint}>
        {kind === "pr" ? t("automationWizard.reviews.verdictHintPr") : t("automationWizard.reviews.verdictHintIssue")}
      </p>
      {custom && (
        <p className={styles.notice} data-testid="reviews-kept">
          {t("automationWizard.reviews.kept")}
        </p>
      )}
    </section>
  );
}

/** "Run once per" (#2222): the delivery fields whose values, together, make a run's claim. One run
 *  per distinct combination: a re-sent delivery with the same values (a CI re-send of the same pull
 *  request head, with a fresh `updated_at`) starts nothing. Empty keeps the webhook's own duplicate
 *  check. Each field must hold one plain value; a delivery without it is refused. */
function OncePer({
  paths,
  shape,
  f,
  onChange,
}: {
  paths: string[];
  shape: ShapeField[];
  f: (name: string) => string;
  onChange: (paths: string[]) => void;
}) {
  const t = useT();
  const hasRevision = PR_REVISION.every((p) => shape.some((s) => s.path === p));
  const isRevision = isPrRevision(paths);
  const hasIssue = ISSUE_REVISION.every((p) => shape.some((x) => x.path === p));
  const isIssue = reviewedKind(paths) === "issue";
  return (
    <section className={w.oncePer} aria-labelledby={f("once-head")} data-testid="once-per">
      <h3 id={f("once-head")} className={styles.label}>
        {t("automationWizard.oncePer.title")}
      </h3>
      <p className={styles.hint}>
        {t("automationWizard.oncePer.hint", { max: String(ONCE_PER_MAX) })}
      </p>
      {paths.map((p, i) => (
        <div key={i} className={w.onceRow}>
          <label className="sr-only" htmlFor={f(`once-${i}`)}>
            {t("automationWizard.oncePer.fieldLabel", { n: String(i + 1) })}
          </label>
          <input
            id={f(`once-${i}`)}
            className={`${styles.control} ${styles.mono}`}
            list={f("shape")}
            value={p}
            maxLength={160}
            placeholder={t("automationWizard.oncePer.placeholder")}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => onChange(paths.map((x, j) => (j === i ? e.target.value.trim() : x)))}
            data-testid="once-path"
          />
          <button
            type="button"
            className={styles.ghost}
            aria-label={
              p ? t("automationWizard.oncePer.remove", { name: p }) : t("automationWizard.oncePer.removeField", { n: String(i + 1) })
            }
            onClick={() => onChange(paths.filter((_, j) => j !== i))}
            data-testid="once-remove"
          >
            ×
          </button>
        </div>
      ))}
      <div className={w.actions}>
        <button
          type="button"
          className={styles.ghost}
          disabled={paths.length >= ONCE_PER_MAX}
          onClick={() => onChange([...paths, ""])}
          data-testid="once-add"
        >
          {t("automationWizard.oncePer.add")}
        </button>
        {hasRevision && !isRevision && (
          <button
            type="button"
            className={styles.ghost}
            onClick={() => onChange([...PR_REVISION])}
            data-testid="once-revision"
          >
            {t("automationWizard.oncePer.prRevision")}
          </button>
        )}
        {hasIssue && !hasRevision && !isIssue && (
          <button
            type="button"
            className={styles.ghost}
            onClick={() => onChange([...ISSUE_REVISION])}
            data-testid="once-issue"
          >
            {t("automationWizard.oncePer.issueRevision")}
          </button>
        )}
      </div>
    </section>
  );
}

const VALUE_TYPES: readonly ConditionValueType[] = ["text", "number", "yes_no"];

function valueTypeWord(type: ConditionValueType, t: (id: string) => string): string {
  switch (type) {
    case "text":
      return t("automationWizard.cond.typeText");
    case "number":
      return t("automationWizard.cond.typeNumber");
    case "yes_no":
      return t("automationWizard.cond.typeYesNo");
  }
}

/** One condition on a field of the delivery. Exported for the playbook run's wake-only events. */
export function ConditionRow({
  i,
  c,
  f,
  shape,
  onChange,
  onRemove,
}: {
  i: number;
  c: ConditionDraft;
  f: (name: string) => string;
  shape: ShapeField[];
  onChange: (patch: Partial<ConditionDraft>) => void;
  onRemove: () => void;
}) {
  const t = useT();
  const takes = OP_TAKES[c.op];
  const type = shape.find((s) => s.path === c.path)?.type;
  const n = i + 1;
  const shown = conditionValues(c);
  const setValue = (j: number, patch: Partial<ValueDraft>) =>
    onChange({ values: c.values.map((v, k) => (k === j ? { ...v, ...patch } : v)) });
  const blank = (): ValueDraft => ({ text: "", type: type ? valueTypeOf(type) : "text", unset: true });
  // Typing (or choosing yes/no) sets a value, even to empty; changing its type alone does not.
  const setText = (j: number, text: string) =>
    onChange({ values: c.values.map((v, k) => (k === j ? { text, type: v.type } : v)) });
  return (
    <div className={w.condRow} data-testid="cond-row">
      <div className={styles.field}>
        <label className={styles.label} htmlFor={f(`cond-path-${i}`)}>
          {type
            ? t("automationWizard.cond.fieldTyped", { n: String(n), type })
            : t("automationWizard.cond.field", { n: String(n) })}
        </label>
        <input
          id={f(`cond-path-${i}`)}
          className={`${styles.control} ${styles.mono}`}
          list={f("shape")}
          value={c.path}
          maxLength={160}
          placeholder={t("automationWizard.cond.pathPlaceholder")}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => {
            const path = e.target.value.trim();
            const known = shape.find((s) => s.path === path)?.type;
            // A field the last delivery had reads its values as ITS type.
            onChange(
              known
                ? { path, values: c.values.map((v) => ({ ...v, type: valueTypeOf(known) })) }
                : { path },
            );
          }}
          data-testid="cond-path"
        />
      </div>
      <div className={styles.field}>
        <label className={styles.label} htmlFor={f(`cond-op-${i}`)}>
          {t("automationWizard.cond.operator")}
        </label>
        <select
          id={f(`cond-op-${i}`)}
          className={styles.control}
          value={c.op}
          onChange={(e) => {
            const op = e.target.value as ConditionOp;
            const next = OP_TAKES[op];
            // A list keeps every value; one value keeps the first; none keeps them for a switch back.
            const values = !next ? c.values : c.values.length ? c.values : [blank()];
            onChange({ op, values: next && next !== "list" ? values.slice(0, 1) : values });
          }}
          data-testid="cond-op"
        >
          {(Object.keys(OP_WORDS) as ConditionOp[]).map((op) => (
            <option key={op} value={op}>
              {OP_WORDS[op]}
            </option>
          ))}
        </select>
      </div>
      <button
        type="button"
        className={w.remove}
        aria-label={t("automationWizard.cond.remove", { n: String(n) })}
        onClick={onRemove}
        data-testid="cond-remove"
      >
        ×
      </button>
      {takes && (
        <div className={w.values} role="group" aria-label={
            takes === "list"
              ? t("automationWizard.cond.groupValues", { n: String(n) })
              : t("automationWizard.cond.groupValue", { n: String(n) })
          }
        >
          {shown.map((v, j) => {
            const id = f(`cond-value-${i}-${j}`);
            const label =
              takes === "list" ? t("automationWizard.cond.valueN", { n: String(j + 1) }) : t("automationWizard.cond.value");
            return (
              <div key={j} className={w.valueLine} data-testid="cond-value-row">
                <div className={styles.field}>
                  <label className={styles.label} htmlFor={id}>
                    {label}
                  </label>
                  {v.type === "yes_no" && takes !== "text" ? (
                    <select
                      id={id}
                      className={styles.control}
                      value={v.text}
                      onChange={(e) => setText(j, e.target.value)}
                      data-testid="cond-value"
                    >
                      {v.text !== "yes" && v.text !== "no" && <option value={v.text}>{t("automationWizard.cond.choose")}</option>}
                      <option value="yes">{t("automationWizard.cond.yes")}</option>
                      <option value="no">{t("automationWizard.cond.no")}</option>
                    </select>
                  ) : (
                    <input
                      id={id}
                      className={styles.control}
                      value={v.text}
                      inputMode={v.type === "number" && takes !== "text" ? "decimal" : undefined}
                      autoCapitalize="none"
                      autoCorrect="off"
                      onChange={(e) => setText(j, e.target.value)}
                      data-testid="cond-value"
                    />
                  )}
                </div>
                {takes !== "text" && (
                  <select
                    className={styles.control}
                    value={v.type}
                    aria-label={t("automationWizard.cond.readAs", { label })}
                    onChange={(e) => setValue(j, { type: e.target.value as ConditionValueType })}
                    data-testid="cond-value-type"
                  >
                    {VALUE_TYPES.map((vt) => (
                      <option key={vt} value={vt}>
                        {valueTypeWord(vt, t)}
                      </option>
                    ))}
                  </select>
                )}
                {takes === "list" && (
                  <button
                    type="button"
                    className={w.remove}
                    aria-label={t("automationWizard.cond.removeValue", { j: String(j + 1), n: String(n) })}
                    disabled={c.values.length <= 1}
                    onClick={() => onChange({ values: c.values.filter((_, k) => k !== j) })}
                    data-testid="cond-value-remove"
                  >
                    ×
                  </button>
                )}
              </div>
            );
          })}
          {takes === "list" && (
            <div className={w.actions}>
              <button
                type="button"
                className={styles.ghost}
                disabled={c.values.length >= CHOICES_MAX}
                onClick={() => onChange({ values: [...c.values, blank()] })}
                data-testid="cond-value-add"
              >
                {t("automationWizard.cond.addValue")}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
