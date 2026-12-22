import { useT } from "../../lib/i18n/useT";
import { Switch } from "../hud/Controls";
import styles from "./Shares.module.css";

/** "Allow calls" on a send link (#2518 P3): off unless the owner turns it on. What a visitor's
 *  call costs the owner (`sharing.calls.cost`) is said wherever the switch is. */
export function CallsSwitch({
  checked,
  onChange,
  disabled,
  testId,
}: {
  checked: boolean;
  onChange: (on: boolean) => void;
  disabled?: boolean;
  testId?: string;
}) {
  const t = useT();
  return (
    <div className={styles.calls}>
      <div className={styles.callsHead}>
        <span className={styles.callsLabel}>{t("sharing.calls.allow")}</span>
        <Switch checked={checked} onChange={onChange} label={t("sharing.calls.allow")} disabled={disabled} testId={testId} />
      </div>
      <p className={styles.help}>{t("sharing.calls.cost")}</p>
    </div>
  );
}
