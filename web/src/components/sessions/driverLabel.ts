import type { SessionDriver } from "../../types/api";
import { t } from "../../lib/i18n/runtime";

/** The words a driver badge says (#2398): HQ and which task, You, Mission, or Room. */
export function driverLabel(d: SessionDriver): string {
  if (d.who === "hq") return d.task_label ? t("sessions.driver.hqTask", { task: d.task_label }) : t("sessions.driver.hq");
  if (d.who === "mission") return t("sessions.driver.mission");
  if (d.who === "room") return t("sessions.driver.room");
  return t("sessions.driver.you");
}
