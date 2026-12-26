import { expect, test } from "vitest";
import { readSkillIds, sameSkills, skillAbout, skillChoices } from "./sessionSkills";
import type { LocalSkill } from "../types/gallery";

const skill = (id: string, md: string, extra = {}) =>
  ({ id, revision: "r", files: { "SKILL.md": md }, editable: true, ...extra }) as LocalSkill;

test("a skill's description is read plain, quoted, folded or not at all", () => {
  expect(skillAbout("---\nname: a\ndescription: Write a note.\n---\nx")).toBe("Write a note.");
  expect(skillAbout('---\ndescription: "Quoted: yes"\n---\n')).toBe("Quoted: yes");
  expect(skillAbout("---\ndescription: >-\n  One\n  two.\nname: a\n---\n")).toBe("One two.");
  expect(skillAbout("# no front matter\ndescription: no")).toBe("");
  expect(skillAbout(undefined)).toBe("");
});

test("an unreadable or badly named entry is no choice", () => {
  const rows = [skill("b", ""), skill("a", ""), skill("c", "", { error: "x" }), skill("Bad_1", "")];
  expect(skillChoices(rows).map((s) => s.id)).toEqual(["a", "b"]);
});

test("stored ids are distinct, well formed and at most eight", () => {
  expect(readSkillIds(["a", "a", "b"])).toEqual(["a", "b"]);
  expect(readSkillIds(["a", "../b"])).toEqual([]);
  expect(readSkillIds("a")).toEqual([]);
  expect(readSkillIds("abcdefghij".split("")).length).toBe(8);
  expect(sameSkills(undefined, [])).toBe(true);
  expect(sameSkills(["a"], ["b"])).toBe(false);
});
