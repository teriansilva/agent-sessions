import { useId, useRef, useState } from "react";
import { useT } from "../../lib/i18n/useT";
import { MAX_SESSION_SKILLS, type SkillChoice } from "../../lib/sessionSkills";
import button from "../ui/actionButton.module.css";
import styles from "./SkillsField.module.css";

/** The Library skills a new session gets (#2849). `blocked`: why this launch takes none; the
 *  choice is kept and shown, and the form doesn't send it. */
export function SkillsField({
  skills,
  chosen,
  onChange,
  blocked,
}: {
  skills: readonly SkillChoice[];
  chosen: readonly string[];
  onChange: (ids: string[]) => void;
  blocked: string | null;
}) {
  const t = useT();
  const listId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const toggle = useRef<HTMLButtonElement>(null);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = skills.filter((s) => {
    const text = `${s.id} ${s.about}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
  const full = chosen.length >= MAX_SESSION_SKILLS;
  const remove = (id: string) => onChange(chosen.filter((x) => x !== id));
  if (blocked)
    return (
      <p className={styles.note} data-testid="session-skills-blocked">
        {blocked}
      </p>
    );
  return (
    <div className={styles.field} data-testid="session-skills">
      <p className={styles.note}>{t("newSession.skills.hint")}</p>
      {chosen.length > 0 && (
        <ul className={styles.chips} aria-label={t("newSession.skills.chosen")}>
          {chosen.map((id) => (
            <li key={id} className={styles.chip}>
              <span>{id}</span>
              <button
                type="button"
                aria-label={t("newSession.skills.remove", { id })}
                onClick={() => {
                  remove(id);
                  toggle.current?.focus();
                }}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
      {open && (
        <div id={listId} className={styles.picker}>
          <input
            type="search"
            className={styles.search}
            aria-label={t("newSession.skills.search")}
            placeholder={t("newSession.skills.search")}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.preventDefault(); // never the form's own submit
            }}
          />
          <p className={styles.note} role="status">
            {t("newSession.skills.count", { n: String(chosen.length), max: String(MAX_SESSION_SKILLS) })}
          </p>
          <ul className={styles.options}>
            {shown.map((s) => {
              const on = chosen.includes(s.id);
              return (
                <li key={s.id}>
                  <label className={styles.option}>
                    <input
                      type="checkbox"
                      checked={on}
                      disabled={!on && full}
                      onChange={() => (on ? remove(s.id) : onChange([...chosen, s.id]))}
                    />
                    <span className={styles.text}>
                      <span className={styles.name}>{s.id}</span>
                      {s.about && <span className={styles.about}>{s.about}</span>}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
          {shown.length === 0 && <p className={styles.note}>{t("newSession.skills.noMatch")}</p>}
        </div>
      )}
      <button
        ref={toggle}
        type="button"
        className={button.ghost}
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen(!open)}
      >
        {open ? t("newSession.skills.done") : t("newSession.skills.add")}
      </button>
    </div>
  );
}
