import type { LocalSkill } from "../types/gallery";

/** Library skills for a session without a specialist (#2849). The server holds the same limit
 *  (`session_skills.MAX`) and refuses a launch past it. */
export const MAX_SESSION_SKILLS = 8;
const SKILL_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface SkillChoice {
  id: string;
  /** What it is for: its front matter `description`, on one line, or "". */
  about: string;
}

/** The front matter `description` of a SKILL.md, folded onto one line. */
export function skillAbout(text: string | undefined): string {
  if (!text?.startsWith("---")) return "";
  let out: string[] | null = null;
  for (const line of text.split("\n").slice(1, 60)) {
    if (line.trim() === "---") break;
    if (out === null) {
      const m = /^description:(.*)$/.exec(line);
      if (!m) continue;
      const value = m[1].trim();
      out = /^[|>][+-]?$/.test(value) ? [] : [value.replace(/^["']+|["']+$/g, "")];
    } else if (/^[ \t]/.test(line)) out.push(line.trim());
    else break;
  }
  return (out ?? []).join(" ").replace(/\s+/g, " ").trim();
}

export function skillChoices(skills: readonly LocalSkill[]): SkillChoice[] {
  return skills
    .filter((s) => !s.error && SKILL_ID.test(s.id))
    .map((s) => ({ id: s.id, about: skillAbout(s.files?.["SKILL.md"]) }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

/** Skill ids read back out of router state or a session's slot: distinct, well formed, at most
 *  the limit; anything else is none. */
export function readSkillIds(v: unknown): string[] {
  if (!Array.isArray(v) || !v.every((s) => typeof s === "string" && SKILL_ID.test(s))) return [];
  return [...new Set(v as string[])].slice(0, MAX_SESSION_SKILLS);
}

export const sameSkills = (a?: readonly string[], b?: readonly string[]): boolean =>
  (a ?? []).join() === (b ?? []).join();
