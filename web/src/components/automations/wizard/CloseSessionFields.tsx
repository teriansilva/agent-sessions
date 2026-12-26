/** "Close a session" (#2489): whose sessions, and what makes it the same item. */
import { useBrand } from "../../../app/brand";
import { closeSources, defaultMatch, matchFields } from "../../../lib/closeSession";
import { useT } from "../../../lib/i18n/useT";
import type { Automation } from "../../../types/automations";
import type { ShapeField } from "../../../types/webhooks";
import styles from "../automations.module.css";
import type { StepProps } from "./bits";
import w from "./wizard.module.css";

export function CloseSessionFields({
  form,
  update,
  f,
  automations,
  shape,
}: Pick<StepProps, "form" | "update" | "f"> & { automations: Automation[]; shape: ShapeField[] }) {
  const t = useT();
  const brand = useBrand();
  const sources = closeSources(automations);
  const chosen = automations.find((a) => a.id === form.closeFrom) ?? null;
  const usable = chosen !== null && sources.includes(chosen);
  const { fields, problem } = chosen ? matchFields(chosen) : { fields: [], problem: "" };
  const unnarrowed = fields.some((x) => !x.required && !form.closeMatch[x.name]);
  const seen = new Set(shape.map((s) => s.path));
  return (
    <div className={styles.fields} data-testid="close-session-fields">
      <div className={`${styles.field} ${styles.full}`}>
        <label className={styles.label} htmlFor={f("close-from")}>
          {t("automationWizard.close.from")}
        </label>
        <select
          id={f("close-from")}
          className={styles.control}
          value={form.closeFrom}
          onChange={(e) => {
            const next = automations.find((a) => a.id === e.target.value);
            update((x) => ({ ...x, closeFrom: e.target.value, closeMatch: next ? defaultMatch(next) : {} }));
          }}
          aria-describedby={f("close-from-hint")}
          data-testid="close-from"
        >
          <option value="">{t("automationWizard.close.choose")}</option>
          {sources.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
          {form.closeFrom && !usable && (
            <option value={form.closeFrom}>{chosen ? chosen.name : t("automationWizard.close.deletedOption")}</option>
          )}
        </select>
        <p id={f("close-from-hint")} className={styles.hint}>
          {t("automationWizard.close.fromHint", { product: brand.name })}
        </p>
        {!sources.length && (
          <p className={styles.notice} data-testid="close-no-source">
            <strong>{t("automationWizard.close.noSource")}</strong>
            <span>{t("automationWizard.close.noSourceBody")}</span>
          </p>
        )}
        {form.closeFrom && !usable && (
          <p className={`${styles.notice} ${styles.noticeBad}`} role="alert" data-testid="close-source-problem">
            <strong>{chosen ? t("automationWizard.close.unmatchable") : t("automationWizard.close.deleted")}</strong>
            <span>
              {chosen ? t("automationWizard.close.problem", { problem }) : t("automationWizard.close.chooseAnother")}
            </span>
          </p>
        )}
      </div>
      {usable && (
        <fieldset className={`${styles.full} ${w.matchSet}`} data-testid="close-match">
          <legend className={styles.label}>{t("automationWizard.close.sameItem")}</legend>
          <p className={styles.hint}>{t("automationWizard.close.sameItemHint", { name: chosen.name })}</p>
          <datalist id={f("close-shape")}>
            {shape.map((s) => (
              <option key={s.path} value={s.path} />
            ))}
          </datalist>
          {fields.map((x) => {
            const m = form.closeMatch[x.name];
            const id = f(`close-${x.name}`);
            return (
              <div key={x.name} className={w.matchRow} data-testid="close-match-field" data-field={x.name}>
                <label className={styles.check}>
                  <input
                    type="checkbox"
                    checked={!!m}
                    disabled={x.required}
                    onChange={(e) =>
                      update((y) => {
                        const next = { ...y.closeMatch };
                        if (e.target.checked)
                          next[x.name] = { path: x.source.path, type: x.source.type, choices: [...(x.source.choices ?? [])] };
                        else delete next[x.name];
                        return { ...y, closeMatch: next };
                      })
                    }
                  />
                  {x.required ? x.name : t("automationWizard.close.optionalField", { name: x.name })}
                </label>
                {m && (
                  <div className={styles.field}>
                    <input
                      id={id}
                      className={styles.control}
                      aria-label={t("automationWizard.close.fieldPath", { name: x.name })}
                      list={f("close-shape")}
                      value={m.path}
                      onChange={(e) =>
                        update((y) => ({
                          ...y,
                          closeMatch: { ...y.closeMatch, [x.name]: { ...y.closeMatch[x.name], path: e.target.value } },
                        }))
                      }
                    />
                    {shape.length > 0 && m.path && !seen.has(m.path) && (
                      <p className={styles.hint}>{t("automationWizard.close.unseen")}</p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {fields.some((x) => !x.required && form.closeMatch[x.name]) && (
            <p className={styles.hint} data-testid="close-narrowed">
              {t("automationWizard.close.narrowed")}
            </p>
          )}
          {unnarrowed && (
            <p className={styles.hint} data-testid="close-unnarrowed">
              {t("automationWizard.close.unnarrowed")}
            </p>
          )}
        </fieldset>
      )}
      <p className={`${styles.notice} ${styles.full}`} data-testid="close-what">
        <strong>{t("automationWizard.close.what")}</strong>
        <span>{t("automationWizard.close.whatBody")}</span>
      </p>
    </div>
  );
}
