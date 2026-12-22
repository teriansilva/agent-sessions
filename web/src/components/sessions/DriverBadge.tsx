import type { SessionDriver } from "../../types/api";
import styles from "./DriverBadge.module.css";
import { driverLabel } from "./driverLabel";
import { useT } from "../../lib/i18n/useT";

type T = ReturnType<typeof useT>;

function driverTitle(d: SessionDriver, t: T): string {
  if (d.who === "hq") {
    return d.task_label
      ? t("sessions.driver.hqTitleTask", { task: d.task_label })
      : t("sessions.driver.hqTitle");
  }
  if (d.who === "mission") return t("sessions.driver.missionTitle");
  if (d.who === "room") return t("sessions.driver.roomTitle");
  return t("sessions.driver.youTitle");
}

/** Who drives a session (#2398), one mono pill: on every sidebar row and in a map window's
 *  chrome bar (the window's ONLY bar, `map-window-layer.md`), fed by the row's server fact. It
 *  never shrinks: the row's meta line ellipsizes its trailing text instead. */
export function DriverBadge({ driver }: { driver: SessionDriver | undefined }) {
  const t = useT();
  if (!driver) return null;
  return (
    <span
      className={`${styles.badge} ${driver.who === "hq" ? styles.hq : driver.who === "mission" ? styles.mission : styles.you}`}
      title={driverTitle(driver, t)}
      data-testid="driver-badge"
      data-driver={driver.who}
    >
      {driverLabel(driver)}
    </span>
  );
}
