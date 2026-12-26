/** L1 batch 3 (#2614, #2814): the file panel's Git tab, its upload queue's words and the chat pane's
 *  copy read from catalogs. English is pinned where the existing tests don't reach: plural
 *  boundaries, a count past 999 without a separator, data placed inside rich markup, and a German
 *  smoke test of the Git tab. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, test, vi } from "vitest";
import { GitTab } from "../../components/files/GitTab";
import type { GitStatus, GitStatusEntry } from "../../types/api";
import { activateLanguage, resetI18nForTests, t } from "./runtime";

vi.mock("../api", () => ({
  ApiError: class ApiError extends Error {},
  api: {
    gitPushTarget: vi.fn(() => new Promise(() => {})),
    gitBranches: vi.fn(() => new Promise(() => {})),
    gitLog: vi.fn(() => new Promise(() => {})),
    gitDiscard: vi.fn(),
  },
}));

afterEach(() => resetI18nForTests());

const entry = (path: string, kind: GitStatusEntry["kind"]): GitStatusEntry =>
  ({ path, index: kind === "staged" ? "M" : kind === "unmerged" ? "U" : ".", worktree: kind === "staged" ? "." : "M", kind, oid: kind === "unmerged" ? null : "a" }) as GitStatusEntry;

function tab(entries: GitStatusEntry[], branch = "main") {
  const status: GitStatus = { repo: "/w/proj", branch, upstream: "origin/main", ahead: 0, behind: 0, entries, truncated: false };
  return render(
    <GitTab root="/w/proj" sessionKey="claude:abc" status={status} loading={false} error={null} onOpen={() => {}} onRetry={() => {}} />,
  );
}

test("conflict counts read one and many, and a count past 999 has no separator", () => {
  const one = t("git.tab.conflicts", { count: 1, n: "1" });
  expect(one.startsWith("1 path has unresolved conflicts.")).toBe(true);
  expect(t("git.tab.conflicts", { count: 2, n: "2" }).startsWith("2 paths have unresolved conflicts.")).toBe(true);
  expect(t("git.tab.conflicts", { count: 1234, n: String(1234) }).startsWith("1234 paths have")).toBe(true);
  expect(t("files.upload.applyRest", { count: 0, n: "0" })).toBe("Apply to the remaining 0 files");
  expect(t("files.upload.applyRest", { count: 1, n: "1" })).toBe("Apply to the remaining 1 file");
  expect(t("chat.tool.entries", { count: 2, n: "2" })).toBe("2 entries");
});

test("the commit box counts staged files one and many", () => {
  const view = tab([entry("a.py", "staged")]);
  expect(screen.getByPlaceholderText("Commit 1 staged file…")).toBeInTheDocument();
  view.unmount();
  tab([entry("a.py", "staged"), entry("b.py", "staged")]);
  expect(screen.getByPlaceholderText("Commit 2 staged files…")).toBeInTheDocument();
});

test("a branch named like markup stays text in the discard confirm (it is data, not the message's tag)", async () => {
  tab([entry("b.txt", "changed")], "<0>main</0>");
  await userEvent.click(screen.getByRole("button", { name: "Discard changes to b.txt" }));
  const dialog = screen.getByRole("alertdialog", { name: "Discard changes" });
  expect(dialog.textContent).toContain("Throw away 1 uncommitted change in proj on <0>main</0>, docked into session claude:abc.");
});

test("with German active the Git tab reads German, git terms kept", async () => {
  await activateLanguage("de");
  tab([entry("m.py", "unmerged"), entry("a.py", "staged")]);
  expect(document.body.textContent).toContain("Git // Konflikte");
  expect(screen.getByText(/^1 Pfad hat ungelöste Konflikte\./)).toBeInTheDocument();
});
