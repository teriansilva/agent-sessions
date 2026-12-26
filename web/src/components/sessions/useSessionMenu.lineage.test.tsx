import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, expect, test, vi } from "vitest";
import { api, ApiError } from "../../lib/api";
import { LINEAGE_CHANGED_EVENT } from "../../lib/lineageEvents";
import type { Session } from "../../types/api";
import { SessionMenuHost } from "./SessionMenuHost";

/** "Make main session" is one tap with no dialog of its own (#2719). A refused write must say so,
 *  with the server's reason and a retry, instead of failing without a word (Hermes on PR #2722). */

const SUBAGENT: Session = {
  id: "claude:s2",
  engine: "claude",
  uuid: "s2",
  short_uuid: "s2",
  cwd: "/home/u/proj",
  project: { kind: "folder", id: "/home/u/proj", name: "/home/u/proj" },
  last_mtime: 1_700_000_000,
  first_user_message: "",
  title: "A subagent",
  sticky: false,
  archived: false,
  ai_summary: "",
  mission: null,
  parent_key: "claude:s1",
};

const handlers = {
  onToggleArchive: vi.fn(async () => {}),
  onToggleFavorite: vi.fn(async () => {}),
  onSetProject: vi.fn(async () => {}),
  onRename: vi.fn(async () => {}),
  onSetTag: vi.fn(async () => {}),
};

afterEach(() => vi.restoreAllMocks());

function renderMenu(onDone = () => {}) {
  return render(
    <MemoryRouter>
      <SessionMenuHost
        session={SUBAGENT}
        anchor={{ element: document.body }}
        handlers={handlers}
        onMenuClose={() => {}}
        onDone={onDone}
        reviewInFlight={false}
      />
    </MemoryRouter>,
  );
}

test("a refused Make main session shows the server's reason, and Try again retries it", async () => {
  const call = vi
    .spyOn(api, "setSessionParent")
    .mockRejectedValueOnce(new ApiError(503, "Session lineage is unreadable; try again shortly."))
    .mockResolvedValueOnce({ id: SUBAGENT.id, parent_key: null });
  const changed = vi.fn();
  window.addEventListener(LINEAGE_CHANGED_EVENT, changed);
  const onDone = vi.fn();
  renderMenu(onDone);

  fireEvent.click(screen.getByRole("menuitem", { name: "Make this a main session" }));
  const notice = await screen.findByTestId("make-main-error");
  expect(notice).toHaveTextContent("Couldn’t make it a main session");
  expect(notice).toHaveTextContent("Session lineage is unreadable; try again shortly.");
  expect(call).toHaveBeenLastCalledWith(SUBAGENT.id, null);
  expect(changed).not.toHaveBeenCalled();
  // The host stays mounted while the notice is open.
  expect(onDone).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.queryByTestId("make-main-error")).toBeNull());
  expect(call).toHaveBeenCalledTimes(2);
  expect(changed).toHaveBeenCalledTimes(1);
  window.removeEventListener(LINEAGE_CHANGED_EVENT, changed);
});

test("Close dismisses the notice and writes nothing more", async () => {
  const call = vi
    .spyOn(api, "setSessionParent")
    .mockRejectedValueOnce(new ApiError(404, "Session not found"));
  renderMenu();
  fireEvent.click(screen.getByRole("menuitem", { name: "Make this a main session" }));
  const notice = await screen.findByTestId("make-main-error");
  expect(notice).toHaveTextContent("Session not found");
  // The text action, not the ✕ in the corner (both are named Close).
  fireEvent.click(within(notice).getByText("Close", { selector: "button" }));
  await waitFor(() => expect(screen.queryByTestId("make-main-error")).toBeNull());
  expect(call).toHaveBeenCalledTimes(1);
});
