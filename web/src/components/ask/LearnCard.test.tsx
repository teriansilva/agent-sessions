/** What HQ kept (#2729, N1–N7 on #2494): one line, never a card to confirm, with the words, Open
 *  in Memory and Undo. Undo acts at once and forgets only the note this entry saved (its turn), at
 *  the revision just read; anything else reads "Already gone". */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, expect, test, vi } from "vitest";

import { api, ApiError } from "../../lib/api";
import type { AskOperationCard } from "../../types/api";
import { OperationCard } from "./AskCards";

vi.mock("../../lib/api", () => ({
  ApiError: class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  },
  api: { memoryNote: vi.fn(), deleteMemoryNote: vi.fn() },
}));

const TURN = "0b3a1c5e-2f0d-4e5a-9c1b-7d6e5f4a3b21";
const QUOTE = "Be practical, not legalistic.";
const card = (over: Partial<AskOperationCard> = {}): AskOperationCard => ({
  action_id: "c".repeat(32),
  kind: "operation",
  op: "learn.rule",
  risk: "reversible",
  label: "Save as standing rule",
  verb: "Save rule",
  title: "Be practical",
  text: "Saves your words as a standing rule.",
  needs: [],
  state: "done",
  summary: "Standing rule saved.",
  reason: "",
  can_confirm: false,
  can_dismiss: false,
  decided_by: "hq",
  quote: QUOTE,
  memory: { scope: "_hq", slug: "be-practical", rule: true, turn: TURN },
  ...over,
});
const saved = (source = `ask_${"a".repeat(32)}/${TURN}`) => ({
  slug: "be-practical",
  revision: 3,
  source: { kind: "learned", source, quote: QUOTE },
});

function show(p: AskOperationCard) {
  render(
    <MemoryRouter>
      <OperationCard p={p} deciding={false} error={null} onConfirm={vi.fn()} onDismiss={vi.fn()} />
    </MemoryRouter>,
  );
}

async function forget() {
  await userEvent.click(screen.getByTestId("ask-learn-undo"));
}

beforeEach(() => {
  vi.mocked(api.memoryNote).mockReset();
  vi.mocked(api.deleteMemoryNote).mockReset();
});

test("a kept rule is one line: what was kept, the words and the note; no card", () => {
  show(card());
  expect(screen.queryByTestId("ask-operation")).toBeNull();
  const line = screen.getByTestId("ask-learn-line");
  expect(line).toHaveTextContent("Kept as a standing rule");
  expect(screen.getByTestId("ask-learn-quote")).toHaveTextContent(QUOTE);
  expect(screen.getByTestId("ask-learn-open")).toHaveAttribute(
    "href",
    "/library/memory?project=_hq&note=be-practical",
  );
  expect(screen.queryByRole("button", { name: /confirm|keep|forget/i })).toBeNull();
});

test("Undo asks nothing: one tap reads the note and forgets it", async () => {
  vi.mocked(api.memoryNote).mockResolvedValue(saved() as never);
  vi.mocked(api.deleteMemoryNote).mockResolvedValue(undefined as never);
  show(card({ op: "learn.note", memory: { scope: "_hq", slug: "be-practical", rule: false, turn: TURN } }));
  expect(screen.getByTestId("ask-learn-line")).toHaveTextContent("Kept as a note");
  await userEvent.click(screen.getByTestId("ask-learn-undo"));
  expect(screen.queryByRole("group")).toBeNull();
  expect(await screen.findByTestId("ask-learn-undone")).toHaveTextContent(/Undone.*no longer in memory/);
});

test("a learn still waiting is drawn as a card with the words", () => {
  show(card({ state: "pending", decided_by: undefined, can_confirm: true, memory: undefined }));
  expect(screen.getByTestId("ask-operation")).toBeInTheDocument();
  expect(screen.queryByTestId("ask-learn-line")).toBeNull();
  expect(screen.getByTestId("ask-learn-quote")).toHaveTextContent(QUOTE);
});

test("Undo forgets the note this card saved, at the revision it just read", async () => {
  vi.mocked(api.memoryNote).mockResolvedValue(saved() as never);
  vi.mocked(api.deleteMemoryNote).mockResolvedValue(undefined as never);
  show(card());
  await forget();
  expect(await screen.findByTestId("ask-learn-undone")).toHaveTextContent(/Undone.*no longer follows/);
  expect(api.deleteMemoryNote).toHaveBeenCalledWith("_hq", "be-practical", 3);
});

test("a note that took the name later is not forgotten: Already gone", async () => {
  vi.mocked(api.memoryNote).mockResolvedValue(saved(`ask_${"a".repeat(32)}/another-turn`) as never);
  show(card());
  await forget();
  expect(await screen.findByTestId("ask-learn-undone")).toHaveTextContent(/Already gone.*Nothing changed/);
  expect(api.deleteMemoryNote).not.toHaveBeenCalled();
});

test("a note already forgotten reads Already gone", async () => {
  vi.mocked(api.memoryNote).mockRejectedValue(new ApiError(404, "not a note"));
  show(card());
  await forget();
  expect(await screen.findByTestId("ask-learn-undone")).toHaveAttribute("data-result", "gone");
});

test("a note changed between the read and the forget is kept, and says so", async () => {
  vi.mocked(api.memoryNote).mockResolvedValue(saved() as never);
  vi.mocked(api.deleteMemoryNote).mockRejectedValue(new ApiError(409, "note changed"));
  show(card());
  await forget();
  expect(await screen.findByTestId("ask-learn-error")).toHaveTextContent(/changed just now/);
  expect(screen.getByTestId("ask-learn-undo")).toBeInTheDocument();
});

test("a failed learn is one line with its reason and the notebook, never Undo", () => {
  show(
    card({
      state: "failed",
      decided_by: undefined,
      summary: "HQ already has 20 standing rules; forget one first. Nothing changed.",
    }),
  );
  expect(screen.queryByTestId("ask-learn-undo")).toBeNull();
  expect(screen.getByTestId("ask-learn-detail")).toHaveTextContent(/20 standing rules/);
  expect(screen.getByTestId("ask-learn-open")).toHaveAttribute("href", "/library/memory?project=_hq");
});
