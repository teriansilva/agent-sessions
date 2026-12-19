import { beforeEach, expect, test, vi } from "vitest";
import { api } from "../lib/api";
import type { Session, SessionsPage, SessionsQuery } from "../types/api";
import { readSessionWindow } from "./sessionWindow";

vi.mock("../lib/api", () => ({ api: { sessions: vi.fn() } }));
const read = vi.mocked(api.sessions);

beforeEach(() => {
  read.mockReset();
});

function row(i: number): Session {
  return {
    id: `agent:${i}`,
    engine: "agent",
    uuid: String(i),
    short_uuid: String(i),
    cwd: "/work",
    project: { kind: "folder", id: "/work", name: "work" },
    last_mtime: i,
    first_user_message: "",
    title: `Row ${i}`,
    sticky: false,
    archived: false,
  };
}

function page(offset: number, length: number, next: number | null, snapshot?: string): SessionsPage {
  return {
    sessions: Array.from({ length }, (_, i) => row(offset + i)),
    next_offset: next,
    total: 999,
    facets: { projects: [], engines: ["agent"] },
    ...(snapshot ? { snapshot } : {}),
  };
}

test.each([{}, { offset: 0, limit: 200 }, { offset: 420, limit: 20 }])(
  "ordinary reads pass through unchanged %j",
  async (query) => {
    const { signal } = new AbortController();
    const response = page(0, 1, null);
    read.mockResolvedValueOnce(response);
    expect(await readSessionWindow(query, signal)).toBe(response);
    expect(read.mock.calls).toEqual([[query, { signal }]]);
  },
);

test.each([220, 420])("refreshes %i rows with bounded requests and the same filters", async (depth) => {
  const { signal } = new AbortController();
  const filters: SessionsQuery = {
    archived: true,
    q: "granite",
    project: ["first", "second"],
    cluster: ["a", "b"],
    engine: "agent",
    tag: "urgent",
    origin: "operator",
    room: "hide",
    mission: "none",
    runtime: "api",
    specialist: "reviewer",
  };
  const query = Object.freeze({ ...filters, limit: depth, offset: 0, snapshot: "old" });
  const first: SessionsPage = {
    ...page(0, 200, 200, "a"),
    total: 700,
    live_total: 53,
    facets: { projects: [], engines: ["first", "other"] },
    attention_outside: { count: 0, mains: [] },
    origin_hidden: { count: 4, needs_you: 2 },
    search: { mode: "index", incomplete: 1 },
  };
  read.mockResolvedValueOnce(first);
  if (depth === 420) read.mockResolvedValueOnce(page(200, 200, 400, "b"));
  read.mockResolvedValueOnce(page(depth - 20, 20, depth, "final"));

  const result = await readSessionWindow(query, signal);
  const expected = depth === 220 ? [[0, 200, "new"], [200, 20, "a"]] : [
    [0, 200, "new"], [200, 200, "a"], [400, 20, "b"],
  ];
  expect(read.mock.calls).toEqual(expected.map(([offset, limit, snapshot]) => [
    { ...filters, offset, limit, snapshot }, { signal },
  ]));
  expect(result).toEqual({
    ...first,
    snapshot: undefined,
    sessions: page(0, depth, depth).sessions,
    next_offset: depth,
  });
  expect(result).not.toHaveProperty("snapshot");
  expect(first.sessions).toHaveLength(200);
});

test("a legacy server can omit the token and a later refresh asks for a fresh walk", async () => {
  const { signal } = new AbortController();
  read.mockResolvedValueOnce(page(0, 200, 200, "pinned"))
    .mockResolvedValueOnce(page(200, 200, 400))
    .mockResolvedValueOnce(page(400, 20, 420, "rotated"))
    .mockResolvedValueOnce(page(-1, 200, 200))
    .mockResolvedValueOnce(page(199, 200, 400))
    .mockResolvedValueOnce(page(399, 20, 420));
  expect((await readSessionWindow({ limit: 420 }, signal)).sessions[0]).toEqual(row(0));
  expect((await readSessionWindow({ limit: 420 }, signal)).sessions[0]).toEqual(row(-1));
  expect(read.mock.calls.map(([q]) => q?.snapshot)).toEqual([
    "new", "pinned", "pinned", "new", undefined, undefined,
  ]);
});

test("a shrinking list ends at null even when the last page is empty", async () => {
  const first = page(0, 200, 200, "pin");
  read.mockResolvedValueOnce(first).mockResolvedValueOnce(page(200, 0, null));
  const result = await readSessionWindow({ limit: 420 }, new AbortController().signal);
  expect(result.sessions).toEqual(first.sessions);
  expect(result.next_offset).toBeNull();
  expect(result.total).toBe(first.total);
  expect(read).toHaveBeenCalledTimes(2);
});

test("short pages advance by cursor and raw duplicates never cause a top-up", async () => {
  const first = page(0, 170, 170, "pin");
  const second = page(169, 50, 220, "pin");
  read.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const result = await readSessionWindow({ limit: 220 }, new AbortController().signal);
  expect(read.mock.calls.map(([q]) => [q?.offset, q?.limit])).toEqual([[0, 200], [170, 50]]);
  expect(result.sessions).toEqual([...first.sessions, ...second.sessions]);
  expect(result.next_offset).toBe(220);
});

test.each([undefined, "200", NaN, 0, -1, 0.1, 199, 201, Number.MAX_SAFE_INTEGER + 1])(
  "rejects a malformed first cursor %s before asking for another page",
  async (cursor) => {
    read.mockResolvedValueOnce(page(0, 200, cursor as number));
    await expect(readSessionWindow({ limit: 420 }, new AbortController().signal)).rejects.toThrow();
    expect(read).toHaveBeenCalledTimes(1);
  },
);

test.each([0, 200, 219, 221])("a bad final cursor %i rejects the whole read", async (next) => {
  read.mockResolvedValueOnce(page(0, 200, 200)).mockResolvedValueOnce(page(200, 20, next));
  await expect(readSessionWindow({ limit: 220 }, new AbortController().signal)).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(2);
});

test("a final response larger than the requested remainder is rejected", async () => {
  read.mockResolvedValueOnce(page(0, 200, 200)).mockResolvedValueOnce(page(200, 21, null));
  await expect(readSessionWindow({ limit: 220 }, new AbortController().signal)).rejects.toThrow();
  expect(read).toHaveBeenCalledTimes(2);
});

test("a late failure propagates and leaves earlier responses untouched", async () => {
  const first = page(0, 200, 200, "a");
  const failure = new Error("offline");
  read.mockResolvedValueOnce(first)
    .mockResolvedValueOnce(page(200, 200, 400, "b"))
    .mockRejectedValueOnce(failure);
  await expect(readSessionWindow({ limit: 420 }, new AbortController().signal)).rejects.toBe(failure);
  expect(first).toEqual(page(0, 200, 200, "a"));
  expect(read).toHaveBeenCalledTimes(3);
});

test.each([0, 200, 400])("an ignored abort at offset %i drops the whole window", async (at) => {
  const controller = new AbortController();
  read.mockImplementation(async (q) => {
    const { offset = 0, limit = 0 } = q ?? {};
    if (offset === at) controller.abort();
    return page(offset, limit, offset + limit, "pin");
  });
  await expect(readSessionWindow({ limit: 420 }, controller.signal))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(read).toHaveBeenCalledTimes(at / 200 + 1);
});

test("a cancelled one-page read drops a late response too", async () => {
  const controller = new AbortController();
  read.mockResolvedValueOnce(page(0, 20, 20));
  const result = readSessionWindow({ limit: 20 }, controller.signal);
  controller.abort();
  await expect(result).rejects.toBe(controller.signal.reason);
  expect(read).toHaveBeenCalledTimes(1);
});

test("an already obsolete request never starts", async () => {
  const controller = new AbortController();
  controller.abort();
  await expect(readSessionWindow({ limit: 220 }, controller.signal))
    .rejects.toMatchObject({ name: "AbortError" });
  expect(read).not.toHaveBeenCalled();
});
