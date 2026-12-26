/** Why a workflow can't be set up yet (#2604): each missing thing names the one place to fix it.
 *  Nothing was written; "Check again" re-reads. */
import { Link } from "react-router-dom";

import { useT } from "../../lib/i18n/useT";
import { PLAYBOOKS_PATH, PROJECTS_FOLDERS_PATH } from "../../lib/routes";
import { SETTINGS_PATH } from "../../routes/settingsTabs";
import type { WorkflowNeed } from "../../types/workflows";
import auto from "../automations/automations.module.css";
import styles from "./workflows.module.css";

/** Each fix's link and its words' catalog id. */
const FIX: Record<string, { to: string; label: string }> = {
  agents: { to: `${SETTINGS_PATH}/agents`, label: "workflows.needs.agents" },
  project_roots: { to: PROJECTS_FOLDERS_PATH, label: "workflows.needs.projectRoots" },
  playbooks: { to: PLAYBOOKS_PATH, label: "workflows.needs.playbooks" },
};

export function WorkflowNeeds({ needs }: { needs: WorkflowNeed[] }) {
  const t = useT();
  return (
    <div className={styles.needs} data-testid="workflow-needs">
      {needs.map((n) => {
        const fix = FIX[n.fix];
        return (
          <div key={n.code} className={`${auto.notice} ${auto.noticeWarn}`} data-need={n.code}>
            <strong>{n.title}</strong>
            <span>{n.detail}</span>
            {fix && (
              <div className={auto.noticeRow}>
                <Link className={auto.ghost} to={fix.to}>
                  {t(fix.label)}
                </Link>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
