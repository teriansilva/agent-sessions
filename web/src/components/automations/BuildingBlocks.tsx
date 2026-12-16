/** The building blocks of ONE automation (#2653): the ordinary objects its settings name, each
 *  linked to the page where it is edited.
 *
 *  The server derives the list on every read (`automation_blocks.blocks_of`), so it is shown for an
 *  automation you built by hand exactly as for one the workflow gallery set up. `made_from` only
 *  adds the line that says where it came from. Nothing here edits a block: the link is the editor. */
import { Link } from "react-router-dom";

import { WORKFLOWS_PATH } from "../../lib/routes";
import { blockPath, madeFromWords } from "../../lib/automationBlocks";
import type { AutomationBlock, AutomationMadeFrom } from "../../types/automations";
import styles from "./automations.module.css";

const KIND_WORDS: Record<AutomationBlock["kind"], string> = {
  template: "Prompt template",
  specialist: "Specialist",
  skill: "Skill",
  playbook: "Playbook",
  webhook: "Webhook",
  project: "Project",
  folder: "Folder",
};

export function BuildingBlocks({
  blocks,
  madeFrom,
}: {
  blocks: AutomationBlock[];
  madeFrom?: AutomationMadeFrom | null;
}) {
  if (!blocks.length && !madeFrom) return null;
  return (
    <section className={styles.panel} aria-labelledby="blocks-title" data-testid="automation-blocks">
      <h2 id="blocks-title" className={styles.panelTitle}>
        Building blocks
      </h2>
      {madeFrom && (
        <p className={styles.madeFrom} data-testid="automation-made-from">
          Made from {madeFromWords(madeFrom)}.{" "}
          <Link className={styles.link} to={WORKFLOWS_PATH}>
            Workflow gallery
          </Link>
        </p>
      )}
      {blocks.length > 0 && (
        <ul className={styles.blocks}>
          {blocks.map((b, i) => {
            const to = b.missing ? null : blockPath(b);
            const word = KIND_WORDS[b.kind] ?? b.kind;
            return (
              // Two specialists of a team can bring the same skill: the position keeps keys apart.
              <li key={`${b.kind}:${b.id}:${i}`} className={styles.block} data-testid="automation-block" data-kind={b.kind}>
                <span className={styles.blockKind}>{word}</span>
                <span className={styles.blockName}>
                  {b.name}
                  {b.detail && <span className={styles.blockDetail}>{b.detail}</span>}
                  {b.missing && <span className={styles.blockGone}>It can’t be read or no longer exists.</span>}
                </span>
                {to && (
                  <Link className={styles.ghost} to={to} aria-label={`Open ${word.toLowerCase()} ${b.name}`}>
                    Open
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className={`${styles.hint} ${styles.more}`}>
        Each block is changed in its own place. The schedule, the values and the limits are under Edit.
      </p>
    </section>
  );
}
