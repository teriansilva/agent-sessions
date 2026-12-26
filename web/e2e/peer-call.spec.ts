import { expect, test, type Page } from "@playwright/test";

import { FAKE_MIC } from "./callFixture";
import {
  GPU,
  GRANT_A,
  RENDER_TURNS,
  controlsAtLeast44,
  noHorizontalOverflow,
  openPane,
  setup,
  snapshot,
  type Json,
} from "./shareFixture";

// Calling a session another instance shares (#2518 P4), in a real browser on both projects. The
// call runs on THIS instance, on its own voice, with the share as its party: no audio crosses to
// the owner. The owner offers it by listing `call` in its snapshot's tools; the screen it opens
// has no Back to HQ and no Stop (the turn is the owner's to stop). The server is mocked: `/api/**`
// by route (`shareFixture.ts`) and the call socket by `page.routeWebSocket`.

test.use(FAKE_MIC);

/** The title gpu-box lists GRANT_A under (`FakeShare`'s rows). */
const SHARED_TITLE = "Tune the render queue";
const KEY = `peer:${GPU}/codex-api:${GRANT_A}`;

async function share(page: Page, tools: string[]) {
  await setup(page, (f) => {
    f.remote[0] = { ...f.remote[0], level: "send" };
    f.onRead = (kind, grant) => {
      if (grant === GRANT_A && kind === "snapshot") {
        return { json: { ...(snapshot(RENDER_TURNS) as Json), tools, files: true, images: true, held_uploads: [] } };
      }
      return kind === "events"
        ? { json: { link: "L".repeat(24), revision: 5, next_cursor: 5, events: [] } }
        : { json: snapshot(RENDER_TURNS) };
    };
  });
}

async function callsHere(page: Page) {
  const calls: Json[] = [];
  const party = {
    key: KEY,
    title: SHARED_TITLE,
    engine: "Codex",
    project: "gpu-box",
    voice: "sol",
    voice_shared: false,
    bypass: false,
    voices: ["sol", "atlas"],
    remote: true,
  };
  await page.route("**/api/voice/capabilities", (r) =>
    r.fulfill({
      json: {
        configured: true,
        runtime: true,
        available: false,
        reason: "HQ's AI endpoint is not configured",
        sessions: true,
        session_reason: "",
        captions: true,
        mic: "open",
        active_call: null,
        destinations: { stt: "lan", tts: "lan", ai: null, stt_host: "gpu-1.lan:8000", tts_host: "gpu-1.lan:8880", ai_host: "" },
      },
    }),
  );
  await page.route("**/api/voice/calls", (r) => {
    calls.push(r.request().postDataJSON() as Json);
    return r.fulfill({
      status: 201,
      json: { id: "call1", conversation_id: "c".repeat(32), contact: null, state: "dialing",
              muted: false, elapsed_s: 0, ended_reason: "", party },
    });
  });
  await page.route(/\/api\/voice\/calls\/[^/]+$/, (r) => r.fulfill({ json: {} }));
  await page.routeWebSocket(/\/ws\/voice\//, (ws) => {
    ws.onMessage((m) => {
      if (typeof m === "string" && JSON.parse(m).t === "hello") {
        ws.send(JSON.stringify({ t: "state", state: "dialing" }));
        ws.send(JSON.stringify({ t: "connected" }));
        ws.send(JSON.stringify({ t: "state", state: "thinking" }));
        ws.send(JSON.stringify({ t: "progress", step: "Running a command.", steps: 1 }));
      }
    });
  });
  return calls;
}

test("an owner that offers call: Call sits in the tray and calls the share itself, with no HQ and no Stop", async ({
  page,
}) => {
  await share(page, ["send_now", "upload", "call"]);
  const calls = await callsHere(page);
  const pane = await openPane(page);
  const tools = pane.getByTestId("remote-tools");
  const call = tools.getByTestId("structured-call");
  await expect(call).toBeVisible();
  await expect(call).toHaveAccessibleName(`Call ${SHARED_TITLE}`);
  await noHorizontalOverflow(page);
  await controlsAtLeast44(tools);
  await call.click();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0]).toMatchObject({ party: KEY });
  const panel = page.getByTestId("call-panel");
  await expect(panel).toHaveAttribute("data-phase", "connected");
  await expect(panel.getByTestId("call-party-title")).toHaveText(SHARED_TITLE);
  await expect(panel.getByTestId("call-work")).toContainText("Only the owner can stop it.");
  await expect(page.getByTestId("call-stop")).toHaveCount(0);
  await expect(page.getByTestId("call-back-hq")).toHaveCount(0);
});

test("an owner without call offers no Call, even where calls are set up here", async ({ page }) => {
  await share(page, ["send_now", "upload"]);
  await callsHere(page);
  const pane = await openPane(page);
  await expect(pane.getByTestId("remote-tools")).toBeVisible();
  await expect(pane.getByTestId("structured-call")).toHaveCount(0);
});
