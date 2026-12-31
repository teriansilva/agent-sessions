import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { STEP } from "../../lib/useGrowing";
import { LibraryGrid } from "./LibraryGrid";

// A controlled IntersectionObserver (jsdom has none). Only a card that is still on the page can come
// into view, so an observer left on removed cards never fires, as in a browser.
let watched: Element[] = [];
let fire: (() => void) | null = null;

beforeEach(() => {
  watched = [];
  fire = null;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
        fire = () => cb([{ isIntersecting: true }]);
      }
      observe(el: Element) {
        watched.push(el);
      }
      disconnect() {
        watched = [];
      }
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

const scrollToEnd = () =>
  act(() => {
    if (watched.some((el) => el.isConnected)) fire?.();
  });
const cards = () => screen.getByTestId("grid").children.length;
const grid = (names: string[], list = "") => (
  <LibraryGrid testId="grid" list={list}>
    {names.map((n) => (
      <p key={n}>{n}</p>
    ))}
  </LibraryGrid>
);
const some = (prefix: string, n: number) => Array.from({ length: n }, (_, i) => `${prefix}${i}`);

test("other cards of the same number, under the same search, still grow to the last", () => {
  const { rerender } = render(grid(some("a", 2 * STEP)));
  expect(cards()).toBe(STEP);
  rerender(grid(some("b", 2 * STEP)));
  expect(cards()).toBe(STEP);
  scrollToEnd();
  expect(cards()).toBe(2 * STEP);
  expect(screen.getByText(`b${2 * STEP - 1}`)).toBeInTheDocument();
});

test("only the last card replaced: the new one is watched", () => {
  const names = some("a", 2 * STEP);
  const { rerender } = render(grid(names));
  rerender(grid([...names.slice(0, STEP - 1), "new", ...names.slice(STEP)]));
  expect(watched).toContain(screen.getByText("new"));
  expect(watched.every((el) => el.isConnected)).toBe(true);
});

test("another search starts from the top and grows on", () => {
  const { rerender } = render(grid(some("a", 5 * STEP), "x"));
  scrollToEnd();
  scrollToEnd();
  expect(cards()).toBe(3 * STEP);
  rerender(grid(some("b", 5 * STEP), "y"));
  expect(cards()).toBe(STEP);
  scrollToEnd();
  expect(cards()).toBe(2 * STEP);
});

test("a redraw with the same cards keeps the observer it has", () => {
  const names = some("a", 2 * STEP);
  const { rerender } = render(grid(names));
  const before = fire;
  rerender(grid(names));
  expect(fire).toBe(before);
});
