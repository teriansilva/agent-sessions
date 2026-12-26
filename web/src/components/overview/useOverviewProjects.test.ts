import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { setApiFetch, type ApiFetch } from "../../lib/api";
import { useOverviewProjects } from "./useOverviewProjects";

afterEach(() => setApiFetch(null));

const empty = { id: "p-empty", name: "Empty target", color: "#ff8800" };
const other = { id: "p-next", name: "Next", color: "" };

test("the map re-reads all non-archived targets without session counts on each entry", async () => {
  const read = vi.fn<ApiFetch>()
    .mockResolvedValueOnce(Response.json({
      projects: [empty, { ...other, archived: true }, { ...empty, id: "p-last", color: "" }],
    }))
    .mockResolvedValueOnce(Response.json({ projects: [other] }));
  setApiFetch(read);
  const first = renderHook(useOverviewProjects);
  await waitFor(() => expect(first.result.current.projects).toEqual([
    empty, { ...empty, id: "p-last", color: undefined },
  ]));
  first.unmount();
  const second = renderHook(useOverviewProjects);
  await waitFor(() => expect(second.result.current.projects).toEqual([{ ...other, color: undefined }]));
  expect(read.mock.calls.map(([url]) => url)).toEqual([
    "/api/projects?counts=0", "/api/projects?counts=0",
  ]);
});

test("late and failed reads preserve newly created targets, a successful empty read clears them", async () => {
  let release!: (response: Response) => void;
  const initial = new Promise<Response>((resolve) => { release = resolve; });
  const read = vi.fn<ApiFetch>()
    .mockReturnValueOnce(initial)
    .mockResolvedValueOnce(Response.json({ projects: [empty] }))
    .mockResolvedValueOnce(new Response("unavailable", { status: 500 }))
    .mockResolvedValueOnce(Response.json({ projects: [] }));
  setApiFetch(read);
  const { result } = renderHook(useOverviewProjects);
  await act(() => result.current.fetchProjects());
  expect(result.current.projects).toEqual([empty]);
  await act(async () => { release(Response.json({ projects: [other] })); });
  expect(result.current.projects).toEqual([empty]);
  await act(() => result.current.fetchProjects());
  expect(result.current.projects).toEqual([empty]);
  await act(() => result.current.fetchProjects());
  expect(result.current.projects).toEqual([]);
});
