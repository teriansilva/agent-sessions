/** HQ's routing question (#2728): asked in plain words in the conversation, never a card with
 *  buttons or a Remember box; the Commander answers by writing back, and the line under the
 *  question says what the answer did. */
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";
import type { AskQuestionCard } from "../../types/api";
import { QuestionCard } from "./AskCards";

afterEach(cleanup);

function routed(over: Partial<AskQuestionCard> = {}): AskQuestionCard {
  return {
    question_id: "q1",
    question: "Is the contract for the rental house or private papers?",
    options: [],
    allow_text: true,
    answered: false,
    route: {
      about: "utility contracts",
      projects: [
        { id: "p-0a1b2c3d", name: "Rental house", color: "#2a9d8f" },
        { id: "p-4e5f6a7b", name: "Private papers", color: "" },
      ],
      files: ["contract.pdf"],
    },
    ...over,
  };
}

function renderCard(ask: AskQuestionCard) {
  const onAnswer = vi.fn();
  render(
    <MemoryRouter>
      <QuestionCard ask={ask} disabled={false} onAnswer={onAnswer} />
    </MemoryRouter>,
  );
  return onAnswer;
}

test("under HQ's plain question: only the files it takes along, and nothing to tap", () => {
  renderCard(routed());
  // The question is HQ's own answer text above this line; it is never repeated here.
  expect(screen.queryByText("Is the contract for the rental house or private papers?")).toBeNull();
  expect(screen.getByTestId("ask-route-files").textContent).toBe(
    "Your answer takes along: contract.pdf",
  );
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull(); // the Commander answers in the composer
  expect(screen.queryByText("Where does it go?")).toBeNull();
});

test("an open question without files adds nothing under HQ's words", () => {
  const ask = routed();
  ask.route!.files = [];
  const { container } = render(
    <MemoryRouter>
      <QuestionCard ask={ask} disabled={false} onAnswer={vi.fn()} />
    </MemoryRouter>,
  );
  expect(container.textContent).toBe("");
});

test("an answer that was remembered says so and links to the project", () => {
  const ask = routed({ answered: true });
  ask.route!.outcome = { project_id: "p-0a1b2c3d", remembered: true, dropped: ["photo.jpg"] };
  renderCard(ask);
  expect(screen.queryByTestId("ask-route-files")).toBeNull();
  expect(screen.getByText("Remembered: utility contracts → Rental house")).toBeTruthy();
  const link = screen.getByRole("link", { name: "Change in project settings" });
  expect(link.getAttribute("href")).toBe("/projects/p-0a1b2c3d");
  expect(screen.getByText("Could no longer go along: photo.jpg")).toBeTruthy();
});

test("a pick that was not remembered says only what was picked, never that it was sent", () => {
  // The answer records the pick; whether anything reached the project is HQ's next turn.
  const ask = routed({ answered: true });
  ask.route!.outcome = { project_id: "p-4e5f6a7b", remembered: false, dropped: [] };
  renderCard(ask);
  expect(screen.getByText("Your answer: Private papers. Not remembered.")).toBeTruthy();
  expect(screen.queryByText(/Sent to/)).toBeNull();
});

test("an answer naming none of the projects remembers nothing", () => {
  const ask = routed({ answered: true });
  ask.route!.outcome = { project_id: null, remembered: false, dropped: [] };
  renderCard(ask);
  expect(screen.getByText("Not remembered: your answer named none of these projects.")).toBeTruthy();
});

test("a plain question keeps the plain card", () => {
  renderCard({ ...routed(), options: ["Yes", "No"], route: undefined });
  expect(screen.getByText("Question")).toBeTruthy();
  expect(screen.getAllByTestId("ask-question-option")).toHaveLength(2);
});
