/** The building blocks of a gallery item (#2653). A workflow is nothing more than these: an
 *  automation, a prompt template, and a specialist with its skill where one fits. On a card the
 *  list says what the item is made of; in the setup form it says what this one confirmation
 *  creates or uses (`new`), and where each block is opened afterwards.
 *
 *  Only phrasing elements: a card is one link or one button, and the list sits inside it. */
import { useT } from "../../lib/i18n/useT";
import { blockPlace, blockWord } from "../../lib/workflows";
import type { WorkflowBlock } from "../../types/workflows";
import styles from "./workflows.module.css";

export function WorkflowBlocks({
  blocks,
  places = false,
  label,
}: {
  blocks: WorkflowBlock[];
  /** The setup form: say per block whether it is new and where it is opened afterwards. */
  places?: boolean;
  label: string;
}) {
  const t = useT();
  return (
    <span className={styles.wfBlocks} role="list" aria-label={label} data-testid="workflow-blocks">
      {blocks.map((b, i) => (
        <span key={`${b.kind}-${b.id ?? b.name}-${i}`} className={styles.wfBlock} role="listitem" data-kind={b.kind}>
          <span className={styles.wfBlockKind}>{blockWord(b.kind)}</span>
          <span className={styles.wfBlockName}>{b.name}</span>
          <span className={styles.wfBlockDetail}>{b.detail}</span>
          {places && (
            <span className={styles.wfBlockPlace} data-testid="workflow-block-place">
              {b.new === false ? t("workflows.blocks.yours") : t("workflows.blocks.new")} · {blockPlace(b.kind)}
            </span>
          )}
        </span>
      ))}
    </span>
  );
}
