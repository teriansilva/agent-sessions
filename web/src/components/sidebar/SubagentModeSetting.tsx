import { t } from "../../lib/i18n/runtime";
import { useT } from "../../lib/i18n/useT";
import styles from "../../routes/Settings.module.css";
import { useSubagentMode, type SubagentMode } from "./subagentMode";

const OPTIONS: { id: SubagentMode; label: string; description: string }[] = [
  {
    id: "nested",
    get label() {
      return t("sidebar.subagentMode.nested");
    },
    get description() {
      return t("sidebar.subagentMode.nestedDesc");
    },
  },
  {
    id: "hidden",
    get label() {
      return t("sidebar.subagentMode.hidden");
    },
    get description() {
      return t("sidebar.subagentMode.hiddenDesc");
    },
  },
];

/** Settings → Appearance → Interface → Subagent sessions (#2325): how the sidebar shows sessions
 *  another session started, on THIS device. Rarely changed, so it lives here rather than as a
 *  sidebar control. `nested` is the default; neither choice changes what search or filters match. */
export function SubagentModeSetting() {
  const t = useT();
  const [mode, setMode] = useSubagentMode();
  return (
    <>
      <h3 className={styles.subhead} id="subagent-sessions">
        {t("sidebar.subagentMode.heading")}
      </h3>
      <p className={styles.hint}>
        {t("sidebar.subagentMode.hint")}
      </p>
      <div
        className={styles.themes}
        role="radiogroup"
        aria-labelledby="subagent-sessions"
        data-testid="subagent-mode-setting"
      >
        {OPTIONS.map((o) => (
          <button
            key={o.id}
            type="button"
            role="radio"
            aria-checked={mode === o.id}
            className={
              mode === o.id ? `${styles.themeCard} ${styles.active}` : styles.themeCard
            }
            onClick={() => setMode(o.id)}
          >
            <span className={styles.themeName}>{o.label}</span>
            <span className={styles.themeDesc}>{o.description}</span>
          </button>
        ))}
      </div>
    </>
  );
}
