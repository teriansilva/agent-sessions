import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import type { PublicSnapshot, VisitorShare } from "./publicApi";

// The name step (#2759): a visitor is asked their name in a dialog, never in the composer's place.

const api = vi.hoisted(() => ({
  setName: vi.fn(),
  turn: vi.fn(),
  interrupt: vi.fn(),
  sendNow: vi.fn(),
  upload: vi.fn(),
}));
vi.mock("./publicApi", async (orig) => ({
  ...(await orig<typeof import("./publicApi")>()),
  publicApi: api,
}));

const { PublicError } = await import("./publicApi");
const { Composer } = await import("./Composer");

function share(over: Partial<VisitorShare> = {}): VisitorShare {
  return {
    link: "LINK-A",
    kind: "api",
    mode: "send",
    title: "Fix the auth redirect loop",
    expires_at: null,
    name: "Alex",
    name_required: false,
    ...over,
  };
}

function snap(): PublicSnapshot {
  return {
    link: "LINK-A",
    revision: 1,
    event_cursor: 1,
    state: "idle",
    active_turn: null,
    turns: [],
    omitted_turns: 0,
    pending_requests: [],
    read_only: false,
    images: false,
    can_send: true,
    mission_held: false,
  };
}

/** The viewer's side: the share lives in state, so a saved name re-renders the composer. */
function Harness({ initial }: { initial: VisitorShare }) {
  const [current, setCurrent] = useState(initial);
  return (
    <Composer
      share={current}
      csrf="c1"
      snap={snap()}
      onShare={setCurrent}
      onSent={async () => {}}
      onRecheck={async () => {}}
      refused={() => false}
    />
  );
}

const dialog = () => screen.getByTestId("share-name-form-dialog");
const box = () => screen.getByLabelText("Message the agent");

beforeEach(() => {
  Object.values(api).forEach((f) => f.mockReset());
});

describe("the guest", () => {
  test("sees no text field until named: only the guest bar, and Join opens the dialog without a request", async () => {
    render(<Harness initial={share({ name: null, name_required: true })} />);
    const bar = screen.getByTestId("share-guest-bar");
    expect(bar).toHaveTextContent("You’re watching as a guest");
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);
    expect(screen.queryByLabelText("Message the agent")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Join to write" }));
    const d = dialog();
    expect(within(d).getByRole("heading", { name: "Who’s writing?" })).toBeInTheDocument();
    // The one text field on the page is the dialog's, and it has focus.
    expect(screen.getAllByRole("textbox")).toEqual([within(d).getByLabelText("Your name")]);
    expect(within(d).getByLabelText("Your name")).toHaveFocus();
    expect(within(d).getByRole("button", { name: "Continue" })).toBeDisabled();
    expect(api.setName).not.toHaveBeenCalled();
  });

  test("Continue saves the name, closes the dialog and lands in the message box", async () => {
    render(<Harness initial={share({ name: null, name_required: true })} />);
    api.setName.mockResolvedValueOnce({ share: share({ name: "Ada" }) });
    await userEvent.click(screen.getByRole("button", { name: "Join to write" }));
    await userEvent.type(within(dialog()).getByLabelText("Your name"), "Ada");
    await userEvent.click(within(dialog()).getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(box()).toHaveFocus());
    expect(api.setName).toHaveBeenCalledWith("c1", "Ada");
    expect(screen.queryByTestId("share-name-form-dialog")).toBeNull();
    expect(screen.getByTestId("share-composer")).toHaveTextContent("Sending as Ada");
  });

  test("Cancel and Escape close it, send nothing and give focus back to Join", async () => {
    render(<Harness initial={share({ name: null, name_required: true })} />);
    const join = screen.getByRole("button", { name: "Join to write" });
    await userEvent.click(join);
    await userEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByTestId("share-name-form-dialog")).toBeNull();
    await waitFor(() => expect(join).toHaveFocus());

    await userEvent.click(join);
    // Escape is the browser's `cancel` on a modal <dialog>.
    fireEvent(dialog(), new Event("cancel", { cancelable: true }));
    expect(screen.queryByTestId("share-name-form-dialog")).toBeNull();
    await waitFor(() => expect(join).toHaveFocus());
    expect(api.setName).not.toHaveBeenCalled();
  });

  test("a refused name (422) and a network failure stay in the dialog", async () => {
    render(<Harness initial={share({ name: null, name_required: true })} />);
    await userEvent.click(screen.getByRole("button", { name: "Join to write" }));
    const field = within(dialog()).getByLabelText("Your name");
    await userEvent.type(field, "Ada");
    api.setName.mockRejectedValueOnce(new PublicError(422, "that name can’t be used"));
    await userEvent.click(within(dialog()).getByRole("button", { name: "Continue" }));
    expect(await within(dialog()).findByRole("alert")).toHaveTextContent("that name can’t be used");
    expect(field).toHaveAttribute("aria-invalid", "true");

    api.setName.mockRejectedValueOnce(new PublicError(0, "offline"));
    await userEvent.click(within(dialog()).getByRole("button", { name: "Continue" }));
    expect(await within(dialog()).findByRole("alert")).toHaveTextContent("Couldn’t save your name");
    expect(screen.getByTestId("share-guest-bar")).toBeInTheDocument();
  });

  test("a save that answers after Cancel applies the name but moves no focus and opens nothing", async () => {
    render(<Harness initial={share({ name: null, name_required: true })} />);
    let answer!: (v: { share: VisitorShare }) => void;
    api.setName.mockReturnValueOnce(new Promise((r) => (answer = r)));
    const join = screen.getByRole("button", { name: "Join to write" });
    await userEvent.click(join);
    await userEvent.type(within(dialog()).getByLabelText("Your name"), "Ada");
    await userEvent.click(within(dialog()).getByRole("button", { name: "Continue" }));
    expect(within(dialog()).getByRole("status")).toHaveTextContent("Saving your name");
    await userEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(join).toHaveFocus());
    await act(async () => answer({ share: share({ name: "Ada" }) }));
    // The server set it, so the composer is there, but the visitor's focus is where they left it.
    expect(screen.getByTestId("share-composer")).toHaveTextContent("Sending as Ada");
    expect(screen.queryByTestId("share-name-form-dialog")).toBeNull();
    expect(box()).not.toHaveFocus();
  });
});

describe("change name", () => {
  test("opens the same dialog prefilled; the draft survives Cancel; a same-name save still lands in the box", async () => {
    render(<Harness initial={share({ name: "Anna" })} />);
    await userEvent.type(box(), "can you also check the weekly job?");
    const change = screen.getByRole("button", { name: "change name" });
    await userEvent.click(change);
    expect(within(dialog()).getByRole("heading", { name: "Change your name" })).toBeInTheDocument();
    expect(within(dialog()).getByLabelText("Your name")).toHaveValue("Anna");
    await userEvent.click(within(dialog()).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(change).toHaveFocus());
    expect(box()).toHaveValue("can you also check the weekly job?");

    // The same name again: nothing about the name changes, focus still goes to the box.
    api.setName.mockResolvedValueOnce({ share: share({ name: "Anna" }) });
    await userEvent.click(change);
    await userEvent.click(within(dialog()).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(box()).toHaveFocus());
    expect(box()).toHaveValue("can you also check the weekly job?");
  });

  test("'enter your name first' on a send returns to the guest bar without opening the dialog", async () => {
    render(<Harness initial={share({ name: "Anna" })} />);
    await userEvent.type(box(), "hi");
    api.turn.mockRejectedValueOnce(new PublicError(403, "enter your name first"));
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(await screen.findByTestId("share-guest-bar")).toBeInTheDocument();
    expect(screen.queryByTestId("share-name-form-dialog")).toBeNull();
  });
});
