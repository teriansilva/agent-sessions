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
  const saved = entity.handles ?? "";
  const learned = entity.learned ?? [];
  const [text, setText] = useState(saved);
  const [synced, setSynced] = useState(saved);
  if (saved !== synced) {
    setSynced(saved);
    setText(saved);
  }
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const dirty = text.trim() !== saved;
  const run = async (body: { handles?: string; forget_learned?: string }, fallback: string) => {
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
      <Callsign as="h2" id="routing-h" title="What HQ sends here" />
      <p className={styles.text}>
        HQ reads this when you send it something without naming a project. Write it as you would tell a
        person.
      </p>
      <form
        className={styles.fieldBlock}
        onSubmit={(e) => {
          e.preventDefault();
          if (dirty) void run({ handles: text }, "Couldn’t save what HQ sends here.");
        }}
      >
        <Field
          as="textarea"
          label="What this project handles"
          rows={4}
          maxLength={HANDLES_MAX}
          value={text}
          disabled={busy}
          placeholder="For example: receipts, bank exports and letters for the rental house"
          onChange={(e) => setText(e.target.value)}
          data-testid="project-handles"
        />
        <div className={styles.routingActs}>
          <span className={styles.count} aria-live="polite">
            {text.length} / {HANDLES_MAX}
          </span>
          <button type="submit" className={action.ghost} disabled={busy || !dirty}>
            Save
          </button>
        </div>
      </form>
      {error && (
        <p className="nj-error" role="alert" data-testid="project-routing-error">
          {error}
        </p>
      )}
      <div className={styles.sep} />
      <h3 className={styles.subhead}>Learned from your answers</h3>
      {learned.length === 0 ? (
        <div className={styles.learnedEmpty} data-testid="project-learned-empty">
          <p className={styles.setTitle}>Nothing learned yet</p>
          <p className={styles.text}>
            When HQ can’t tell where something goes, it asks you once. If your answer names this
            project, HQ remembers it here.
          </p>
        </div>
      ) : (
        <>
          <ul className={styles.learned} aria-label={`Topics HQ sends to ${entity.name}`}>
            {learned.map((l) => (
              <li key={l.id}>
                <b>{l.about}</b>
                <span>{l.at ? `${DAY.format(new Date(l.at * 1000))} · ` : ""}you picked this project on HQ’s question</span>
                <button
                  type="button"
                  className={action.ghost}
                  disabled={busy}
                  aria-label={`Forget ${l.about}`}
                  onClick={() => void run({ forget_learned: l.id }, "Couldn’t forget that topic.")}
                >
                  Forget
                </button>
              </li>
            ))}
          </ul>
          <p className={styles.text}>
            HQ sends similar items here without asking. Forget one and HQ asks you again next time.
          </p>
        </>
      )}
    </Panel>
  );
}
