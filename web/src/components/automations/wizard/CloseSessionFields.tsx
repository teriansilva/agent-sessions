/** "Close a session" (#2489): whose sessions, and what makes it the same item. */
import { closeSources, defaultMatch, matchFields } from "../../../lib/closeSession";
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
          Sessions started by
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
          <option value="">Choose an automation…</option>
          {sources.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
            </option>
          ))}
          {form.closeFrom && !usable && (
            <option value={form.closeFrom}>{chosen ? chosen.name : "an automation that was deleted"}</option>
          )}
        </select>
        <p id={f("close-from-hint")} className={styles.hint}>
          Only sessions this automation started on this BattleLab are ever closed. Never one you or anyone else
          opened, and never one named by the delivery.
        </p>
        {!sources.length && (
          <p className={styles.notice} data-testid="close-no-source">
            <strong>No automation qualifies yet</strong>
            <span>
              It must start a session from a webhook, run once per something (like a repository and a pull request
              number), and take those values into its first message.
            </span>
          </p>
        )}
        {form.closeFrom && !usable && (
          <p className={`${styles.notice} ${styles.noticeBad}`} role="alert" data-testid="close-source-problem">
            <strong>{chosen ? "Its sessions can’t be matched" : "That automation was deleted"}</strong>
            <span>{chosen ? `${problem}. Choose another one.` : "Choose another one."}</span>
          </p>
        )}
      </div>
      {usable && (
        <fieldset className={`${styles.full} ${w.matchSet}`} data-testid="close-match">
          <legend className={styles.label}>For the same item</legend>
          <p className={styles.hint}>
            What “{chosen.name}” runs once per, and where the same value is in this delivery. All must be equal.
          </p>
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
                  {x.name}
                  {x.required ? "" : " (match the one this event names)"}
                </label>
                {m && (
                  <div className={styles.field}>
                    <input
                      id={id}
                      className={styles.control}
                      aria-label={`${x.name} in this delivery`}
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
                      <p className={styles.hint}>No delivery of this webhook has had this field yet.</p>
                    )}
                  </div>
                )}
              </div>
            );
          })}
          {fields.some((x) => !x.required && form.closeMatch[x.name]) && (
            <p className={styles.hint} data-testid="close-narrowed">
              An event names the revision that is current when it is sent. That is not proof of which one was reviewed.
            </p>
          )}
          {unnarrowed && (
            <p className={styles.hint} data-testid="close-unnarrowed">
              Without it, a finished session for a newer revision of the same item is closed too.
            </p>
          )}
        </fieldset>
      )}
      <p className={`${styles.notice} ${styles.full}`} data-testid="close-what">
        <strong>What closing does</strong>
        <span>
          A finished session is archived, its transcript kept, and a process it left running is stopped. One whose
          turn still runs is waited for up to 2 minutes. A longer turn, work its agent reports, a request, or a
          message someone sent keeps it open, and the run says why. No matching session is not a failure.
        </span>
      </p>
    </div>
  );
}
