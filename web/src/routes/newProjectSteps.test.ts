/** The New project wizard's step rules (#1187). */
import { describe, expect, test } from "vitest";
import type { ProjectEntity } from "../types/api";
import { COLOR_PRESETS } from "../lib/projectColors";
import {
  folderOwner,
  folderPath,
  initialDraft,
  isDirty,
  nameClash,
  preselectColor,
  projectValid,
  STEPS,
  suggestFolderName,
  validFolderName,
  type ProjectDraft,
  cloneAuthBody,
  cloneKey,
  cloneLabel,
  cloneProblem,
  isSshUrl,
  suggestCloneFolder,
  underRoot,
} from "./newProjectSteps";

const ent = (over: Partial<ProjectEntity>): ProjectEntity => ({
  id: "p-1",
  name: "SampleProject",
  color: "",
  folders: [],
  default_folder: "",
  archived: false,
  created_at: 0,
  session_count: 0,
  ...over,
});

const draft = (over: Partial<ProjectDraft> = {}): ProjectDraft => ({
  ...initialDraft(),
  parent: "/home/u",
  ...over,
});

describe("the one screen", () => {
  test("two steps: the project, then the workflow picker", () => {
    expect(STEPS.map((s) => s.id)).toEqual(["project", "workflow"]);
  });

  test("needs a non-blank name", () => {
    expect(projectValid(draft({ name: "  ", folderName: "api" }))).toBe(false);
    expect(projectValid(draft({ name: " Api ", folderName: "api" }))).toBe(true);
  });

  test("a new folder needs a parent and a one-segment name", () => {
    const named = (over: Partial<ProjectDraft>) => projectValid(draft({ name: "A", ...over }));
    expect(named({ folderName: "api" })).toBe(true);
    expect(named({ parent: "", folderName: "api" })).toBe(false);
    for (const bad of ["", " ", ".", "..", "a/b", "a\\b", "x\u0001", "x".repeat(256)])
      expect(named({ folderName: bad })).toBe(false);
  });

  test("an existing folder needs a picked path", () => {
    expect(projectValid(draft({ name: "A", folderMode: "existing" }))).toBe(false);
    expect(
      projectValid(draft({ name: "A", folderMode: "existing", existingPath: "/home/u/x" })),
    ).toBe(true);
  });

  test("colour, session defaults and the default switch are never required", () => {
    expect(projectValid(draft({ name: "A", folderName: "a", color: "" }))).toBe(true);
  });
});

describe("the folder", () => {
  test("new folder = parent + trimmed name; existing = the pick", () => {
    expect(folderPath(draft({ parent: "/home/u/", folderName: " api " }))).toBe("/home/u/api");
    expect(folderPath(draft({ folderMode: "existing", existingPath: "/home/u/x" }))).toBe(
      "/home/u/x",
    );
    expect(folderPath(draft({ folderName: "a/b" }))).toBe("");
  });

  test("validFolderName mirrors fsbrowse._valid_name", () => {
    expect(validFolderName("my-project.v2")).toBe(true);
    expect(validFolderName("..")).toBe(false);
  });

  test("a suggestion is derived from the project name", () => {
    expect(suggestFolderName("  Payments API v2! ")).toBe("payments-api-v2");
    expect(suggestFolderName("***")).toBe("");
  });

  test("an overlapping folder of ANY project (archived too) is flagged: equal, above or below", () => {
    const owners = [
      ent({ id: "a", name: "A", folders: ["/home/u/a"] }),
      ent({ id: "z", name: "Z", folders: ["/home/u/z"], archived: true }),
    ];
    expect(folderOwner("/home/u/a", owners)?.id).toBe("a");
    expect(folderOwner("/home/u/a/sub", owners)?.id).toBe("a");
    expect(folderOwner("/home/u", owners)?.id).toBe("a");
    expect(folderOwner("/home/u/z", owners)?.id).toBe("z");
    // A shared PREFIX is not nesting.
    expect(folderOwner("/home/u/ab", owners)).toBeNull();
    expect(folderOwner("", owners)).toBeNull();
  });
});

describe("warnings and defaults", () => {
  test("a name clash with an ACTIVE project warns (case-insensitive); archived ones do not", () => {
    const ps = [ent({ name: "SampleProject" }), ent({ id: "p-2", name: "Old", archived: true })];
    expect(nameClash(" sampleproject ", ps)?.id).toBe("p-1");
    expect(nameClash("old", ps)).toBeNull();
    expect(nameClash("", ps)).toBeNull();
  });

  test("the preselected colour is the first preset no active project uses, else none", () => {
    expect(preselectColor([])).toBe(COLOR_PRESETS[0]);
    expect(
      preselectColor([ent({ color: COLOR_PRESETS[0].toUpperCase() }), ent({ color: COLOR_PRESETS[1] })]),
    ).toBe(COLOR_PRESETS[2]);
    // An archived project's colour is free again.
    expect(preselectColor([ent({ color: COLOR_PRESETS[0], archived: true })])).toBe(COLOR_PRESETS[0]);
    expect(preselectColor(COLOR_PRESETS.map((color) => ent({ color })))).toBe("");
  });

  test("dirty means something the operator entered — not what the wizard filled in", () => {
    // Home parent, a suggested folder name and a preselected colour are the wizard's own.
    expect(isDirty(draft({ color: COLOR_PRESETS[0], folderName: "x" }))).toBe(false);
    expect(isDirty(draft({ name: "A" }))).toBe(true);
    expect(isDirty(draft({ folderMode: "existing" }))).toBe(true);
    expect(isDirty(draft({ makeDefault: true }))).toBe(true);
    expect(isDirty(draft({ touched: { parent: false, folderName: false, color: true } }))).toBe(true);
  });
});

describe("clone mode (#2519)", () => {
  const roots = ["/home/u/projects"];
  const clone = (over: Partial<ProjectDraft> = {}): ProjectDraft => ({
    ...initialDraft(),
    name: "Storefront",
    folderMode: "clone",
    cloneUrl: "https://example.com/acme/storefront.git",
    parent: "/home/u/projects",
    folderName: "storefront",
    ...over,
  });

  test("tells an ssh address from an https one", () => {
    expect(isSshUrl("git@example.com:acme/storefront.git")).toBe(true);
    expect(isSshUrl("ssh://git@example.com/acme/storefront.git")).toBe(true);
    expect(isSshUrl("https://example.com/acme/storefront.git")).toBe(false);
    expect(isSshUrl("/srv/git/storefront.git")).toBe(false);
  });

  test("suggests the folder from the address's last segment", () => {
    expect(suggestCloneFolder("https://example.com/acme/Storefront.git")).toBe("storefront");
    expect(suggestCloneFolder("git@example.com:acme/shop api.git")).toBe("shop-api");
    expect(suggestCloneFolder("https://example.com/acme/storefront/")).toBe("storefront");
    expect(suggestCloneFolder("https://example.com/a/b?x=1#frag")).toBe("b");
    expect(suggestCloneFolder("")).toBe("");
  });

  test("labels a repository by host and path, never by scheme or user", () => {
    expect(cloneLabel("https://example.com/acme/storefront.git")).toBe(
      "example.com/acme/storefront",
    );
    expect(cloneLabel("git@example.com:acme/storefront.git")).toBe("example.com/acme/storefront");
    expect(cloneLabel("ssh://git@example.com/acme/storefront")).toBe("example.com/acme/storefront");
  });

  test("holds a parent to the project roots by whole segments", () => {
    expect(underRoot("/home/u/projects", roots)).toBe(true);
    expect(underRoot("/home/u/projects/a", roots)).toBe(true);
    expect(underRoot("/home/u/projects-other", roots)).toBe(false);
    expect(underRoot("/home/u", roots)).toBe(false);
    expect(underRoot("/home/u/projects", [])).toBe(false);
  });

  test("says what the clone step still needs, one thing at a time", () => {
    expect(cloneProblem(clone(), false, roots)).toBeNull();
    expect(cloneProblem(clone({ cloneUrl: " " }), false, roots)).toMatch(/address/);
    expect(
      cloneProblem(clone({ cloneUrl: "https://bot:secret@example.com/a.git" }), false, roots),
    ).toMatch(/out of the address/);
    expect(cloneProblem(clone({ cloneAuth: "token" }), false, roots)).toMatch(/access token/);
    expect(cloneProblem(clone({ cloneAuth: "token" }), true, roots)).toBeNull();
    expect(
      cloneProblem(clone({ cloneAuth: "token", tokenSource: "variable" }), true, roots),
    ).toMatch(/saved secret/);
    expect(
      cloneProblem(
        clone({ cloneAuth: "token", tokenSource: "variable", variable: "forge_token" }),
        false,
        roots,
      ),
    ).toBeNull();
    expect(
      cloneProblem(
        clone({ cloneUrl: "git@example.com:a/b.git", cloneAuth: "token" }),
        true,
        roots,
      ),
    ).toMatch(/https address only/);
    expect(cloneProblem(clone({ folderName: "a/b" }), false, roots)).toMatch(/folder/);
    expect(cloneProblem(clone({ parent: "/home/u" }), false, roots)).toMatch(/project root/);
    expect(cloneProblem(clone({ folderMode: "new", cloneUrl: "" }), false, [])).toBeNull();
  });

  test("gates the create on the clone being complete", () => {
    const state = { typedToken: false, roots };
    const named = (over: Partial<ProjectDraft> = {}) => clone({ name: "A", ...over });
    expect(projectValid(named(), state)).toBe(true);
    expect(projectValid(named({ cloneAuth: "token" }), state)).toBe(false);
    expect(projectValid(named({ cloneAuth: "token" }), { ...state, typedToken: true })).toBe(true);
    // Without the clone state nothing is assumed: no roots, no token.
    expect(projectValid(named())).toBe(false);
    expect(projectValid(named({ cloneUrl: "" }), state)).toBe(false);
  });

  test("keys an attempt by everything but a typed token's value", () => {
    const typed = clone({ cloneAuth: "token", username: "bot" });
    expect(cloneKey(typed)).toBe(cloneKey({ ...typed }));
    expect(cloneKey(typed)).not.toBe(cloneKey({ ...typed, username: "other" }));
    expect(cloneKey(typed)).not.toBe(cloneKey({ ...typed, folderName: "elsewhere" }));
    expect(cloneKey(typed)).not.toBe(
      cloneKey({ ...typed, tokenSource: "variable", variable: "typed" }),
    );
    // Sign-in fields left over from another choice do not make a different attempt.
    expect(cloneKey(clone({ username: "bot", variable: "x" }))).toBe(cloneKey(clone()));
  });

  test("builds the sign-in the server expects, and none for public or ssh", () => {
    expect(cloneAuthBody(clone(), "t")).toBeUndefined();
    expect(cloneAuthBody(clone({ cloneAuth: "ssh" }), "t")).toBeUndefined();
    expect(cloneAuthBody(clone({ cloneAuth: "token" }), "t0ken")).toEqual({
      kind: "token",
      token: "t0ken",
    });
    expect(
      cloneAuthBody(
        clone({ cloneAuth: "token", tokenSource: "variable", variable: "forge_token", username: " bot " }),
        "ignored",
      ),
    ).toEqual({ kind: "token", username: "bot", variable: "forge_token" });
  });

  test("review fixes: host-only addresses, queries, the server's name rule, an unknown folder", () => {
    expect(suggestCloneFolder("https://example.com")).toBe("");
    expect(suggestCloneFolder("https://example.com:8443")).toBe("");
    expect(suggestCloneFolder("https://example.com:8443/team/app.git")).toBe("app");
    expect(cloneLabel("https://example.com/acme/storefront.git/?x=1#f")).toBe(
      "example.com/acme/storefront",
    );
    expect(cloneProblem(clone({ folderName: "shop api" }), false, roots)).toMatch(/letters, digits/);
    expect(
      cloneProblem(clone({ cloneUrl: "http://example.com/a.git", cloneAuth: "token" }), true, roots),
    ).toMatch(/https address only/);
    const lost = ["/home/u/projects/storefront"];
    expect(cloneProblem(clone(), false, roots, lost)).toMatch(/may already have run/);
    expect(cloneProblem(clone({ folderName: "storefront-2" }), false, roots, lost)).toBeNull();
    expect(projectValid(clone(), { typedToken: false, roots, unknown: lost })).toBe(false);
  });

  test("never carries a typed token in the draft, and counts a typed address as dirty", () => {
    expect(Object.keys(initialDraft())).not.toContain("token");
    expect(isDirty({ ...initialDraft(), cloneUrl: "https://example.com/a.git" })).toBe(true);
  });
});
