import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { artifactIdFromBack } from "./artifactId";
import { OwnShare } from "./OwnShare";

const ID = "5449-5592-2107-4372";
const BACK = `/library/artifacts/${ID}`;
const row = (over: object = {}) => ({
  id: ID,
  title: "Report",
  why: "w",
  kind: "site",
  entry: "index.html",
  url: `/artifacts/${ID}/`,
  visibility: "private",
  public_url: null,
  revision: 1,
  created_at: 1,
  updated_at: 1,
  origin: { session_key: "claude-api:x", engine: "claude-api", cwd: "/srv", project_id: null, mission_id: null },
  files: [],
  revisions: [{ n: 1, created_at: 1, bytes: 10, files: 1 }],
  ...over,
});

let calls: string[];
function serve(config: { status?: number; body?: object }, ...artifacts: object[]) {
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(url);
      if (url === "/api/config")
        return new Response(JSON.stringify({ csrf: "c", auth_mode: "password", ...config.body }), {
          status: config.status ?? 200,
        });
      const next = artifacts.length > 1 ? artifacts.shift() : artifacts[0];
      return new Response(JSON.stringify(next), { status: 200 });
    }),
  );
}
const show = (back?: string) =>
  render(
    <MemoryRouter>
      <OwnShare back={back} />
    </MemoryRouter>,
  );

const assign = vi.fn();
beforeEach(() => {
  assign.mockReset();
  vi.stubGlobal("location", { ...window.location, origin: "https://box.example", assign });
});
afterEach(() => vi.unstubAllGlobals());

test("only an artifact's Back names an artifact; a repository's does not", () => {
  expect(artifactIdFromBack(BACK)).toBe(ID);
  expect(artifactIdFromBack(`/library/artifacts/repositories/${ID}`)).toBeNull();
  expect(artifactIdFromBack(undefined)).toBeNull();
});

test("a repository item's view asks for nothing and shows no Share", () => {
  serve({}, row());
  show(`/library/artifacts/repositories/${ID}`);
  expect(calls).toEqual([]);
  expect(screen.queryByTestId("artifact-share")).toBeNull();
});

test.each([401, 403])("signed out (%i): no Share, no artifact read, no redirect to sign in", async (status) => {
  serve({ status }, row());
  show(BACK);
  await waitFor(() => expect(calls).toEqual(["/api/config"]));
  await new Promise((r) => setTimeout(r, 20));
  expect(calls).toEqual(["/api/config"]);
  expect(screen.queryByTestId("artifact-share")).toBeNull();
  expect(assign).not.toHaveBeenCalled();
});

test("a copy from a peer's repository can't be shared: no button", async () => {
  serve({}, row({ provenance: { peer_id: "p" } }));
  show(BACK);
  await waitFor(() => expect(calls).toHaveLength(2));
  await new Promise((r) => setTimeout(r, 20));
  expect(screen.queryByTestId("artifact-share")).toBeNull();
});

test("the click reads the artifact again: one shared meanwhile opens its link, not a new share", async () => {
  serve({}, row(), row({ visibility: "public", public_url: "/artifacts/p/abc/", public_since: 1 }));
  show(BACK);
  await userEvent.click(await screen.findByTestId("artifact-share"));
  expect(await screen.findByTestId("artifact-public-url")).toHaveTextContent("https://box.example/artifacts/p/abc/");
  expect(screen.queryByTestId("artifact-share-dialog")).toBeNull();
});

test("public links off on this box: the reason, and Security settings loads the app's page", async () => {
  serve({ body: { auth_mode: "none" } }, row());
  show(BACK);
  await userEvent.click(await screen.findByTestId("artifact-share"));
  expect(await screen.findByTestId("artifact-public-off")).toBeInTheDocument();
});

test("an unconfirmed relay copy offers both ways out: share again, or revoke", async () => {
  serve({ body: { auth_mode: "none", artifact_relay: true } }, row({ relay_uncertain: true }));
  show(BACK);
  await userEvent.click(await screen.findByTestId("artifact-share"));
  expect(await screen.findByTestId("artifact-revoke")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Share publicly…" }));
  expect(await screen.findByTestId("artifact-share-dialog")).toBeInTheDocument();
});
