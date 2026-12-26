/** The workflows to add, one card each (#2604). ONE list for every place that offers them: the
 *  Workflows page links each card to its setup page; first-run setup (#2624) passes `onPick` and
 *  shows the setup form in place. A card that still needs something says so and stays pickable:
 *  what it opens names the missing thing.
 *
 *  Every card names the building blocks it sets up (#2653): a workflow is those blocks and
 *  nothing else, and afterwards each is changed in its own editor. */
import { Link } from "react-router-dom";

import { useT } from "../../lib/i18n/useT";
import { workflowSetupPath } from "../../lib/routes";
import type { WorkflowDefinition } from "../../types/workflows";
import auto from "../automations/automations.module.css";
import { inUseWords, setsUpWords } from "../../lib/workflows";
import { WorkflowBlocks } from "./WorkflowBlocks";
import styles from "./workflows.module.css";

export function WorkflowCards({
  definitions,
  onPick,
}: {
  definitions: WorkflowDefinition[];
  onPick?: (d: WorkflowDefinition) => void;
}) {
  const t = useT();
  return (
    <ul className={styles.cards} aria-label={t("workflows.cards.label")}>
      {definitions.map((d) => {
        const ready = !(d.needs && d.needs.length);
        // Inside a button only phrasing content is valid, so the picking card uses spans.
        const Title = onPick ? "span" : "h2";
        const Text = onPick ? "span" : "p";
        const body = (
          <>
            <Title className={styles.cardTitle}>{d.title}</Title>
            <Text className={styles.cardText}>{d.summary}</Text>
            {d.blocks && d.blocks.length > 0 && (
              <>
                <span className={styles.cardCount} data-testid="workflow-card-sets-up">
                  {setsUpWords(d.blocks, !!d.mission)}
                </span>
                <WorkflowBlocks blocks={d.blocks} label={t("workflows.cards.setsUpLabel", { title: d.title })} />
              </>
            )}
            {d.note && <span className={styles.cardNote}>{d.note}</span>}
            {inUseWords(d.in_use) && (
              <span className={styles.cardCount} data-testid="workflow-card-in-use">
                {inUseWords(d.in_use)}
              </span>
            )}
            <span className={styles.cardMeta}>
              <span className={styles.tag}>{d.runs_as === "mission" ? t("workflows.cards.mission") : t("workflows.cards.session")}</span>
              <span
                className={ready ? auto.wordUp : auto.wordDegraded}
                data-testid="workflow-card-ready"
              >
                {ready ? t("workflows.cards.ready") : t("workflows.cards.needsSetup")}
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
