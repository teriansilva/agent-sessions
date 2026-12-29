/** HQ's gallery card (#2731): the setup form's confirmation as a card. The answers are shown by
 *  the item's own questions, the building blocks and the lines are the installer's own, a card
 *  proposed after untrusted text says so, Confirm waits for all of it, and a done card links to
 *  the automation. */
import { render, screen, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";

import { api } from "../../lib/api";
import { automationPath, workflowPath } from "../../lib/routes";
import type { AskLibraryContent, AskOperationCard } from "../../types/api";
import { OperationCard } from "./AskCards";

vi.mock("../../lib/api", () => ({
  ApiError: class ApiError extends Error {
    status = 0;
  },
  api: { askProposalContent: vi.fn() },
}));

const LINES = [
  "Create a project “Watch a price” in /home/operator/projects/watch-a-price-3f9a1c20.",
  "Starts a session every day at 08:00.",
  "A run is stopped after 30 minutes. Tokens per run are not limited.",
  "Run once now, then on its schedule.",
];
const INSTALL: Extract<AskLibraryContent, { kind: "workflow" }> = {
  kind: "workflow",
  answers: [
    { label: "What should I watch?", value: ["gpu 5080", "https://shop.example/item"] },
    { label: "How often?", value: "daily 08:00" },
  ],
  project: null,
  blocks: [
    { kind: "automation", name: "Watch a price", detail: "Starts one session per run.", new: true },
    { kind: "template", name: "Watch a price", detail: "The instructions.", new: true },
    { kind: "specialist", name: "Researcher", detail: "Version 2.", new: false },
    { kind: "project", name: "Watch a price", detail: "/home/operator/projects/watch", new: true },
  ],
  lines: LINES,
  after_untrusted: false,
};

const card: AskOperationCard = {
  action_id: "c".repeat(32),
  kind: "operation",
  op: "workflow.install",
  risk: "external",
  label: "Set up workflow",
  verb: "Set up and run now",
  title: "Watch a price",
  text: "Sets up the building blocks below with your answers and turns the automation on.",
  needs: [],
  state: "pending",
  summary: "",
  reason: "",
  can_confirm: true,
  can_dismiss: true,
  content: true,
};

function show(p: AskOperationCard) {
  return render(
    <MemoryRouter>
      <OperationCard p={p} deciding={false} error={null} onConfirm={vi.fn()} onDismiss={vi.fn()} />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.mocked(api.askProposalContent).mockReset();
  vi.mocked(api.askProposalContent).mockResolvedValue(INSTALL);
});

test("the card shows the answers, the building blocks and the installer's lines", async () => {
  show(card);
  // Until its content is on screen, the card offers no confirmation.
  expect(screen.getByTestId("ask-operation-confirm")).toBeDisabled();
  const body = await screen.findByTestId("ask-workflow");
  const answers = within(body).getAllByTestId("ask-workflow-answer");
  expect(answers).toHaveLength(2);
  expect(answers[0]).toHaveTextContent("What should I watch?");
  expect(answers[0]).toHaveTextContent("gpu 5080");
  expect(answers[0]).toHaveTextContent("https://shop.example/item");
  expect(answers[1]).toHaveTextContent("daily 08:00");
  expect(within(body).queryByTestId("ask-workflow-project")).toBeNull();
  // "What this sets up": the setup form's own list, each block new or yours already.
  const blocks = within(within(body).getByRole("list", { name: "What this sets up" })).getAllByRole("listitem");
  expect(blocks.map((b) => b.getAttribute("data-kind"))).toEqual(["automation", "template", "specialist", "project"]);
  expect(blocks[0]).toHaveTextContent("Automation");
  expect(blocks[0]).toHaveTextContent("new · Workflows → Automations");
  expect(blocks[2]).toHaveTextContent("Researcher");
  expect(blocks[2]).toHaveTextContent("yours already · used as it is");
  const lines = within(within(body).getByTestId("ask-workflow-lines")).getAllByRole("listitem");
  expect(lines.map((li) => li.textContent)).toEqual(LINES);
  expect(within(body).queryByTestId("ask-workflow-untrusted")).toBeNull();
  expect(screen.getByTestId("ask-operation")).toHaveTextContent("Workflow");
  expect(screen.getByTestId("ask-operation")).toHaveTextContent("Runs agents unattended");
  const confirm = screen.getByTestId("ask-operation-confirm");
  expect(confirm).toBeEnabled();
  expect(confirm).toHaveTextContent("Set up and run now");
});

test("a mission item's card names its project and says each run is approved", async () => {
  vi.mocked(api.askProposalContent).mockResolvedValue({
    ...INSTALL,
    answers: [{ label: "How often?", value: "weekly mon 08:00" }],
    project: { name: "Market" },
    blocks: [
      { kind: "automation", name: "Reviewed research brief", detail: "Prepares one mission per run.", new: true },
      { kind: "playbook", name: "Research brief", detail: "Deployed in “Market”.", new: false },
    ],
    lines: ["Each run prepares a mission. No agent starts until you approve it on its card."],
  });
  show({ ...card, verb: "Set up", title: "Reviewed research brief", per_run_approval: true });
  const body = await screen.findByTestId("ask-workflow");
  expect(within(body).getByTestId("ask-workflow-project")).toHaveTextContent("Market");
  expect(within(body).getByTestId("ask-workflow-lines")).toHaveTextContent("No agent starts until you approve it");
  expect(screen.getByTestId("ask-operation")).toHaveTextContent("Approval per run");
  expect(screen.getByTestId("ask-operation")).not.toHaveTextContent("Runs agents unattended");
  expect(screen.getByTestId("ask-operation-confirm")).toHaveTextContent("Set up");
});

test("a card proposed after HQ read untrusted text says so above the answers", async () => {
  vi.mocked(api.askProposalContent).mockResolvedValue({ ...INSTALL, after_untrusted: true });
  show(card);
  const note = await screen.findByTestId("ask-workflow-untrusted");
  expect(note).toHaveTextContent("Check the answers.");
  expect(note).toHaveTextContent("may come from that text, not from you");
  const answers = screen.getByTestId("ask-workflow-answers");
  expect(note.compareDocumentPosition(answers) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
});

test("a text answer is rendered as text, never as markup", async () => {
  vi.mocked(api.askProposalContent).mockResolvedValue({
    ...INSTALL,
    answers: [{ label: "Topic", value: "<img src=x onerror=alert(1)>" }],
  });
  show(card);
  const row = await screen.findByTestId("ask-workflow-answer");
  expect(row).toHaveTextContent("<img src=x onerror=alert(1)>");
  expect(row.querySelector("img")).toBeNull();
});

test("a done card links to the automation; an unfinished one to its setup; a failed one nowhere", () => {
  const made = { id: "ab12cd34ef56ab78", automation_id: "0123456789abcdef" };
  const done = { ...card, state: "done" as const, summary: "Set up and switched on.", workflow: made };
  const { unmount } = show(done);
  const open = screen.getByTestId("ask-workflow-open");
  expect(open).toHaveAttribute("href", automationPath(made.automation_id));
  expect(open).toHaveTextContent("Open the automation");
  unmount();
  const partly = show({ ...done, state: "partly_done", summary: "Its setup stopped part-way." });
  expect(screen.queryByTestId("ask-workflow-open")).toBeNull();
  const go = screen.getByTestId("ask-workflow-continue");
  expect(go).toHaveAttribute("href", workflowPath(made.id));
  expect(go).toHaveTextContent("Continue setup");
  partly.unmount();
  show({ ...done, state: "failed", workflow: undefined, summary: "Nothing was set up." });
  expect(screen.queryByTestId("ask-workflow-open")).toBeNull();
  expect(screen.queryByTestId("ask-workflow-continue")).toBeNull();
  expect(screen.getByTestId("ask-operation-outcome")).toHaveTextContent("Nothing was set up.");
});

test("a setup HQ ran itself offers Undo on its card; an undone one says so (#2792)", () => {
  const made = { id: "ab12cd34ef56ab78", automation_id: "0123456789abcdef" };
  const ran = {
    ...card,
    state: "done" as const,
    summary: "Set up and switched on.",
    workflow: made,
    decided_by: "hq" as const,
    line: true,
    can_undo: true,
  };
  const onUndo = vi.fn();
  const { unmount } = render(
    <MemoryRouter>
      <OperationCard
        p={ran}
        deciding={false}
        error={null}
        onConfirm={vi.fn()}
        onDismiss={vi.fn()}
        onUndo={onUndo}
      />
    </MemoryRouter>,
  );
  // A setup keeps its card for what it links to, and the Undo is on it.
  expect(screen.getByTestId("ask-workflow-open")).toBeInTheDocument();
  screen.getByTestId("ask-operation-undo").click();
  expect(onUndo).toHaveBeenCalledTimes(1);
  unmount();
  show({ ...ran, can_undo: undefined, undone: true });
  expect(screen.queryByTestId("ask-operation-undo")).toBeNull();
  expect(screen.getByTestId("ask-operation-undone")).toHaveTextContent("Undone");
});
