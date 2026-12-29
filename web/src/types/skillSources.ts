/** An outside skill library (#2849): `GET /api/library/skill-sources`. Every text in a listing was
 *  written by whoever published the skill; it is only ever shown as text. */
export interface SkillSource {
  id: string;
  name: string;
  url: string;
  /** The own command of the agent its skills were written for. */
  command: string;
}
/** What a text names that only the library's own agent has: a hint read from words. */
export interface SkillUses {
  tools: string[];
  command: boolean;
  home: boolean;
}
export interface OutsideSkill {
  path: string;
  id: string;
  name: string;
  about: string;
  category: string;
  licence: string;
  author: string;
  version: string;
  platforms: string[];
  commands: string[];
  env: string[];
  accounts: string[];
  requires: string;
  toolsets: string[];
  uses: SkillUses;
  /** Whether its SKILL.md was read; without it only the folder's own facts are known. */
  read: boolean;
  files: number;
  bytes: number;
  scripts: number;
  /** Why the Library can't keep it; empty when nothing speaks against it so far. */
  refused: string[];
  digest: string;
}
export interface SkillListing {
  commit: string;
  read_at: number;
  stale: boolean;
  skills: OutsideSkill[];
  more: number;
}
export interface SkillSourceView {
  source: SkillSource;
  listing: SkillListing | null;
}
export interface OutsideSkillFile {
  path: string;
  bytes: number | null;
  lines?: number | null;
  flag: string;
  text: string | null;
}
export interface OutsideSkillDetail extends OutsideSkill {
  source: SkillSource;
  commit: string;
  contents: OutsideSkillFile[];
}
