/** A save from the canvas or the wizard sends the WHOLE automation (#3033). So a stored one that is
 *  opened and saved unchanged must come back exactly as it was, whatever starts it and whatever it
 *  does: anything lost here would be lost by changing its name. */
import { describe, expect, it } from "vitest";

import { PLUGIN_IDS, type Automation, type AutomationAction, type AutomationConfig, type Trigger } from "../types/automations";
import { bodyFromForm, formFromAutomation } from "./automations";

const HOOK = "0a1b2c3d4e5f6a7b";
const text = { text: "hello" };
const number = { path: "pull_request.number", type: "number" as const };
const policy = { concurrency: "allow" as const, max_concurrent: 2, max_runs_per_day: 7, pause_after_failures: 4, expires_at: 1_900_000_000 };
const manual: Trigger = { kind: "manual" };
const hook: Trigger = { kind: "webhook", webhook_id: HOOK };
const plugin = (id: (typeof PLUGIN_IDS)[number], inputs: Record<string, unknown>, from_delivery?: object) =>
  ({ kind: "plugin", plugin: id, version: 1, inputs, ...(from_delivery ? { from_delivery } : {}) }) as AutomationAction;

const TRIGGERS: Record<string, Trigger> = {
  manual,
  once: { kind: "once", at: "2030-01-02T03:04", tz: "Europe/Berlin" },
  minutes: { kind: "schedule", cadence: { kind: "interval", every: 20, unit: "minutes" }, tz: "UTC" },
  hours: { kind: "schedule", cadence: { kind: "interval", every: 6, unit: "hours" }, tz: "UTC" },
  daily: { kind: "schedule", cadence: { kind: "daily", time: "03:00" }, tz: "Europe/Berlin" },
  weekly: { kind: "schedule", cadence: { kind: "weekly", days: ["mon", "fri"], time: "09:30" }, tz: "UTC" },
  monthly: { kind: "schedule", cadence: { kind: "monthly", day: 28, time: "10:00" }, tz: "UTC" },
  webhook: hook,
  "webhook with events": {
    ...hook,
    when: [
      { path: "action", op: "one_of", value: ["opened", "synchronize"] },
      { path: "pull_request.draft", op: "is_false" },
      { path: "pull_request.number", op: "is", value: 12 },
      { path: "sender.login", op: "is_not", value: "bot" },
      { path: "labels[].name", op: "contains", value: "ready" },
      { path: "forced", op: "is", value: true },
      { path: "review", op: "missing" },
    ],
    once_per: ["repository.full_name", "pull_request.head.sha"],
  },
  "webhook with an end the form does not write": {
    ...hook,
    once_per: ["pull_request.number"],
    done_when: { when: [{ path: "action", op: "is", value: "closed" }], same: ["pull_request.number"] },
  },
};

const ACTIONS: Record<string, [AutomationAction, Trigger?]> = {
  start_mission: [{ kind: "start_mission", project_id: "p1", instruction: text, autonomy: "dispatch_auto_choose" }],
  "start_mission whose agents skip": [
    { kind: "start_mission", project_id: "p1", instruction: text, autonomy: "propose", bypass: true },
  ],
  start_session: [{ kind: "start_session", engine: "codex-api", model: null, folder: "/repo", bypass: true, message: text }],
  "start_session as a specialist": [
    {
      kind: "start_session", engine: "claude-api", model: null, folder: "/repo", bypass: false,
      message: { template_id: "t1", values: { a: "x" }, from_delivery: { n: number } },
      specialist: { specialist_id: "reviewer", version: 3 }, close_when_done: true,
    },
    hook,
  ],
  send_to_session: [{ kind: "send_to_session", session_key: "claude-api:9a41c0de-1111-4111-8111-2c7b2c7b2c7b", message: text }],
  tell_hq: [{ kind: "tell_hq", message: { template_id: "t1", values: { a: "x" } } }],
  send_message: [plugin("send_message", { connector: "c_0123456789ab", recipient: "-1009", message: text })],
  call_webhook: [
    plugin(
      "call_webhook",
      { destination: "https://example.com/in", allow_private: true, fields: { kind: "build" } },
      { number },
    ),
    hook,
  ],
  publish_artifact: [plugin("publish_artifact", { project_id: "p1", path: "out/report.html", title: "Report", why: "nightly" })],
  write_memory: [plugin("write_memory", { project_id: "p1", title: "Note", message: text })],
  run_command: [
    plugin(
      "run_command",
      {
        project_id: "p1",
        argv: [{ value: "make" }, { value: "-C", option: true }, { value: "site" }, { from: "arg_3" }],
        env: [{ name: "MODE", value: "fast" }, { name: "PR", from: "env_pr" }],
        timeout_minutes: 7,
        outputs: { build_id: "text" },
      },
      { arg_3: number, env_pr: number },
    ),
    hook,
  ],
  run_script: [
    plugin("run_script", { project_id: "p1", script: "tools/x.sh", args: [{ value: "a b" }], env: [], timeout_minutes: 5, outputs: {} }),
  ],
  close_session: [plugin("close_session", { automation_id: "a2" }, { number }), { ...hook, when: [{ path: "action", op: "is", value: "closed" }] }],
  run_playbook: [
    plugin("run_playbook", { project_id: "p1", flow_id: "main", team: { "o1.fix": { id: "fixer", version: 1 } }, start: "approval" }),
  ],
  "run_playbook for an item": [
    plugin(
      "run_playbook",
      {
        project_id: "p1", flow_id: "main", team: {}, start: "unattended", item: "pull_request", per_item: 7,
        variable: "work_branch", close: "routine", bypass: true, wake_when: [{ path: "review.state", op: "exists" }],
      },
      {
        repo: { path: "repository.html_url", type: "choice", choices: ["https://forge.example/org/app"] },
        number,
        revision: { path: "pull_request.head.sha", type: "text" },
      },
    ),
    hook,
  ],
};

const back = (config: AutomationConfig) =>
  bodyFromForm(formFromAutomation({ id: "a1", enabled: true, ...config } as unknown as Automation, "UTC"));

describe("a stored automation, opened and saved unchanged", () => {
  it.each(Object.entries(TRIGGERS))("keeps what starts it: %s", (_, trigger) => {
    const config = { name: "n", trigger, action: ACTIONS.start_session[0], policy };
    expect(back(config)).toEqual(config);
  });

  it.each(Object.entries(ACTIONS))("keeps what it does: %s", (_, [action, trigger = manual]) => {
    const config = { name: "n", trigger, action, policy };
    expect(back(config)).toEqual(config);
  });

  it("covers every action there is", () => {
    const seen = Object.values(ACTIONS).map(([a]) => (a.kind === "plugin" ? a.plugin : a.kind));
    expect(new Set(seen)).toEqual(new Set(["start_mission", "start_session", "send_to_session", "tell_hq", ...PLUGIN_IDS]));
  });
});
