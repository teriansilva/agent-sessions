import { expect, test, type Page } from "@playwright/test";
import { mockRoster } from "./roster";

// Operator, 2026-12-20: an OpenCode tool asked with no arguments (`rawInput: {}`) could only be
// denied — "it makes no sense to have a choice without a choice". The card now says what isn't
// shown and offers Allow once beside Deny; the note is visible without opening Details.

const ID = "e3a1c0de-4d13-4e9b-a4f6-5c4110378070";
const TURN = "e3a1c0de-4d13-4e9b-a4f6-5c4110378071";
const NOTE =
  "The agent sent no arguments with this request, so there is nothing more to show. Approving runs the tool as the agent called it.";
type Json = Record<string, unknown>;

async function setup(page: Page) {
  await page.route("**/api/**", (r) => r.fulfill({ status: 404, json: {} }));
  await page.route("**/api/config", (r) => r.fulfill({ json: { csrf: "x", auth_mode: "none", theme: "dark", default_project: "/home/u/project", new_session_engines: ["opencode-api"], unavailable_clients: [], overview_expanded: [], projects_hidden: [], terminal_backend: "ws" } }));
  await page.route("**/api/sessions**", (r) => r.fulfill({ json: { sessions: [], total: 0, next_offset: null, facets: { projects: [], engines: [] } } }));
  await page.route(/\/api\/projects(\?.*)?$/, (r) => r.fulfill({ json: { projects: [] } }));
  await mockRoster(page);
  const state = {
    session_key: `opencode-api:${ID}`, revision: 4, event_cursor: 4, cwd: "/home/u/project",
    state: "awaiting_approval", active_turn: TURN, read_only: null, omitted_turns: 0,
    model_requested: null, model_effective: null, native: { worker: "w1" },
    turns: [{ turn_id: TURN, operation_id: TURN, state: "awaiting_approval", text: "Read the project notes", reply: "", tools: [], text_truncated: false, reply_truncated: false }],
    pending_requests: [{
      request_id: "mcp", turn_id: TURN, kind: "other", complete: true, choices: ["approve", "reject"],
      payload_digest: "digest-mcp",
      payload: { toolCall: { toolCallId: "call-1", title: "fixture_index", kind: "other", rawInput: {} }, unshown: NOTE },
    }] as Json[],
  };
  const decisions: Json[] = [];
  await page.route("**/api/structured/sessions/**", async (r) => {
    const url = r.request().url();
    if (url.includes("/events?")) return r.fulfill({ json: { revision: state.revision, next_cursor: state.revision, events: [] } });
    if (url.endsWith("/decisions")) {
      const body = r.request().postDataJSON() as Json;
      decisions.push(body);
      state.pending_requests = [];
      state.revision++;
      state.event_cursor = state.revision;
      return r.fulfill({ json: { decision: body.decision, handoff: "sent" } });
    }
    return r.fulfill({ json: state });
  });
  await page.goto(`/s/opencode-api/${ID}`);
  return { decisions };
}

test("a request without its arguments says so and can be allowed once", async ({ page }) => {
  const { decisions } = await setup(page);
  const card = page.getByTestId("structured-question-dock").getByTestId("structured-request");
  // The card's own line, ahead of the collapsed Details that also carry the payload.
  const note = card.getByText(NOTE).first();
  await expect(note).toBeVisible();
  await expect(note).toBeInViewport();
  const allow = card.getByRole("button", { name: "Allow once", exact: true });
  await expect(allow).toBeEnabled();
  await expect(card.getByRole("button", { name: "Deny", exact: true })).toBeEnabled();
  await allow.click();
  await expect.poll(() => decisions.map((d) => d.decision)).toEqual(["approve"]);
});
