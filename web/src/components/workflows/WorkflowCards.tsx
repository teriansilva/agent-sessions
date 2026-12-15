/** The workflows to add, one card each (#2604). ONE list for every place that offers them: the
 *  Workflows page links each card to its setup page; first-run setup (#2624) passes `onPick` and
 *  shows the setup form in place. A card that still needs something says so and stays pickable:
 *  what it opens names the missing thing. */
import { Link } from "react-router-dom";

import { workflowSetupPath } from "../../lib/routes";
import type { WorkflowDefinition } from "../../types/workflows";
import auto from "../automations/automations.module.css";
import styles from "./workflows.module.css";

export function WorkflowCards({
  definitions,
  onPick,
}: {
  definitions: WorkflowDefinition[];
  onPick?: (d: WorkflowDefinition) => void;
}) {
  return (
    <ul className={styles.cards} aria-label="Workflows to add">
      {definitions.map((d) => {
        const ready = !(d.needs && d.needs.length);
        // Inside a button only phrasing content is valid, so the picking card uses spans.
        const Title = onPick ? "span" : "h2";
        const Text = onPick ? "span" : "p";
        const body = (
          <>
            <Title className={styles.cardTitle}>{d.title}</Title>
            <Text className={styles.cardText}>{d.summary}</Text>
            <span className={styles.cardMeta}>
              <span className={styles.tag}>{d.runs_as === "mission" ? "Mission" : "Session"}</span>
              <span
                className={ready ? auto.wordUp : auto.wordDegraded}
                data-testid="workflow-card-ready"
              >
                {ready ? "Ready to set up" : "Needs setup first"}
              </span>
            </span>
          </>
        );
        return (
          <li key={d.id}>
            {onPick ? (
              <button
                type="button"
                className={`${styles.card} ${styles.cardButton}`}
                onClick={() => onPick(d)}
                data-testid="workflow-card"
                data-id={d.id}
              >
                {body}
              </button>
            ) : (
              <Link
                className={styles.card}
                to={workflowSetupPath(d.id)}
                data-testid="workflow-card"
                data-id={d.id}
              >
                {body}
              </Link>
            )}
          </li>
        );
      })}
    </ul>
  );
}
