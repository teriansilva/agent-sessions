/** Undo after a save and the stored layout (#3013): what this page saved is never read back over an
 *  undo. */
import { act, renderHook } from "@testing-library/react";
import { useCallback, useReducer } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api } from "../../lib/api";
import type { Positions } from "../../types/flowNodes";
import { historyReducer, startHistory, type History } from "./boardHistory";
import { SETTLE_MS } from "./layoutWriter";
import { flowPath, type Draft } from "./playbookDraft";
import { useFlowLayouts } from "./useFlowLayouts";

const MAIN = flowPath("main");
const SECOND = flowPath("second");
const MOVED: Positions = { one: [400, 400] };
const flow = { format: 5, title: "F", steps: [{ id: "one", title: "One", actor: { kind: "operator" } }] };
const draft = (...paths: string[]): Draft => ({
  files: {},
  readme: "",
  documents: { "playbook.toml": {}, ...Object.fromEntries(paths.map((p) => [p, flow])) },
});
let stored: Record<string, Positions>;
const read = vi.spyOn(api, "flowLayout");
const write = vi.spyOn(api, "saveFlowLayout");
const tick = (ms = SETTLE_MS) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => {
  vi.useFakeTimers();
  stored = {};
  read.mockReset().mockImplementation(async (_book, id) => ({ positions: stored[id] ?? {} }));
  write.mockReset().mockImplementation(async (_book, id, positions) => {
    stored[id] = positions;
    return { ok: true };
  });
});
afterEach(() => vi.useRealTimers());

/** The saved playbook's editor, with the history it was handed. */
const editor = (from: History, saved: Draft) =>
  renderHook(() => {
    const [history, dispatch] = useReducer(historyReducer, from);
    const { draft: now, layouts } = history.present;
    const onLoaded = useCallback((path: string, positions: Positions) => dispatch({ type: "seed", path, positions }), []);
    useFlowLayouts({ playbookId: "mine", saved, draft: now, layouts, path: history.path, onLoaded });
    return { history, dispatch };
  });

test("a new playbook: move, first save, undo — the step goes back and stays back", async () => {
  const moved = historyReducer(startHistory(draft(MAIN), false), { type: "commit", layouts: { [MAIN]: MOVED } });
  const { result } = editor(moved, draft(MAIN));
  await tick();
  expect(stored.main).toEqual(MOVED);
  act(() => result.current.dispatch({ type: "undo" }));
  await tick();
  await tick();
  expect(result.current.history.present.layouts[MAIN]).toEqual({});
  expect(stored.main).toEqual({});
  expect(read).not.toHaveBeenCalled();
});

test("the same for a workflow added to a saved playbook, whose other layout is still read", async () => {
  stored.main = MOVED;
  let h = historyReducer(startHistory(draft(MAIN), true), { type: "commit", draft: draft(MAIN, SECOND), path: SECOND });
  h = historyReducer(h, { type: "commit", layouts: { ...h.present.layouts, [SECOND]: MOVED } });
  const { result } = editor(h, draft(MAIN, SECOND));
  await tick();
  expect(stored.second).toEqual(MOVED);
  act(() => result.current.dispatch({ type: "undo" }));
  await tick();
  expect(stored.second).toEqual({});
  act(() => result.current.dispatch({ type: "view", path: MAIN }));
  await tick();
  expect(read.mock.calls.map((c) => c[1])).toEqual(["main"]);
  expect(result.current.history.present.layouts[MAIN]).toEqual(MOVED);
});
