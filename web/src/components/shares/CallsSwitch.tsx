import { Switch } from "../hud/Controls";
import styles from "./Shares.module.css";

/** What a visitor's call costs the owner (#2518 P3): said wherever the switch is. */
export const CALLS_COST =
  "A call uses your speech-to-text, text-to-speech and the session's AI. Up to 15 minutes per call, 60 minutes a day, one call at a time.";

/** "Allow calls" on a send link (#2518 P3): off unless the owner turns it on. */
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
  return (
    <div className={styles.calls}>
      <div className={styles.callsHead}>
        <span className={styles.callsLabel}>Allow calls</span>
        <Switch checked={checked} onChange={onChange} label="Allow calls" disabled={disabled} testId={testId} />
      </div>
      <p className={styles.help}>{CALLS_COST}</p>
    </div>
  );
}
