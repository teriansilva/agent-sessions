import { act, renderHook } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { ApiError, api } from "../../lib/api";
import type { ChangeItem, ChangesResult, ChangesReview } from "../../types/flowChanges";
import { useCanvasSave } from "./useCanvasSave";

const item = (more: Partial<ChangeItem> = {}): ChangeItem => ({
  kind: "automation",
  op: "create",
  ref: "n1",
  id: null,
  name: "S",
  state: "open",
  why: "",
  enabled: false,
  widened: [],
  ask: false,
  forced_off: false,
  ...more,
});
const review = (digest: string, more: Partial<ChangesReview> = {}): ChangesReview => ({
  digest,
  items: [item()],
  held: [],
  projects: [],
  ...more,
});
const DRAFT = { playbook: null, automations: [{ op: "remove" as const, id: "a", revision: 1 }] };
const STEPS = { playbook: { id: "p", revision: "r", files: {} }, automations: [] };
const result: ChangesResult = { saved: true, items: [item({ state: "saved", id: "a9" })], held: [], projects: [] };

const send = vi.spyOn(api, "saveChanges");
const look = vi.spyOn(api, "reviewChanges");
beforeEach(() => {
  send.mockReset();
  look.mockReset();
});
const render = (told = false) => {
  const answered = vi.fn(async () => told);
  return { answered, ...renderHook(() => useCanvasSave(answered)) };
};

it("asks nothing when only steps change and no start waits for them", async () => {
  look.mockResolvedValue(review("d", { items: [item({ kind: "playbook", op: "change" })] }));
  const { result: hook } = render();
  let shown = true;
  await act(async () => void (shown = await hook.current.open(STEPS, [])));
  expect(shown).toBe(false);
  expect(hook.current.phase).toBeNull();

  look.mockResolvedValue(review("d", { held: [{ id: "a", name: "S", project_id: "p1" }] }));
  await act(async () => void (shown = await hook.current.open(STEPS, [])));
  expect(shown).toBe(true);
});

it("finishes an unanswered save by sending the very same request", async () => {
  look.mockResolvedValue(review("d1"));
  send.mockRejectedValueOnce(new TypeError("network"));
  send.mockResolvedValueOnce(result);
  const { result: hook, answered } = render();
  await act(async () => void (await hook.current.open(DRAFT, [])));
  await act(async () => hook.current.confirm({ n1: "off" }));
  expect(hook.current.phase?.at).toBe("unanswered");
  expect(answered).not.toHaveBeenCalled();
  await act(async () => hook.current.finish());
  expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
  expect(send.mock.calls[0][0]).toMatchObject({ digest: "d1", answers: { n1: "off" } });
  expect(hook.current.phase?.at).toBe("result");
});

it("shows the new review when something changed in between, under a new operation", async () => {
  look.mockResolvedValue(review("d1"));
  send.mockRejectedValueOnce(new ApiError(409, "again", { code: "review_again", review: review("d2") }));
  send.mockResolvedValueOnce(result);
  const { result: hook } = render(true);
  await act(async () => void (await hook.current.open(DRAFT, [])));
  await act(async () => hook.current.confirm({}));
  expect(hook.current.phase).toMatchObject({ at: "review", moved: true, review: { digest: "d2" } });
  await act(async () => hook.current.confirm({}));
  expect(send.mock.calls[1][0].operation_id).not.toBe(send.mock.calls[0][0].operation_id);
  // Told on the page, so nothing is left open.
  expect(hook.current.phase).toBeNull();
});

const lose = async (e: unknown = new TypeError("network")) => {
  look.mockResolvedValue(review("d1"));
  send.mockRejectedValueOnce(e);
  const out = render(true);
  await act(async () => void (await out.result.current.open(DRAFT, [])));
  await act(async () => out.result.current.confirm({}));
  return out;
};

it("keeps an unanswered save when the dialog is closed, and finishes it before anything else", async () => {
  const { result: hook } = await lose();
  act(() => hook.current.close());
  expect(hook.current.phase).toBeNull();
  expect(hook.current.pending).not.toBeNull();
  act(() => hook.current.resume());
  expect(hook.current.phase?.at).toBe("unanswered");
  send.mockResolvedValueOnce(result);
  await act(async () => hook.current.finish());
  expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
  expect(hook.current.pending).toBeNull();
});

it.each([500, 502, 503, 504, 408])("does not take a %s for a refusal, and says what came", async (status) => {
  const { result: hook } = await lose(new ApiError(status, "busy", {}));
  expect(hook.current.phase?.at).toBe("unanswered");
  expect(hook.current.error).not.toBe("");
  // A refusal of the repeat says nothing about the first try either.
  send.mockRejectedValueOnce(new ApiError(401, "sign in", {}));
  await act(async () => hook.current.finish());
  expect(hook.current.phase?.at).toBe("unanswered");
  send.mockResolvedValueOnce(result);
  await act(async () => hook.current.finish());
  expect(new Set(send.mock.calls.map(([r]) => r.operation_id)).size).toBe(1);
  expect(hook.current.pending).toBeNull();
});

it("takes over what the first try wrote when the repeat finds the rest changed", async () => {
  const { result: hook, answered } = await lose();
  const seen = review("d2", { items: [item({ state: "saved", id: "a9" }), item({ ref: "n2" })] });
  send.mockRejectedValueOnce(new ApiError(409, "again", { code: "review_again", review: seen }));
  await act(async () => hook.current.finish());
  expect(answered).toHaveBeenCalledOnce();
  expect(hook.current.pending).toBeNull();
});

it("does not send again when only the page could not follow the answer", async () => {
  look.mockResolvedValue(review("d1"));
  send.mockResolvedValueOnce(result);
  const { result: hook, answered } = render(true);
  answered.mockRejectedValueOnce(new ApiError(404, "gone", {}));
  await act(async () => void (await hook.current.open(DRAFT, [])));
  await act(async () => hook.current.confirm({}));
  expect(hook.current.phase?.at).toBe("unanswered");
  await act(async () => hook.current.finish());
  expect(send).toHaveBeenCalledOnce();
  expect(hook.current.phase).toBeNull();
});

it("goes on with a save that was kept with the draft", async () => {
  const { result: first } = await lose();
  send.mockResolvedValueOnce(result);
  const { result: hook } = renderHook(() => useCanvasSave(async () => true, first.current.pending));
  await act(async () => hook.current.finish());
  expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
});

it("keeps the review open when the server refuses", async () => {
  look.mockResolvedValue(review("d1"));
  send.mockRejectedValueOnce(new ApiError(422, "bad", {}));
  const { result: hook } = render();
  await act(async () => void (await hook.current.open(DRAFT, [])));
  await act(async () => hook.current.confirm({}));
  expect(hook.current.phase?.at).toBe("review");
  expect(hook.current.error).not.toBe("");
});

it("tells of what is not finished even when all the rest is saved", async () => {
  look.mockResolvedValue(review("d1"));
  send.mockResolvedValueOnce(result);
  const { result: hook } = render(true);
  await act(async () => void (await hook.current.open(DRAFT, [{ ref: "n2", name: "T", why: "Pick a project" }])));
  await act(async () => hook.current.confirm({}));
  expect(hook.current.phase).toMatchObject({ at: "result", unfinished: [{ ref: "n2" }] });
});
