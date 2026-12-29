/** Project → General → What HQ sends here (#2728): the Commander's description saves through the
 *  project PATCH, a learned topic is forgotten by its id, and an empty project says when HQ asks. */
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, ApiError } from "../../lib/api";
import type { ProjectEntity } from "../../types/api";
import { HANDLES_MAX, ProjectRouting } from "./ProjectRouting";

vi.mock("../../lib/api", async (orig) => {
  const actual = await orig<typeof import("../../lib/api")>();
  return { ...actual, api: { patchProject: vi.fn() } };
});

const patch = vi.mocked(api.patchProject);

function ent(over: Partial<ProjectEntity> = {}): ProjectEntity {
  return {
    id: "p-1",
    name: "Rent",
    color: "",
    folders: ["/home/operator/rent"],
    default_folder: "/home/operator/rent",
    archived: false,
    created_at: 0,
    session_count: 0,
    ...over,
  };
}

beforeEach(() => {
  patch.mockReset();
  patch.mockResolvedValue({} as never);
});
afterEach(cleanup);

test("an empty project says nothing is learned and saves a description", async () => {
  const reload = vi.fn().mockResolvedValue(undefined);
  render(<ProjectRouting entity={ent()} onChanged={reload} />);
  expect(screen.getByTestId("project-learned-empty")).toHaveTextContent("Nothing learned yet");
  // The question has no Remember box (#2728): an answer naming this project is remembered.
  expect(screen.getByTestId("project-learned-empty")).toHaveTextContent(
    "If your answer names this project, HQ remembers it here.",
  );
  expect(screen.getByTestId("project-learned-empty")).not.toHaveTextContent("Remember”");
  const save = screen.getByRole("button", { name: "Save" });
  expect(save).toBeDisabled();
  const box = screen.getByLabelText("What this project handles");
  expect(box).toHaveAttribute("maxLength", String(HANDLES_MAX));
  await userEvent.type(box, "Receipts and letters");
  expect(screen.getByText(`20 / ${HANDLES_MAX}`)).toBeInTheDocument();
  await userEvent.click(save);
  await waitFor(() => expect(patch).toHaveBeenCalledWith("p-1", { handles: "Receipts and letters" }));
  expect(reload).toHaveBeenCalled();
});

test("learned topics are listed and Forget names the one it removes", async () => {
  const entity = ent({
    handles: "Receipts",
    learned: [
      { id: "lr-0000000000aa", about: "swb contracts", at: 1_766_000_000 },
      { id: "lr-0000000000bb", about: "water meter readings", at: 0 },
    ],
  });
  render(<ProjectRouting entity={entity} onChanged={vi.fn().mockResolvedValue(undefined)} />);
  expect(screen.getByLabelText("What this project handles")).toHaveValue("Receipts");
  expect(screen.getByRole("list", { name: "Topics HQ sends to Rent" })).toHaveTextContent("swb contracts");
  await userEvent.click(screen.getByRole("button", { name: "Forget water meter readings" }));
  await waitFor(() => expect(patch).toHaveBeenCalledWith("p-1", { forget_learned: "lr-0000000000bb" }));
});

test("a refused save shows the server's reason and keeps the text", async () => {
  patch.mockRejectedValueOnce(new ApiError(422, "handles must be plain text"));
  render(<ProjectRouting entity={ent()} onChanged={vi.fn().mockResolvedValue(undefined)} />);
  await userEvent.type(screen.getByLabelText("What this project handles"), "x");
  await userEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(await screen.findByTestId("project-routing-error")).toHaveTextContent("handles must be plain text");
  expect(screen.getByLabelText("What this project handles")).toHaveValue("x");
});
