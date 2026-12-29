/** L1 batch 15 (#2614): the content gallery, its shared parts and the NIGHTJAR primitives page read
 *  from catalogs. English is pinned where the existing tests don't reach: the plural boundaries
 *  that replaced English ternaries, data inside rich markup, kept messages (a refusal, an old
 *  link's note) read at render, and the primitives page's neutral wording. */
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";
import { GalleryError, beginOperation, errorText, PENDING, PENDING_LABEL } from "../../components/gallery/operations";
import { FileText, PendingOperation, RepoOrigin } from "../../components/gallery/Shared";
import { LandingNote } from "../../components/gallery/ViewTabs";
import NightjarGallery from "../../routes/NightjarGallery";
import { said } from "./said";
import { activateLanguage, resetI18nForTests, setNeutralWording, t } from "./runtime";

vi.mock("../api", () => ({
  ApiError: class ApiError extends Error {},
  api: { galleryOperation: vi.fn(() => new Promise(() => {})) },
  csrfReady: () => new Promise(() => {}),
}));

afterEach(() => {
  resetI18nForTests();
  setNeutralWording(false);
  localStorage.clear();
});

const pl = (count: number) => ({ count, n: String(count) });

test("the merge summary's plurals read as the ternaries they replaced", () => {
  // Registers the gallery's English, which ships with the code that names it.
  render(<FileText value={undefined} />);
  expect(t("gallery.merge.conflicts", pl(1))).toBe("1 file conflicts with your edits — choose a result");
  expect(t("gallery.merge.conflicts", pl(3))).toBe("3 files conflict with your edits — choose a result for each");
  expect(t("gallery.merge.changes", pl(1))).toBe("1 file changes, none conflict with your edits");
  expect(t("gallery.merge.changes", pl(2))).toBe("2 files change, none conflict with your edits");
  expect(t("gallery.merge.otherChanges", pl(1))).toBe("1 other file changes — no conflicts");
  expect(t("gallery.merge.showChanged", pl(4))).toBe("Show the 4 changed files");
  expect(t("gallery.merge.chooseMany", pl(2))).toBe("Choose a result for 2 files first.");
  expect(t("gallery.file.lines", pl(1))).toBe("1 line");
  expect(t("gallery.file.lines", pl(0))).toBe("0 lines");
  expect(t("gallery.count.skill", pl(1234))).toBe("1234 skills");
  expect(t("gallery.write.confirmAs", { id: "atlas-2" })).toBe("I've reviewed it — Add as atlas-2");
});

test("a file's binary size and a repository origin keep their English, data inside markup stays text", () => {
  const { container } = render(
    <MemoryRouter>
      <FileText value={{ base64: "AAAA" }} />
      <RepoOrigin value={{ url: "https://example.com/<0>x</0>.git", commit: "0123456789abcdef", path: "skills/a" }} />
    </MemoryRouter>,
  );
  expect(screen.getByText("Binary file (4 base64 characters)")).toBeVisible();
  expect(screen.getByText("From a repository (unverified) · example.com/%3C0%3Ex%3C/0%3E @ 0123456 · skills/a/")).toBeVisible();
  const why = container.querySelector("a")!.closest("p")!;
  expect(why.textContent).toBe(
    "Copied from https://example.com/<0>x</0>.git at commit 0123456789abcdef. BattleLab never checks it again and never offers updates for it.",
  );
  expect(why.querySelector("code")!.textContent).toBe("0123456789abcdef");
});

test("a refused start is kept as a message and reads in the language shown", async () => {
  localStorage.setItem(PENDING, "a".repeat(32));
  let refusal: unknown;
  try {
    beginOperation("x");
  } catch (e) {
    refusal = e;
  }
  expect(refusal).toBeInstanceOf(GalleryError);
  const kept = errorText(refusal);
  expect(said(t, kept)).toBe("Check the pending operation before starting another import or update.");
  expect(said(t, errorText("not an error"))).toBe("The request could not be completed.");
  await activateLanguage("de");
  expect(said(t, kept)).toBe("Prüfe den offenen Vorgang, bevor du einen weiteren Import oder ein Update startest.");
});

test("the pending banner words an update's title as the UI's own sentence", () => {
  const id = "b".repeat(32);
  localStorage.setItem(PENDING, id);
  localStorage.setItem(PENDING_LABEL, JSON.stringify({ operation: id, label: "Inbox triage", update: true }));
  render(
    <MemoryRouter>
      <PendingOperation />
    </MemoryRouter>,
  );
  expect(screen.getByRole("heading").textContent).toBe(
    "We couldn't confirm whether adding the updated Inbox triage finished.",
  );
});

test("an old link's note is a kept message; an id that is not one of its notes shows nothing", async () => {
  const note = (galleryNote: unknown) =>
    render(
      <MemoryRouter initialEntries={[{ pathname: "/library/playbooks", state: { galleryNote } }]}>
        <LandingNote />
      </MemoryRouter>,
    );
  const kept = { id: "gallery.legacy.noLocalSkill", values: { id: "triage" } };
  note(kept).unmount();
  note("A plain note from an older build").unmount();
  const view = note(kept);
  expect(screen.getByTestId("gallery-landing-note").textContent).toBe("No local skill called “triage”.");
  view.unmount();
  note({ id: "settings.anything" });
  expect(screen.queryByTestId("gallery-landing-note")).toBeNull();
  await activateLanguage("de");
  note(kept);
  expect(screen.getByText("Kein lokaler Skill namens „triage“.")).toBeVisible();
});

test("the primitives page keeps its English, and its sample stream drops the rank when neutral", () => {
  render(
    <MemoryRouter>
      <NightjarGallery />
    </MemoryRouter>,
  );
  expect(screen.getByRole("heading", { name: "Primitives" })).toBeVisible();
  expect(screen.getByText("ALPHA-1 // working")).toBeVisible();
  expect(t("nightjarGallery.stream").startsWith("Two things need you, Commander.")).toBe(true);
  setNeutralWording(true);
  expect(t("nightjarGallery.stream").startsWith("Two things need you. The API keys review")).toBe(true);
});
