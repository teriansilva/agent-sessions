import { useT } from "../../lib/i18n/useT";
import styles from "./automations.module.css";

/** Whether the agents of the missions an automation starts skip permission prompts (#3022). Its own
 *  approved choice: the default for new sessions and missions does not reach them. */
export function MissionBypass({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  const t = useT();
  return (
    <div className={`${styles.field} ${styles.full}`}>
      <label className={styles.check}>
        <input
          type="checkbox"
          checked={checked}
          onChange={(e) => onChange(e.target.checked)}
          data-testid="mission-bypass"
        />
        {t("automationWizard.action.bypassMission")}
      </label>
      {checked ? (
        <p className={`${styles.notice} ${styles.noticeWarn}`} role="status">
          <strong>{t("automationWizard.action.bypassWarn")}</strong>
          <span>{t("automationWizard.action.bypassMissionWarn")}</span>
        </p>
      ) : (
        <p className={styles.hint}>{t("automationWizard.action.bypassMissionHint")}</p>
      )}
    </div>
  );
}
