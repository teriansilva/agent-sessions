import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import type { CallSnapshot } from "../components/call/callClient";
import { IDLE } from "../components/call/callClient";
import { PublicCallBar, PublicCallButton } from "./PublicCall";
import { publicEndedText, type PublicCallHandle } from "./usePublicCall";

// #2518 P3: a link's Call button and call bar. The button is drawn only when the link offers calls
// (the snapshot's `calls`), and says why it can't start: busy, spent, or no name yet.

function handle(over: Partial<CallSnapshot> = {}): PublicCallHandle {
  return {
    snap: { ...IDLE, ...over },
    start: vi.fn(),
    end: vi.fn(),
    setMuted: vi.fn(),
    dismiss: vi.fn(),
  };
}

beforeEach(() => vi.clearAllMocks());

test("ready: the button starts a call", async () => {
  const call = handle();
  render(<PublicCallButton offer={{ state: "ready" }} call={call} />);
  const btn = screen.getByTestId("share-call");
  expect(btn).toBeEnabled();
  expect(btn).toHaveAccessibleName("Call the agent");
  await userEvent.click(btn);
  expect(call.start).toHaveBeenCalledTimes(1);
});

test("busy, spent and no name: the button says why and does nothing", () => {
  const { rerender } = render(<PublicCallButton offer={{ state: "busy" }} call={handle()} />);
  expect(screen.getByTestId("share-call")).toBeDisabled();
  expect(screen.getByTestId("share-call")).toHaveAccessibleName("A call is already in progress on this link");
  rerender(<PublicCallButton offer={{ state: "spent" }} call={handle()} />);
  expect(screen.getByTestId("share-call")).toBeDisabled();
  expect(screen.getByTestId("share-call")).toHaveTextContent("Calls used up");
  rerender(<PublicCallButton offer={{ state: "ready" }} call={handle()} disabled />);
  expect(screen.getByTestId("share-call")).toBeDisabled();
});

test("on a call: the button is pressed and the bar shows status, the last line, mute and hang up", async () => {
  const call = handle({
    phase: "connected",
    serverState: "thinking",
    captions: [{ id: "1", who: "you", text: "Do the tests pass?" }],
  });
  render(
    <>
      <PublicCallBar call={call} />
      <PublicCallButton offer={{ state: "busy" }} call={call} />
    </>,
  );
  expect(screen.getByTestId("share-call")).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByTestId("share-call-bar")).toHaveTextContent("The agent is working…");
  expect(screen.getByTestId("share-call-caption")).toHaveTextContent("You: Do the tests pass?");
  await userEvent.click(screen.getByRole("button", { name: "Mute" }));
  expect(call.setMuted).toHaveBeenCalledWith(true);
  await userEvent.click(screen.getByTestId("share-call-end"));
  expect(call.end).toHaveBeenCalledTimes(1);
});

test("an ended call says why, in the visitor's words, until closed", async () => {
  const call = handle({ phase: "ended", ended: { reason: "calls_off", detail: "", endpoint: "" } });
  render(<PublicCallBar call={call} />);
  expect(screen.getByTestId("share-call-bar")).toHaveTextContent("The owner turned calls off for this link");
  await act(async () => userEvent.click(screen.getByRole("button", { name: "Close" })));
  expect(call.dismiss).toHaveBeenCalled();
});

test("ended reasons a visitor can meet", () => {
  const t = (reason: string, detail = "") => publicEndedText({ reason, detail, endpoint: "" });
  expect(t("max_duration")).toMatch(/15-minute/);
  expect(t("link_ended")).toMatch(/stopped taking calls/);
  expect(t("budget_spent")).toMatch(/call time for today is used up/);
  expect(t("refused", "this link's call time for today is used up")).toMatch(/used up/);
  expect(t("tts_failed")).not.toMatch(/http|speech\.lan/); // never the owner's endpoint
});

test("idle: no bar", () => {
  const { container } = render(<PublicCallBar call={handle()} />);
  expect(container).toBeEmptyDOMElement();
});
