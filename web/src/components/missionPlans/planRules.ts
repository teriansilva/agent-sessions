/** Mission plans (#1924): the rules the Library page and the save dialog share. Pure functions;
 *  the server (`mission_plan_library`) is the authority and refuses anything these let through. */
import { t } from "../../lib/i18n/runtime";
import type { MissionPlanCounts, MissionPlanRevision } from "../../types/missionPlans";

/** What a mission plan never holds: one list, shown by the detail page AND the save dialog. Each
 *  entry is read at use time, so the list follows the language. */
export const NEVER_SAVED: readonly string[] = [];
[
  () => t("missionPlans.never.projects"),
  () => t("missionPlans.never.inputs"),
  () => t("missionPlans.never.brief"),
  () => t("missionPlans.never.evidence"),
].forEach((get, i) => Object.defineProperty(NEVER_SAVED, i, { get, enumerable: true }));

export const TITLE_MAX = 120;
export const SUMMARY_MAX = 2000;
export const LABEL_MAX = 60;

/** One slot the save will make: `p<n>` numbered by the project's FIRST APPEARANCE in objective
 *  order — the server's own rule (`from_revision`) — with the objectives that use it. */
export interface PlannedSlot {
  id: string;
  projectId: string;
  objectives: string[];
}

export function slotsOf(plan: NonNullable<MissionPlanRevision["plan"]>): PlannedSlot[] {
  const out: PlannedSlot[] = [];
  for (const o of plan.document.objectives) {
    let slot = out.find((s) => s.projectId === o.project_id);
    if (!slot) {
      slot = { id: `p${out.length + 1}`, projectId: o.project_id, objectives: [] };
      out.push(slot);
    }
    slot.objectives.push(o.id);
  }
  return out;
}

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Why a one-line field can't be saved, or `null`. `what` names the field ("The title"). */
export function oneLineProblem(value: string, what: string, max: number): string | null {
  if (!value.trim()) return t("missionPlans.problem.required", { what });
  if (value.length > max) return t("missionPlans.problem.tooLong", { what, max: String(max) });
  if (CONTROL.test(value)) return t("missionPlans.problem.oneLine", { what });
  return null;
}

/** Why the summary can't be saved, or `null`: newlines and tabs are fine, other control
 *  characters are not. */
export function summaryProblem(value: string): string | null {
  if (value.length > SUMMARY_MAX)
    return t("missionPlans.problem.summaryTooLong", { max: String(SUMMARY_MAX) });
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(value)) return t("missionPlans.problem.summaryControl");
  return null;
}

export function countsText(c: MissionPlanCounts): string {
  return [
    t("missionPlans.counts.objectives", { count: c.objectives, n: String(c.objectives) }),
    t("missionPlans.counts.slots", { count: c.slots, n: String(c.slots) }),
    t("missionPlans.counts.steps", { count: c.steps, n: String(c.steps) }),
  ].join(" · ");
}
