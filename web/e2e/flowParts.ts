/** What the playbook builder reads beside a playbook (#3013): the parts it can place and where a
 *  workflow's steps lie. */
import type { Page } from "@playwright/test";
import type { FlowNode, FlowNodes, Positions } from "../src/types/flowNodes";

const step = (kind: string): FlowNode => ({
  type: `step:${kind}`,
  source: "step",
  group: "steps",
  label: "",
  op: kind,
  detail: "",
  now: ["step"],
  later: [],
  ready: true,
  reason: null,
  step: { actor: { kind }, role: kind === "agent" ? { skills: [] } : null, reason: null },
});
const specialist = (id: string, label: string, reason: string | null): FlowNode => ({
  ...step("agent"),
  type: `specialist:${id}`,
  source: "specialist",
  group: "specialists",
  label,
  op: null,
  step: { actor: { kind: "agent" }, role: { skills: ["code-review"] }, reason },
});

export const PARTS: FlowNodes = {
  project_id: null,
  sources: [
    { id: "step", ok: true, reason: null, total: 4 },
    { id: "specialist", ok: true, reason: null, total: 2 },
    { id: "connector", ok: true, reason: null, total: 1 },
  ],
  nodes: [
    ...["agent", "operator", "external", "none"].map(step),
    specialist("reviewer", "Reviewer", null),
    specialist("tester", "Tester", "skills_missing"),
    {
      ...step("none"),
      type: "connector:mail",
      source: "connector",
      group: "connectors",
      label: "Team mail",
      op: null,
      step: null,
    },
  ],
};

export interface FlowApi {
  /** Every layout the page saved, in order of arrival. */
  saved: { id: string; positions: Positions }[];
  /** What the server holds, by `<playbook>/<workflow>`. */
  stored: Record<string, Positions>;
  /** Set to fail the next reads or writes. */
  fail: { parts?: boolean; read?: boolean; write?: boolean };
  /** Awaited before each write is answered. */
  hold?: () => Promise<void>;
}

export async function mockFlowParts(page: Page, stored: Record<string, Positions> = {}): Promise<FlowApi> {
  const api: FlowApi = { saved: [], stored, fail: {} };
  const down = { status: 503, json: { detail: "unavailable", code: "unavailable" } };
  await page.route("**/api/flows/nodes**", (r) =>
    api.fail.parts ? r.fulfill(down) : r.fulfill({ json: PARTS }),
  );
  await page.route("**/api/flows/layout/**", async (r) => {
    const id = new URL(r.request().url()).pathname.split("/layout/")[1];
    if (r.request().method() === "GET")
      return api.fail.read ? r.fulfill(down) : r.fulfill({ json: { positions: api.stored[id] ?? {} } });
    const { positions } = r.request().postDataJSON() as { positions: Positions };
    api.saved.push({ id, positions });
    if (api.fail.write) return r.fulfill(down);
    await api.hold?.();
    api.stored[id] = positions;
    return r.fulfill({ json: { ok: true } });
  });
  return api;
}
