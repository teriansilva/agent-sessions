/** A specialist's versions and what pins them (#2670): the pure parts of the Versions and Used by
 *  tabs, kept out of the components so they can be tested on their own. */
import { engineName } from "../app/engineRoster";
import type { AutomationAction } from "../types/automations";
import type { SpecialistUsage, SpecialistVersion } from "../types/specialists";

/** The fields a version is compared on, in order. Their labels are catalog messages
 *  (`specialists.versions.f.<key>`), named where they are shown. */
export const FIELDS = ["title", "summary", "engine", "model", "effort", "skills", "capacity"] as const;
export type Field = (typeof FIELDS)[number];

export function text(v: SpecialistVersion, key: keyof SpecialistVersion, skillName: (id: string) => string) {
  if (key === "skills")
    return v.skills.map((s) => `${skillName(s.id)} @ ${s.revision.slice(0, 12)}`).join("\n");
  if (key === "engine") return engineName(v.engine);
  const value = v[key];
  return value === null || value === undefined ? "" : String(value);
}

/** The fields that changed from `older` to `newer`. */
export function changedFields(older: SpecialistVersion, newer: SpecialistVersion): Field[] {
  const id = (s: string) => s;
  return FIELDS.filter((f) => text(older, f, id) !== text(newer, f, id));
}

/** How many users pin each version, from the Used by read: a user is a mission step's pick
 *  (assigned or alternate), an automation, or a session, counted once for each version it pins.
 *  Null while unknown, and when any group could not be read in full (never a definite zero). */
export function usersByVersion(usage: SpecialistUsage | null): Map<number, number> | null {
  if (!usage) return null;
  const groups = Object.values(usage.groups);
  if (groups.some((g) => g.unavailable || g.skipped)) return null;
  const out = new Map<number, number>();
  const add = (n: number) => out.set(n, (out.get(n) ?? 0) + 1);
  for (const r of usage.groups.missions.rows) add(r.version);
  for (const r of usage.groups.automations.rows) (r.versions ?? [r.version]).forEach(add);
  for (const r of usage.groups.sessions.rows) add(r.version);
  return out;
}

/** The automation's action with every pin of `sid` moved to `current`, or null if it pins none. */
export function repinnedAction(
  action: AutomationAction | null | undefined,
  sid: string,
  current: SpecialistVersion,
): AutomationAction | null {
  if (!action) return null;
  if (action.kind === "start_session" && action.specialist?.specialist_id === sid) {
    // The session runs on the version's own agent (`_check_specialist`).
    return {
      ...action,
      engine: current.engine,
      specialist: { specialist_id: sid, version: current.version },
    };
  }
  if (action.kind === "plugin") {
    const team = (action.inputs as { team?: Record<string, { id: string; version: number }> }).team;
    if (!team || !Object.values(team).some((p) => p.id === sid)) return null;
    const moved = Object.fromEntries(
      Object.entries(team).map(([step, p]) => [
        step,
        p.id === sid ? { id: sid, version: current.version } : p,
      ]),
    );
    return { ...action, inputs: { ...action.inputs, team: moved } };
  }
  return null;
}
