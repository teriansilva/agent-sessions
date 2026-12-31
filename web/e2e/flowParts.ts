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

/** Something that starts a flow: a way to start, or a webhook. */
const start = (type: string, label: string, reason: string | null = null): FlowNode => ({
  ...step("none"),
  type,
  source: type.split(":")[0],
  group: "starts",
  label,
  op: type.startsWith("start:") ? type.slice("start:".length) : null,
  now: ["start"],
  step: null,
  ready: reason === null,
  reason,
});

export const PARTS: FlowNodes = {
  project_id: null,
  sources: [
    { id: "step", ok: true, reason: null, total: 4 },
    { id: "start", ok: true, reason: null, total: 2 },
    { id: "specialist", ok: true, reason: null, total: 2 },
    { id: "connector", ok: true, reason: null, total: 1 },
  ],
  nodes: [
    ...["agent", "operator", "external", "none"].map(step),
    start("start:schedule", "Schedule"),
    start("start:manual", "By hand"),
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
  // No starts unless a spec registers its own after this.
  await page.route("**/api/flows/starts/**", (r) =>
    r.fulfill({ json: { starts: [], projects: [], unreadable: 0 } }),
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
