import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import type { Session, SessionsPage } from "../../types/api";
import { NEST_PICK_LIMIT, NestUnderModal } from "./NestUnderModal";

vi.mock("../../lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/api")>();
  return { ...actual, api: { sessions: vi.fn() } };
});

const row = (n: string, title: string, extra: Partial<Session> = {}) =>
  ({
    id: `claude:${n.padEnd(8, "0")}-1111-2222-3333-444444444444`,
    engine: "claude",
    cwd: "/home/u/alpha",
    title,
    archived: false,
    ...extra,
  }) as unknown as Session;

const SELF = row("aa", "Notification volume audit");
const MAIN = row("bb", "Ship the federation fix");
const OTHER = row("cc", "Plan the release notes");
const page = (sessions: Session[]) => ({ sessions, total: sessions.length }) as SessionsPage;

function open(over: Partial<Parameters<typeof NestUnderModal>[0]> = {}) {
  const props = { session: SELF, onPick: vi.fn(), onCancel: vi.fn(), ...over };
  render(<NestUnderModal {...props} />);
  return props;
}

beforeEach(() => {
  vi.mocked(api.sessions).mockReset().mockResolvedValue(page([SELF, MAIN, OTHER]));
});
afterEach(() => {
  vi.useRealTimers();
});

test("offers the list's main sessions except itself, marks the current parent and picks", async () => {
  const p = open({ session: { ...SELF, parent_key: OTHER.id } });
  expect(screen.getByRole("dialog", { name: "Nest under" })).toHaveAttribute("aria-modal", "true");
  expect(await screen.findByRole("button", { name: /Ship the federation fix/ })).toBeVisible();
  expect(api.sessions).toHaveBeenCalledWith(
    { q: undefined, limit: NEST_PICK_LIMIT },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(screen.queryByRole("button", { name: /Notification volume audit/ })).toBeNull();
  expect(screen.getByRole("button", { name: /Plan the release notes/ })).toHaveAttribute(
    "aria-current",
    "true",
  );
  await userEvent.click(screen.getByRole("button", { name: /Ship the federation fix/ }));
  expect(p.onPick).toHaveBeenCalledWith(MAIN);
});

test("the search reads the list's own search, and a superseded answer is dropped", async () => {
  let resolveSlow: (p: SessionsPage) => void = () => {};
  vi.mocked(api.sessions).mockImplementation((q) => {
    if (q?.q === "rel") return new Promise((r) => (resolveSlow = r)); // slow
    if (q?.q === "fed") return Promise.resolve(page([MAIN]));
    return Promise.resolve(page([SELF, MAIN, OTHER]));
  });
  open();
  await screen.findByRole("button", { name: /Plan the release notes/ });
  const box = screen.getByRole("searchbox");
  await userEvent.type(box, "rel");
  await waitFor(() =>
    expect(vi.mocked(api.sessions).mock.calls.some(([q]) => q?.q === "rel")).toBe(true),
  );
  await userEvent.clear(box);
  await userEvent.type(box, "fed");
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: /Plan the release notes/ })).toBeNull(),
  );
  expect(screen.getByRole("button", { name: /Ship the federation fix/ })).toBeVisible();
  // The slow "rel" answer arrives last: it must not replace the newer result.
  await act(async () => resolveSlow(page([OTHER])));
  expect(screen.queryByRole("button", { name: /Plan the release notes/ })).toBeNull();
  expect(screen.getByRole("button", { name: /Ship the federation fix/ })).toBeVisible();
  // Typing is debounced: one read per settled query, never one per keystroke.
  expect(vi.mocked(api.sessions).mock.calls.filter(([q]) => q?.q === "f")).toHaveLength(0);
});

test("no match, a load failure and a pending write each say so", async () => {
  vi.mocked(api.sessions).mockResolvedValueOnce(page([SELF]));
  const { unmount } = render(
    <NestUnderModal session={SELF} onPick={vi.fn()} onCancel={vi.fn()} />,
  );
  expect(await screen.findByText("No other session matches.")).toBeVisible();
  unmount();
  vi.mocked(api.sessions).mockRejectedValueOnce(new Error("boom"));
  const second = render(<NestUnderModal session={SELF} onPick={vi.fn()} onCancel={vi.fn()} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load sessions.");
  second.unmount();
  open({ busy: true, error: "That link would make a cycle" });
  expect(await screen.findByRole("button", { name: /Ship the federation fix/ })).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("That link would make a cycle");
});

test("Esc and Cancel cancel", async () => {
  const p = open();
  await screen.findByRole("button", { name: /Ship the federation fix/ });
  await userEvent.keyboard("{Escape}");
  expect(p.onCancel).toHaveBeenCalledTimes(1);
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(p.onCancel).toHaveBeenCalledTimes(2);
});
