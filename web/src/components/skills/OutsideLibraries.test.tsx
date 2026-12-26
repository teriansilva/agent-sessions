import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";
import { ApiError } from "../../lib/api";
import type { OutsideSkill, OutsideSkillDetail, SkillListing } from "../../types/skillSources";

// Library › Skills › Outside libraries (#2849).
const api = vi.hoisted(() => ({
  skillSources: vi.fn(),
  skillSource: vi.fn(),
  refreshSkillSource: vi.fn(),
  outsideSkill: vi.fn(),
  importOutsideSkill: vi.fn(),
  localSkills: vi.fn(),
}));
vi.mock("../../lib/api", async (orig) => ({ ...(await orig<typeof import("../../lib/api")>()), api }));

const { default: SkillsLibrary } = await import("../../routes/SkillsLibrary");

const SOURCE = { id: "hermes-agent", name: "Hermes Agent", url: "https://github.com/example/skills", command: "hermes" };
const skill = (over: Partial<OutsideSkill>): OutsideSkill => ({
  path: "skills/office/pdf-forms",
  id: "pdf-forms",
  name: "Fill a PDF",
  about: "Fill in a PDF form.",
  category: "office",
  licence: "MIT",
  author: "Acme",
  version: "",
  platforms: ["linux"],
  commands: ["pdftk"],
  env: [],
  accounts: [],
  requires: "",
  toolsets: [],
  uses: { tools: [], command: false, home: false },
  read: true,
  files: 2,
  bytes: 2048,
  scripts: 1,
  refused: [],
  digest: "d1",
  ...over,
});
const PDF = skill({});
const RECEIPT = skill({
  path: "skills/finance/receipt",
  id: "receipt",
  name: "receipt",
  about: "File a receipt.",
  category: "finance",
  commands: [],
  scripts: 0,
  uses: { tools: ["delegate_task"], command: true, home: false },
});
const HUGE = skill({ path: "skills/office/huge", id: "huge", name: "huge", about: "", refused: ["the skill is over 256 KB in total"] });
const listing = (over: Partial<SkillListing> = {}): SkillListing => ({
  commit: "a".repeat(40),
  read_at: Date.now() / 1000 - 120,
  stale: false,
  skills: [PDF, RECEIPT, HUGE],
  more: 0,
  ...over,
});
const detail = (s: OutsideSkill, over: Partial<OutsideSkillDetail> = {}): OutsideSkillDetail => ({
  ...s,
  source: SOURCE,
  commit: "a".repeat(40),
  contents: [
    { path: "SKILL.md", bytes: 20, lines: 2, flag: "", text: "Do <b>it</b>.\n" },
    { path: "scripts/fill.py", bytes: 14, lines: 1, flag: "script", text: "print('fill')" },
  ],
  ...over,
});

const show = (at = "/library/skills?view=outside") =>
  render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path="/library/skills" element={<SkillsLibrary />} />
        <Route path="/library/skills/:skillId" element={<p>opened</p>} />
      </Routes>
    </MemoryRouter>,
  );
const grid = () => screen.findByTestId("outside-grid");
const cards = async () => within(await grid()).getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
const at = `/library/skills?view=outside&source=hermes-agent&skill=${encodeURIComponent(PDF.path)}`;

beforeEach(() => {
  vi.resetAllMocks();
  api.skillSources.mockResolvedValue({ sources: [SOURCE] });
  api.skillSource.mockResolvedValue({ source: SOURCE, listing: listing() });
  api.refreshSkillSource.mockResolvedValue({ source: SOURCE, listing: listing() });
  api.outsideSkill.mockResolvedValue(detail(PDF));
  api.localSkills.mockResolvedValue({ skills: [] });
});

test("a fresh list is shown without asking the library again; each card says what stands in the way", async () => {
  show();
  expect(await cards()).toEqual(["Fill a PDF", "receipt", "huge"]);
  expect(api.refreshSkillSource).not.toHaveBeenCalled();
  expect(screen.getByTestId(`outside-${PDF.path}`)).toHaveTextContent("needs pdftk");
  expect(screen.getByTestId(`outside-${PDF.path}`)).toHaveTextContent("1 script");
  expect(screen.getByTestId(`outside-${RECEIPT.path}`)).toHaveTextContent("written for Hermes Agent");
  expect(screen.getByTestId(`outside-${HUGE.path}`)).toHaveTextContent("can't be imported");
  expect(screen.getByTestId("outside-read")).toHaveTextContent("Read from commit aaaaaaa, 2 minutes ago.");
});

test.each([null, listing({ stale: true })])("a missing or old list is read again on opening", async (held) => {
  api.skillSource.mockResolvedValue({ source: SOURCE, listing: held });
  show();
  await grid();
  await waitFor(() => expect(api.refreshSkillSource).toHaveBeenCalledTimes(1));
});

test("a failed read keeps the last list, with its age and the reason", async () => {
  api.skillSource.mockResolvedValue({ source: SOURCE, listing: listing({ stale: true }) });
  api.refreshSkillSource.mockRejectedValue(new ApiError(503, "GitHub can't be reached.", {}));
  show();
  expect(await screen.findByRole("alert")).toHaveTextContent("GitHub can't be reached. This is the list from 2 minutes ago.");
  expect(await cards()).toHaveLength(3);
});

test("search and category narrow the list and survive opening a skill", async () => {
  const user = userEvent.setup();
  show();
  await grid();
  await user.selectOptions(screen.getByLabelText("Category"), "office");
  await user.type(screen.getByLabelText("Search this library"), "pdf fill");
  expect(await cards()).toEqual(["Fill a PDF"]);
  await user.click(screen.getByRole("link", { name: "Fill a PDF" }));
  await user.click(await screen.findByRole("link", { name: "All skills in Hermes Agent" }));
  expect(await cards()).toEqual(["Fill a PDF"]);
});

test("a skill shows every file as text and marks its scripts", async () => {
  show(at);
  expect(await screen.findByText("Do <b>it</b>.")).toBeInTheDocument();
  expect(screen.getByText("Script · 14", { exact: false })).toBeInTheDocument();
  expect(screen.getByText("Programs: pdftk")).toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "Written for Hermes Agent" })).toBeNull();
});

test("the import sends the path, the digest and a free ID, and links to the copy", async () => {
  api.localSkills.mockResolvedValue({ skills: [{ id: "pdf-forms", revision: "r", files: {}, editable: true }] });
  api.importOutsideSkill.mockResolvedValue({ id: "pdf-forms-2" });
  const user = userEvent.setup();
  show(at);
  await waitFor(() => expect(screen.getByLabelText("Save as")).toHaveValue("pdf-forms-2"));
  await user.click(screen.getByRole("button", { name: "Import skill" }));
  expect(api.importOutsideSkill).toHaveBeenCalledWith("hermes-agent", PDF.path, "d1", "pdf-forms-2");
  expect(await screen.findByRole("link", { name: "Open it" })).toHaveAttribute("href", "/library/skills/pdf-forms-2");
  expect(screen.getByRole("status")).toHaveTextContent("pdf-forms-2 is in your Library.");
  expect(screen.queryByRole("alert")).toBeNull();
});

test("a copy whose save wasn't confirmed is a warning with the reason, never a plain success", async () => {
  api.importOutsideSkill.mockResolvedValue({ id: "pdf-forms", durable: false, durable_reason: "The directory flush failed." });
  const user = userEvent.setup();
  show(at);
  await waitFor(() => expect(screen.getByLabelText("Save as")).toHaveValue("pdf-forms"));
  await user.click(screen.getByRole("button", { name: "Import skill" }));
  const warning = await screen.findByRole("alert");
  expect(warning).toHaveTextContent("couldn't confirm that it was saved to disk");
  expect(warning).toHaveTextContent("The directory flush failed.");
  expect(screen.queryByText(/pdf-forms is in your Library\./)).toBeNull();
  // The copy exists: it can be opened, and a second import would only make another one.
  expect(within(warning).getByRole("link", { name: "Open it" })).toHaveAttribute("href", "/library/skills/pdf-forms");
  expect(screen.queryByRole("button", { name: "Import skill" })).toBeNull();
  expect(screen.getByLabelText("Save as")).toHaveValue("pdf-forms");
});

test.each([
  ["Not An Id", "Use 1 to 64"],
  ["taken", "You already have a skill with this ID."],
])("%s can't be saved", async (id, why) => {
  api.localSkills.mockResolvedValue({ skills: [{ id: "taken", revision: "r", files: {}, editable: true }] });
  const user = userEvent.setup();
  show(at);
  const field = await screen.findByLabelText("Save as");
  await waitFor(() => expect(field).toBeEnabled());
  await user.clear(field);
  await user.type(field, id);
  expect(screen.getByText(why, { exact: false })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Import skill" })).toBeDisabled();
});

test("a skill that changed is never swapped while it is read; its import is refused, then it is shown anew", async () => {
  const next = { ...PDF, digest: "d2" };
  let refreshed: (v: unknown) => void = () => undefined;
  api.skillSource.mockResolvedValue({ source: SOURCE, listing: listing({ stale: true }) });
  api.refreshSkillSource.mockReturnValue(new Promise((r) => (refreshed = r)));
  api.importOutsideSkill.mockRejectedValueOnce(new ApiError(409, "This skill changed.", { reason: "changed" }));
  const user = userEvent.setup();
  show(at);
  const field = await screen.findByLabelText("Save as");
  await waitFor(() => expect(field).toBeEnabled());
  await user.clear(field);
  await user.type(field, "mine");
  await act(async () => refreshed({ source: SOURCE, listing: listing({ skills: [next] }) }));
  expect(field).toHaveValue("mine");
  expect(api.outsideSkill).toHaveBeenCalledTimes(1);

  api.outsideSkill.mockResolvedValue(detail(next));
  await user.click(screen.getByRole("button", { name: "Import skill" }));
  expect(api.importOutsideSkill).toHaveBeenLastCalledWith("hermes-agent", PDF.path, "d1", "mine");
  expect(await screen.findByRole("alert")).toHaveTextContent("This skill changed since you read it.");
  api.importOutsideSkill.mockResolvedValue({ id: "mine" });
  await user.click(screen.getByRole("button", { name: "Import skill" }));
  expect(api.importOutsideSkill).toHaveBeenLastCalledWith("hermes-agent", PDF.path, "d2", "mine");
});

test("when your own skills can't be read, the import says so and can be tried again", async () => {
  api.localSkills.mockRejectedValueOnce(new ApiError(503, "The Library is busy.", {}));
  const user = userEvent.setup();
  show(at);
  expect(await screen.findByRole("alert")).toHaveTextContent("The Library is busy.");
  expect(screen.getByRole("button", { name: "Import skill" })).toBeDisabled();
  await user.click(within(screen.getByRole("alert")).getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(screen.getByRole("button", { name: "Import skill" })).toBeEnabled());
});

test("a skill the Library can't keep says why and offers no import", async () => {
  api.outsideSkill.mockResolvedValue(
    detail(PDF, {
      refused: ["form.pdf is binary"],
      contents: [{ path: "form.pdf", bytes: 5, flag: "binary", text: null }],
    }),
  );
  show(at);
  expect(await screen.findByRole("region", { name: "This skill can't be imported" })).toHaveTextContent("form.pdf is binary");
  expect(screen.queryByRole("button", { name: "Import skill" })).toBeNull();
});

test("a skill written for the library's own agent says what may be missing", async () => {
  api.outsideSkill.mockResolvedValue(detail(RECEIPT));
  show(`/library/skills?view=outside&source=hermes-agent&skill=${encodeURIComponent(RECEIPT.path)}`);
  const note = await screen.findByRole("region", { name: "Written for Hermes Agent" });
  expect(note).toHaveTextContent("Written for Hermes Agent");
  expect(note).toHaveTextContent("delegate_task");
  expect(note).toHaveTextContent("It runs the hermes command.");
});

test("a copy already in the Library is marked", async () => {
  api.localSkills.mockResolvedValue({
    skills: [
      { id: "mine", revision: "r", files: {}, editable: true, repo_origin: { url: SOURCE.url, commit: "b".repeat(40), path: PDF.path, unverified: true } },
    ],
  });
  show();
  await grid();
  await waitFor(() => expect(within(screen.getByTestId(`outside-${PDF.path}`)).getByTestId("in-your-library")).toBeInTheDocument());
  expect(within(screen.getByTestId(`outside-${RECEIPT.path}`)).queryByTestId("in-your-library")).toBeNull();
});
