/** Project → General → What HQ sends here (#2728, epic #2494 P2).
 *
 *  The Commander's own description of what this project takes, which HQ reads when work arrives
 *  without a project named, and the topics HQ learned from their answers to its routing question,
 *  each with Forget. Only the Commander writes either: the server refuses both from HQ. */
import { useState } from "react";
import { Field } from "../../components/hud/Controls";
import { Callsign, Panel } from "../../components/hud/Panel";
import action from "../../components/ui/actionButton.module.css";
import { api, ApiError } from "../../lib/api";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { ProjectEntity } from "../../types/api";
import styles from "./projects.module.css";

/** The server's bound (`projects.HANDLES_MAX`). */
export const HANDLES_MAX = 500;

const DAY = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short" });

export function ProjectRouting({
  entity,
  onChanged,
}: {
  entity: Pick<ProjectEntity, "id" | "name" | "handles" | "learned">;
  onChanged: () => Promise<unknown>;
}) {
  const t = useT();
  const saved = entity.handles ?? "";
  const learned = entity.learned ?? [];
  const [text, setText] = useState(saved);
  const [synced, setSynced] = useState(saved);
  if (saved !== synced) {
    setSynced(saved);
    setText(saved);
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<Said | null>(null);
  const dirty = text.trim() !== saved;
  const run = async (body: { handles?: string; forget_learned?: string }, fallback: Said) => {
    setBusy(true);
    setError(null);
    try {
      await api.patchProject(entity.id, body);
      await onChanged();
    } catch (e) {
      setError(e instanceof ApiError && e.message ? e.message : fallback);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel tone="quiet" className={styles.panel} aria-labelledby="routing-h" data-testid="project-routing">
      <Callsign as="h2" id="routing-h" title={t("projects.routing.title")} />
      <p className={styles.text}>{t("projects.routing.body")}</p>
      <form
        className={styles.fieldBlock}
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty) void run({ handles: text }, keep("projects.routing.saveFailed"));
        }}
      >
        <Field
          as="textarea"
          label={t("projects.routing.handles")}
          rows={4}
          maxLength={HANDLES_MAX}
          value={text}
          disabled={busy}
          placeholder={t("projects.routing.placeholder")}
          onChange={(e) => setText(e.target.value)}
          data-testid="project-handles"
        />
        <div className={styles.routingActs}>
          <span className={styles.count} aria-live="polite">
            {text.length} / {HANDLES_MAX}
          </span>
          <button type="submit" className={action.ghost} disabled={busy || !dirty}>
            {t("projects.routing.save")}
          </button>
        </div>
      </form>
      {error && (
        <p className="nj-error" role="alert" data-testid="project-routing-error">
          {said(t, error)}
        </p>
      )}
      <div className={styles.sep} />
      <h3 className={styles.subhead}>{t("projects.routing.learned")}</h3>
      {learned.length === 0 ? (
        <div className={styles.learnedEmpty} data-testid="project-learned-empty">
          <p className={styles.setTitle}>{t("projects.routing.emptyTitle")}</p>
          <p className={styles.text}>{t("projects.routing.emptyBody")}</p>
        </div>
      ) : (
        <>
          <ul className={styles.learned} aria-label={t("projects.routing.topics", { name: entity.name })}>
            {learned.map((l) => (
              <li key={l.id}>
                <b>{l.about}</b>
                <span>
                  {l.at
                    ? t("projects.routing.pickedOn", { when: DAY.format(new Date(l.at * 1000)) })
                    : t("projects.routing.picked")}
                </span>
                <button
                  type="button"
                  className={action.ghost}
                  disabled={busy}
                  aria-label={t("projects.routing.forgetLabel", { about: l.about })}
                  onClick={() => void run({ forget_learned: l.id }, keep("projects.routing.forgetFailed"))}
                >
                  {t("projects.routing.forget")}
                </button>
              </li>
            ))}
          </ul>
          <p className={styles.text}>{t("projects.routing.learnedBody")}</p>
        </>
      )}
    </Panel>
  );
}
