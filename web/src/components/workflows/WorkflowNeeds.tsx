/** Why a workflow can't be set up yet (#2604): each missing thing names the one place to fix it.
 *  Nothing was written; "Check again" re-reads. */
import { Link } from "react-router-dom";

import { PLAYBOOKS_PATH, PROJECTS_FOLDERS_PATH } from "../../lib/routes";
import { SETTINGS_PATH } from "../../routes/settingsTabs";
import type { WorkflowNeed } from "../../types/workflows";
import auto from "../automations/automations.module.css";
import styles from "./workflows.module.css";

const FIX: Record<string, { to: string; label: string }> = {
  agents: { to: `${SETTINGS_PATH}/agents`, label: "Open Settings → Agents" },
  project_roots: { to: PROJECTS_FOLDERS_PATH, label: "Choose a projects folder" },
  playbooks: { to: PLAYBOOKS_PATH, label: "Open Library → Playbooks" },
};

export function WorkflowNeeds({ needs }: { needs: WorkflowNeed[] }) {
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
                  {fix.label}
                </Link>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
