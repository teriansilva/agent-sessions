/** A workflow's questions as form fields (#2604): text, lines, one choice, or a schedule. A schedule
 *  is three plain controls (how often, which day, what time), never a cron line. */
import { useId } from "react";

import { DAYS, formatSchedule, parseSchedule } from "../../lib/workflows";
import type { WorkflowQuestion } from "../../types/workflows";
import auto from "../automations/automations.module.css";
import styles from "./workflows.module.css";

function ScheduleField({
  q,
  value,
  onChange,
  disabled,
}: {
  q: WorkflowQuestion;
  value: string;
  onChange: (v: string) => void;
  disabled: boolean;
}) {
  const id = useId();
  const p = parseSchedule(value);
  return (
    <fieldset className={auto.field} style={{ border: 0, margin: 0, padding: 0 }}>
      <legend className={styles.q} style={{ marginBottom: 5 }}>
        {q.label}
      </legend>
      <div className={styles.schedule}>
        <select
          className={auto.control}
          aria-label="How often"
          data-testid={`wf-q-${q.name}-every`}
          value={p.every}
          disabled={disabled}
          onChange={(e) =>
            onChange(formatSchedule({ ...p, every: e.target.value as typeof p.every }))
          }
        >
          <option value="hourly">Every hour</option>
          <option value="daily">Every day</option>
          <option value="weekly">Every week</option>
        </select>
        {p.every === "weekly" && (
          <select
            className={auto.control}
            aria-label="Day of the week"
            data-testid={`wf-q-${q.name}-day`}
            value={p.day}
            disabled={disabled}
            onChange={(e) => onChange(formatSchedule({ ...p, day: e.target.value }))}
          >
            {DAYS.map(([d, name]) => (
              <option key={d} value={d}>
                {name}
              </option>
            ))}
          </select>
        )}
        {p.every !== "hourly" && (
          <input
            id={id}
            className={auto.control}
            type="time"
            aria-label="Time of day"
            data-testid={`wf-q-${q.name}-time`}
            value={p.time}
            disabled={disabled}
            onChange={(e) => e.target.value && onChange(formatSchedule({ ...p, time: e.target.value }))}
          />
        )}
      </div>
    </fieldset>
  );
}

export function WorkflowFields({
  questions,
  values,
  onChange,
  disabled = false,
  kept = false,
}: {
  questions: WorkflowQuestion[];
  values: Record<string, string>;
  onChange: (name: string, value: string) => void;
  disabled?: boolean;
  /** Say under each question where its answer is kept after setup (#2653): the answers are the
   *  automation's own values and schedule, changed there afterwards. */
  kept?: boolean;
}) {
  const base = useId();
  return (
    <>
      {questions.map((q) => {
        const value = values[q.name] ?? "";
        const set = (v: string) => onChange(q.name, v);
        if (q.type === "schedule")
          return (
            <div key={q.name}>
              <ScheduleField q={q} value={value} onChange={set} disabled={disabled} />
              {kept && (
                <p className={styles.kept} data-testid={`wf-kept-${q.name}`}>
                  Kept as the automation’s schedule.
                </p>
              )}
            </div>
          );
        const id = `${base}-${q.name}`;
        const hint = q.hint ?? (q.required ? "" : "Optional.");
        return (
          <div key={q.name} className={auto.field}>
            <label className={styles.q} htmlFor={id}>
              {q.label}
            </label>
            {q.type === "choice" ? (
              <select
                id={id}
                className={auto.control}
                data-testid={`wf-q-${q.name}`}
                value={value}
                disabled={disabled}
                onChange={(e) => set(e.target.value)}
              >
                {(q.choices ?? []).map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </select>
            ) : q.type === "lines" ? (
              <textarea
                id={id}
                className={auto.control}
                data-testid={`wf-q-${q.name}`}
                value={value}
                rows={4}
                disabled={disabled}
                aria-describedby={hint ? `${id}-hint` : undefined}
                onChange={(e) => set(e.target.value)}
              />
            ) : (
              <input
                id={id}
                className={auto.control}
                type="text"
                data-testid={`wf-q-${q.name}`}
                value={value}
                disabled={disabled}
                aria-describedby={hint ? `${id}-hint` : undefined}
                onChange={(e) => set(e.target.value)}
              />
            )}
            {hint && (
              <p id={`${id}-hint`} className={auto.hint}>
                {hint}
              </p>
            )}
            {kept && (
              <p className={styles.kept} data-testid={`wf-kept-${q.name}`}>
                Kept on the automation, as the value of the template variable{" "}
                <code className={auto.mono}>{q.name}</code>.
              </p>
            )}
          </div>
        );
      })}
    </>
  );
}
