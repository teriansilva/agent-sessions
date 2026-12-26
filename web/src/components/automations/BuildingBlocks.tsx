/** The building blocks of ONE automation (#2653): the ordinary objects its settings name, each
 *  linked to the page where it is edited.
 *
 *  The server derives the list on every read (`automation_blocks.blocks_of`), so it is shown for an
 *  automation you built by hand exactly as for one the workflow gallery set up. `made_from` only
 *  adds the line that says where it came from. Nothing here edits a block: the link is the editor. */
import { Link } from "react-router-dom";

import { WORKFLOWS_PATH } from "../../lib/routes";
import { blockPath, madeFromWords } from "../../lib/automationBlocks";
import { useT } from "../../lib/i18n/useT";
import type { AutomationBlock, AutomationMadeFrom } from "../../types/automations";
import styles from "./automations.module.css";

type T = (id: string, values?: Record<string, unknown>) => string;

/** Each kind's word and its link's label (the label names the block). */
const KINDS: Record<AutomationBlock["kind"], { word: (t: T) => string; open: (t: T, name: string) => string }> = {
  template: {
    word: (t) => t("automations.blocks.kind.template"),
    open: (t, name) => t("automations.blocks.open.template", { name }),
  },
  specialist: {
    word: (t) => t("automations.blocks.kind.specialist"),
    open: (t, name) => t("automations.blocks.open.specialist", { name }),
  },
  skill: { word: (t) => t("automations.blocks.kind.skill"), open: (t, name) => t("automations.blocks.open.skill", { name }) },
  playbook: {
    word: (t) => t("automations.blocks.kind.playbook"),
    open: (t, name) => t("automations.blocks.open.playbook", { name }),
  },
  webhook: {
    word: (t) => t("automations.blocks.kind.webhook"),
    open: (t, name) => t("automations.blocks.open.webhook", { name }),
  },
  project: {
    word: (t) => t("automations.blocks.kind.project"),
    open: (t, name) => t("automations.blocks.open.project", { name }),
  },
  folder: { word: (t) => t("automations.blocks.kind.folder"), open: (t, name) => t("automations.blocks.open.folder", { name }) },
};

export function BuildingBlocks({
  blocks,
  madeFrom,
}: {
  blocks: AutomationBlock[];
  madeFrom?: AutomationMadeFrom | null;
}) {
  const t = useT();
  if (!blocks.length && !madeFrom) return null;
  return (
    <section className={styles.panel} aria-labelledby="blocks-title" data-testid="automation-blocks">
      <h2 id="blocks-title" className={styles.panelTitle}>
        {t("automations.blocks.title")}
      </h2>
      {madeFrom && (
        <p className={styles.madeFrom} data-testid="automation-made-from">
          {t("automations.blocks.madeFrom", { what: madeFromWords(madeFrom) })}{" "}
          <Link className={styles.link} to={WORKFLOWS_PATH}>
            {t("automations.blocks.gallery")}
          </Link>
        </p>
      )}
      {blocks.length > 0 && (
        <ul className={styles.blocks}>
          {blocks.map((b, i) => {
            const to = b.missing ? null : blockPath(b);
            const kind = Object.prototype.hasOwnProperty.call(KINDS, b.kind) ? KINDS[b.kind] : null;
            const word = kind ? kind.word(t) : b.kind;
            const openLabel = kind
              ? kind.open(t, b.name)
              : t("automations.blocks.openOther", { kind: b.kind.toLowerCase(), name: b.name });
            return (
              // Two specialists of a team can bring the same skill: the position keeps keys apart.
              <li key={`${b.kind}:${b.id}:${i}`} className={styles.block} data-testid="automation-block" data-kind={b.kind}>
                <span className={styles.blockKind}>{word}</span>
                <span className={styles.blockName}>
                  {b.name}
                  {b.detail && <span className={styles.blockDetail}>{b.detail}</span>}
                  {b.missing && <span className={styles.blockGone}>{t("automations.blocks.missing")}</span>}
                </span>
                {to && (
                  <Link className={styles.ghost} to={to} aria-label={openLabel}>
                    {t("automations.blocks.openButton")}
                  </Link>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <p className={`${styles.hint} ${styles.more}`}>
        {t("automations.blocks.hint")}
      </p>
    </section>
  );
}
