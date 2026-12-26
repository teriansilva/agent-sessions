/** The HQ sidebar's console loads on the first open (#2614 L1), so on that open the panel is
 *  there before the console is. The focus the panel gives on open waits for the console: the
 *  question box on desktop, Close in the phone's drawer. The console here is a stand-in that
 *  arrives when the test lets it; the real console's behaviour is `AskConsole.test.tsx`'s. */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { RefObject } from "react";
import { useCallback, useMemo, useRef, useState } from "react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, expect, test, vi } from "vitest";

// Each test re-imports the sidebar after `vi.resetModules()` with a fresh `doMock`, so each gets
// a first open whose console arrives only when the test releases this gate.
const gate = vi.hoisted(() => ({ arrived: Promise.resolve(), release: () => {} }));
function closeGate() {
  gate.arrived = new Promise<void>((r) => {
    gate.release = r;
  });
}
/** A stand-in console that arrives only when the gate opens. */
function fakeConsole() {
  return gate.arrived.then(() => ({
    AskConsole: ({ closeRef, onClose }: { closeRef: RefObject<HTMLButtonElement | null>; onClose: () => void }) => (
      <div>
        <button type="button" ref={closeRef} onClick={onClose}>
          Close HQ
        </button>
        <textarea data-testid="composer-input" />
      </div>
    ),
  }));
}
vi.mock("../../app/config", () => ({ useConfig: () => ({ pulse: { configured: true } }) }));
vi.mock("./askUnreadStore", () => ({ UNREAD_POLL_MS: 60_000, useAskUnread: () => false }));
vi.mock("./useNeedsYou", () => ({
  useNeedsYou: () => ({ state: { data: undefined }, membership: undefined, refresh: () => {} }),
}));

import type { AskPanel } from "./askPanel";

async function renderShell() {
  vi.resetModules();
  closeGate();
  vi.doMock("./AskConsole", fakeConsole);
  // The panel context comes from the same fresh module graph as the sidebar.
  const { AskPanelContext } = await import("./askPanel");
  const { AskSidebar, AskToggle } = await import("./AskSidebar");
  function Shell() {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const openAsk = useCallback(() => setOpen(true), []);
  const close = useCallback(() => setOpen(false), []);
  const toggle = useCallback(() => setOpen((o) => !o), []);
  const value = useMemo<AskPanel>(() => ({ open, openAsk, close, toggle, triggerRef }), [open, openAsk, close, toggle]);
  return (
    <AskPanelContext.Provider value={value}>
      <MemoryRouter>
        <AskToggle />
        <AskSidebar />
      </MemoryRouter>
    </AskPanelContext.Provider>
  );
  }
  render(<Shell />);
}

const realMatchMedia = window.matchMedia;
function setDrawer(matches: boolean) {
  window.matchMedia = vi.fn().mockReturnValue({
    matches,
    addEventListener: () => {},
    removeEventListener: () => {},
  }) as unknown as typeof window.matchMedia;
}
// The first import of these modules pays their transform; done once here (the gate starts open), so
// a test's wait is only for its gate, never for the transformer under CI load.
beforeAll(async () => {
  vi.doMock("./AskConsole", fakeConsole);
  await import("./AskSidebar");
  await import("./AskConsole");
}, 60_000);
beforeEach(() => setDrawer(false));

// Once the gate opens, React shows the console after its fallback throttle (300 ms), but the
// module runner's first dynamic import in a fresh graph can add about a second. The wait is
// generous and the test's own timeout is well above it, so a slow runner can't cut the wait short.
const ARRIVAL_MS = 5_000;
const TEST_MS = 15_000;
afterEach(() => {
  window.matchMedia = realMatchMedia;
});

test("desktop: the panel opens before the console arrives, then its question box takes the focus", { timeout: TEST_MS }, async () => {
  await renderShell();
  await userEvent.click(screen.getByTestId("ask-toggle"));
  expect(screen.getByTestId("ask-sidebar")).toHaveAttribute("data-open", "true");
  expect(screen.queryByTestId("composer-input")).toBeNull();
  await act(async () => gate.release());
  const box = await screen.findByTestId("composer-input", {}, { timeout: ARRIVAL_MS });
  // The focus comes from an effect, so it may follow the box's own appearance by a moment.
  await waitFor(() => expect(box).toHaveFocus());
});

test("phone: the drawer opens before the console arrives, then Close takes the focus", { timeout: TEST_MS }, async () => {
  setDrawer(true);
  await renderShell();
  await userEvent.click(screen.getByTestId("ask-toggle"));
  expect(screen.getByRole("dialog", { name: "HQ" })).toHaveAttribute("aria-modal", "true");
  expect(screen.queryByRole("button", { name: "Close HQ" })).toBeNull();
  await act(async () => gate.release());
  const close = await screen.findByRole("button", { name: "Close HQ" }, { timeout: ARRIVAL_MS });
  await waitFor(() => expect(close).toHaveFocus());
});
