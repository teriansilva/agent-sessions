import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { EARLY, STEP, useGrowing } from "./useGrowing";

// jsdom has no IntersectionObserver, so the component tests draw every row; here it is a fake one.
let seen: ((entries: { isIntersecting: boolean }[]) => void) | null = null;
let watched: Element[] = [];

beforeEach(() => {
  seen = null;
  watched = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
        seen = cb;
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

const reach = () => act(() => seen!([{ isIntersecting: true }]));

function list(total: number, key = "", atLeast = 0) {
  const row = document.createElement("li");
  const last = document.createElement("li");
  document.createElement("ul").append(row, last);
  const hook = renderHook((p: { key: string; atLeast: number }) => useGrowing(total, p.key, p.atLeast), {
    initialProps: { key, atLeast },
  });
  const mark = () => act(() => hook.result.current.nearEnd(row));
  return { ...hook, mark, row, last };
}

test("it grows step by step to the end, watching the early row and the last one", () => {
  const { result, mark, row, last } = list(150);
  expect(result.current).toMatchObject({ n: STEP, markAt: STEP - EARLY });
  mark();
  expect(watched).toEqual([row, last]);
  reach();
  expect(result.current.n).toBe(2 * STEP);
  mark();
  reach();
  expect(result.current.n).toBe(150);
  mark();
  expect(watched).toEqual([]); // all drawn, nothing to wait for
});

test("another search starts from the top", () => {
  const { result, mark, rerender } = list(500, "a");
  mark();
  reach();
  expect(result.current.n).toBe(2 * STEP);
  rerender({ key: "b", atLeast: 0 });
  expect(result.current.n).toBe(STEP);
});

test("a row that must be there is drawn however deep it is, and the list grows on from it", () => {
  const { result, mark } = list(500, "", 301);
  expect(result.current.n).toBe(301);
  mark();
  reach();
  expect(result.current.n).toBe(301 + STEP);
});
