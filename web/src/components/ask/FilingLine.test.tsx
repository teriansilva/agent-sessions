/** What HQ filed into the Commander's storage (#2875) is one line that says where it went and in
 *  which account, also when all went well: a helper account's files land out of his sight. */
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { expect, test, vi } from "vitest";

import type { AskOperationCard } from "../../types/api";
import { OperationCard } from "./AskCards";

const WHERE = "Filed: Accounting / 2027 / Water bill.pdf, account “jordan” on cloud.example.com.";
const filed: AskOperationCard = {
  action_id: "d".repeat(32),
  kind: "operation",
  op: "storage.upload",
  risk: "external",
  label: "File a document",
  verb: "File it",
  title: "Water bill.pdf",
  text: "Puts Water bill.pdf into Accounting / 2027.",
  needs: [],
  state: "done",
  summary: WHERE,
  reason: "",
  can_confirm: false,
  can_dismiss: false,
  decided_by: "hq",
  line: true,
  can_undo: true,
};

const outcome = (over: Partial<AskOperationCard>) => {
  const { unmount } = render(
    <MemoryRouter>
      <OperationCard
        p={{ ...filed, ...over }}
        deciding={false}
        error={null}
        onConfirm={vi.fn()}
        onDismiss={vi.fn()}
        onUndo={vi.fn()}
      />
    </MemoryRouter>,
  );
  const said = screen.getByTestId("ask-act-line-outcome").textContent;
  unmount();
  return said;
};

test("a filed document's line names the folder and the account; other lines stay short", () => {
  expect(outcome({})).toBe(WHERE);
  expect(outcome({ undone: true, can_undo: undefined })).toBe("Undone");
  expect(outcome({ summary: "" })).toBe("Done");
  expect(outcome({ op: "project.rename", summary: "Renamed." })).toBe("Done");
});
