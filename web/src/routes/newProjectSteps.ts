/** The New project wizard's pure logic (#1187): the steps, each step's validity, the folder the
 *  draft names, and the warnings the FOLDER and NAME steps raise. No React here, so every rule has
 *  a unit test of its own (`newProjectSteps.test.ts`).
 *
 *  The server stays the authority on everything it enforces — the name, the colour, `$HOME`
 *  containment and the one-project-per-folder rule (409). These checks only say it earlier. */
import { COLOR_PRESETS } from "../lib/projectColors";
import type { LaunchDefaults, ProjectEntity } from "../types/api";

export const STEPS = [
  { id: "name", label: "Name" },
  { id: "folder", label: "Folder" },
  { id: "colour", label: "Colour" },
  { id: "agent", label: "Agent" },
  { id: "playbook", label: "Playbook" },
  { id: "inputs", label: "Inputs" },
  { id: "review", label: "Review" },
  { id: "done", label: "Done" },
] as const;

export type StepId = (typeof STEPS)[number]["id"];

/** Clone mode passes over Playbook and Inputs (#2519): the folder's contents are only known after
 *  the clone, so a playbook is reviewed on the project's own playbook screen afterwards. */
export const stepsFor = (mode: ProjectDraft["folderMode"], withInputs: boolean) =>
  STEPS.filter((s) =>
    mode === "clone"
      ? s.id !== "playbook" && s.id !== "inputs"
      : withInputs || s.id !== "inputs",
  );

export const stepIndex = (id: StepId): number =>
  STEPS.findIndex((s) => s.id === id);

export interface ProjectDraft {
  name: string;
  /** `clone` (#2519): the folder is made by cloning `cloneUrl` at CREATE. It names the folder the
   *  way `new` does (parent + name). */
  folderMode: "new" | "existing" | "clone";
  /** New folder: the parent directory. `""` until the home directory has loaded. */
  parent: string;
  /** New folder: the folder's name under `parent`. */
  folderName: string;
  /** Existing folder: the picked path. */
  existingPath: string;
  /** Clone: the repository address. Never carries a credential; the server refuses one. */
  cloneUrl: string;
  /** Clone: how the server signs in. `ssh` sends nothing: the machine's own keys are used. */
  cloneAuth: CloneAuth;
  /** Clone, token sign-in: typed now, or a saved global secret named by `variable`. The TYPED
   *  TOKEN IS NOT IN THE DRAFT: it lives in the wizard's component state only, so it can never
   *  reach storage, a URL or router state (`docs/invariants/new-project-playbook.md`). */
  tokenSource: "typed" | "variable";
  username: string;
  variable: string;
  color: string;
  /** What new sessions in the project start with (#1508) — optional; `{}` sets nothing. */
  launchDefaults: LaunchDefaults;
  makeDefault: boolean;
  /** What the operator changed themselves — the dirty test reads these rather than comparing
   *  values that the wizard also fills in on its own (the home parent, the name-derived folder
   *  name, the preselected colour). */
  touched: { parent: boolean; folderName: boolean; color: boolean };
}

export type CloneAuth = "none" | "token" | "ssh";

export const initialDraft = (color = ""): ProjectDraft => ({
  name: "",
  folderMode: "new",
  parent: "",
  folderName: "",
  existingPath: "",
  cloneUrl: "",
  cloneAuth: "none",
  tokenSource: "typed",
  username: "",
  variable: "",
  color,
  launchDefaults: {},
  makeDefault: false,
  touched: { parent: false, folderName: false, color: false },
});

/** Mirrors `fsbrowse._valid_name`: ONE path component — not empty, not `.`/`..`, no separator,
 *  no control character, at most 255 characters. */
export function validFolderName(name: string): boolean {
  const n = name.trim();
  if (!n || n === "." || n === ".." || n.length > 255) return false;
  if (n.includes("/") || n.includes("\\")) return false;
  for (const ch of n) if (ch.charCodeAt(0) < 32) return false;
  return true;
}

/** A folder name suggested from the project name while the operator has not typed one: lower
 *  case, runs of anything but letters, digits, `.`, `_` and `-` become one dash. */
export function suggestFolderName(projectName: string): string {
  return projectName
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
}

const join = (parent: string, name: string) =>
  `${parent.replace(/\/+$/, "")}/${name.trim()}`;

/** The folder the draft names, or `""` while it names none. */
export function folderPath(d: ProjectDraft): string {
  if (d.folderMode === "existing") return d.existingPath;
  if (!d.parent || !validFolderName(d.folderName)) return "";
  return join(d.parent, d.folderName);
}

/** `git@host:path` or `ssh://…` — the forms the server treats as ssh. */
export const isSshUrl = (url: string): boolean => {
  const u = url.trim();
  return /^ssh:\/\//i.test(u) || /^[^\s/:@]+@[^\s/:]+:(?!\/\/)/.test(u);
};

/** The folder name a repository address suggests: its last path segment without `.git`, through
 *  the same rule as a name-derived suggestion. `""` when the address has none. */
export function suggestCloneFolder(url: string): string {
  const last = repoPath(url).split("/").pop() ?? "";
  return suggestFolderName(last.replace(/\.git$/i, ""));
}

/** The path part of a repository address (no host, port, query or fragment), `""` without one. */
function repoPath(url: string): string {
  const u = url.trim().replace(/[?#].*$/, "").replace(/\/+$/, "");
  const scheme = /^[a-z][\w+.-]*:\/\/[^/]*(\/.*)?$/i.exec(u);
  if (scheme) return (scheme[1] ?? "").replace(/^\/+/, "");
  const scp = /^[^\s/:@]+@[^\s/:]+:(?!\/\/)(.*)$/.exec(u);
  if (scp) return scp[1].replace(/^\/+/, "");
  return u.replace(/^\/+/, "");
}

/** What the wizard shows for a repository: host and path, never a scheme or userinfo. */
export function cloneLabel(url: string): string {
  const u = url
    .trim()
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const scp = /^[^\s/:@]+@([^\s/:]+):(?!\/\/)(.*)$/.exec(u);
  if (scp) return `${scp[1]}/${scp[2].replace(/^\/+/, "")}`;
  return u.replace(/^[a-z][\w+.-]*:\/\//i, "").replace(/^[^/@]*@/, "");
}

/** `path` is `root` or inside one of `roots` — the server's clone boundary, said earlier. */
export function underRoot(path: string, roots: readonly string[]): boolean {
  if (!path) return false;
  return roots.some((r) => {
    const root = r.replace(/\/+$/, "");
    return path === root || path.startsWith(`${root}/`);
  });
}

/** What the clone step still needs, or `null` when it is complete. `typedToken` says whether the
 *  component holds a typed token (the draft never does). The server remains the authority. */
export function cloneProblem(
  d: ProjectDraft,
  typedToken: boolean,
  roots: readonly string[],
  /** Folders a clone of unknown outcome may have written: never cloned into again. */
  unknown: readonly string[] = [],
): string | null {
  if (d.folderMode !== "clone") return null;
  const url = d.cloneUrl.trim();
  if (!url) return "Enter the repository address.";
  if (/^[a-z][\w+.-]*:\/\/[^/@\s]+@/i.test(url) && !/^ssh:\/\//i.test(url))
    return "Take the user name or token out of the address; sign-in goes below.";
  if (d.cloneAuth === "token") {
    if (!/^https:\/\//i.test(url)) return "An access token works with an https address only.";
    if (d.tokenSource === "typed" ? !typedToken : !d.variable)
      return d.tokenSource === "typed" ? "Enter the access token." : "Pick a saved secret.";
  }
  if (!folderPath(d)) return "Name the folder.";
  // The server's rule for a cloned folder's name, said before Create instead of after.
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(d.folderName.trim()))
    return "A cloned folder’s name uses letters, digits, “.”, “_” and “-” only.";
  if (!underRoot(d.parent, roots)) return "Pick a parent folder inside a project root.";
  if (unknown.includes(folderPath(d)))
    return "A clone into this folder may already have run. Pick another folder name, or use it as an existing folder.";
  return null;
}

/** What identifies one clone attempt to the server: everything but a typed token's value. Two
 *  attempts with the same key may share an operation id; a changed key never does. */
export function cloneKey(d: ProjectDraft): string {
  return JSON.stringify([
    d.cloneUrl.trim(),
    d.parent,
    d.folderName.trim(),
    d.cloneAuth,
    d.cloneAuth === "token" ? d.username.trim() : "",
    d.cloneAuth === "token" ? (d.tokenSource === "typed" ? "\u0000typed" : d.variable) : "",
  ]);
}

/** The `auth` member of the clone body, or `undefined` for none/ssh. */
export function cloneAuthBody(
  d: ProjectDraft,
  typedToken: string,
): { kind: "token"; username?: string; token?: string; variable?: string } | undefined {
  if (d.cloneAuth !== "token") return undefined;
  const username = d.username.trim();
  return {
    kind: "token",
    ...(username ? { username } : {}),
    ...(d.tokenSource === "typed" ? { token: typedToken } : { variable: d.variable }),
  };
}

export interface CloneState {
  /** A typed token is held by the component. */
  typedToken: boolean;
  /** The configured project roots. */
  roots: readonly string[];
  /** Folders a clone of unknown outcome may have written. */
  unknown?: readonly string[];
}

export function stepValid(step: StepId, d: ProjectDraft, clone?: CloneState): boolean {
  switch (step) {
    case "name":
      return d.name.trim() !== "";
    case "folder":
      if (d.folderMode === "clone")
        return (
          cloneProblem(d, clone?.typedToken ?? false, clone?.roots ?? [], clone?.unknown) === null
        );
      return folderPath(d) !== "";
    case "colour":
    case "agent":
    case "playbook":
    case "inputs":
      return true;
    case "review":
      return stepValid("name", d) && stepValid("folder", d, clone);
    case "done":
      return false;
  }
}

/** Steps up to and including the first invalid one are reachable from the rail; later ones are
 *  not (you cannot review a project without a name). */
export function reachable(index: number, d: ProjectDraft, clone?: CloneState): boolean {
  for (let i = 0; i < index; i++) if (!stepValid(STEPS[i].id, d, clone)) return false;
  return index < stepIndex("done");
}

/** An active project already called this — a WARNING, never a block: the store allows it. */
export function nameClash(
  name: string,
  projects: ProjectEntity[],
): ProjectEntity | null {
  const n = name.trim().toLowerCase();
  if (!n) return null;
  return (
    projects.find((p) => !p.archived && p.name.trim().toLowerCase() === n) ??
    null
  );
}

const nested = (a: string, b: string) =>
  a === b ||
  a.startsWith(`${b.replace(/\/+$/, "")}/`) ||
  b.startsWith(`${a.replace(/\/+$/, "")}/`);

/** The project (archived ones included, like the server's check) that already owns `path`, the
 *  folder above it or one below it — the create would 409. The server's answer stays the authority. */
export function folderOwner(
  path: string,
  projects: ProjectEntity[],
): ProjectEntity | null {
  if (!path) return null;
  return projects.find((p) => p.folders.some((f) => nested(path, f))) ?? null;
}

/** The first preset no active project uses, else none. */
export function preselectColor(projects: ProjectEntity[]): string {
  const used = new Set(
    projects.filter((p) => !p.archived).map((p) => p.color.toLowerCase()),
  );
  return COLOR_PRESETS.find((c) => !used.has(c.toLowerCase())) ?? "";
}

/** Anything the operator entered that leaving would lose. */
export function isDirty(d: ProjectDraft): boolean {
  return (
    d.name.trim() !== "" ||
    d.folderMode !== "new" ||
    d.existingPath !== "" ||
    d.cloneUrl.trim() !== "" ||
    d.makeDefault ||
    Object.keys(d.launchDefaults).length > 0 ||
    d.touched.parent ||
    d.touched.folderName ||
    d.touched.color
  );
}
