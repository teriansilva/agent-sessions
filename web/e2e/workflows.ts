/** A small, STATEFUL stand-in for `/api/workflows` (#2604), shaped like `routes/workflows.py`.
 *
 *  Stateful because the flows under test are sequences: a preview that writes nothing, an install
 *  bound to that preview's digest, then the list and the workflow's page. Like the server, an
 *  install is identified by its `request_id` (the same one twice is one workflow) and refuses a
 *  digest it did not hand out. Every request is recorded, so a spec asserts what the page SENT.
 *  Register it AFTER `mockAutomations` (the later route wins). */
import type { Page, Route } from "@playwright/test";

import { WORKFLOWS_API } from "../src/lib/apiPaths";

type Json = Record<string, unknown>;

export const ENGINES = [{ id: "claude-api", label: "Claude Code (API)" }];
const LIMITS = { max_runs_per_day: 24, pause_after_failures: 3, max_run_minutes: 30 };

export const PRICE = {
  id: "watch-a-price",
  title: "Watch a price",
  summary: "Checks products or pages, keeps the price history and marks price drops in its report.",
  category: "monitoring",
  runs_as: "session",
  first_run: true,
  questions: [
    { name: "targets", type: "lines", label: "What should I watch?", required: true, hint: "Product pages or search terms, one per line." },
    { name: "when", type: "schedule", label: "How often?", required: false, default: "daily 08:00" },
    {
      name: "drop",
      type: "choice",
      label: "Which price drop should the report mark?",
      required: false,
      default: "5 percent or more",
      choices: ["Any drop", "5 percent or more", "10 percent or more", "20 percent or more"],
    },
  ],
  limits: LIMITS,
  blocks: [
    { kind: "automation", name: "Repeats on a schedule", detail: "starts one session per run" },
    { kind: "template", name: "Watch a price", detail: "variables: targets, drop" },
  ],
  note: "No specialist and no skill: the template is the whole job.",
  in_use: 0,
};
export const REPORT = {
  id: "keep-a-report-up-to-date",
  title: "Keep a report up to date",
  summary: "Researches a topic on the web on a schedule and updates one report with sources.",
  category: "research",
  runs_as: "session",
  first_run: true,
  questions: [
    { name: "topic", type: "text", label: "What is the report about?", required: true },
    { name: "when", type: "schedule", label: "How often should I update it?", required: false, default: "weekly mon 07:00" },
    { name: "focus", type: "text", label: "Anything to focus on?", required: false, hint: "Optional." },
  ],
  limits: { ...LIMITS, max_runs_per_day: 4 },
  blocks: [
    { kind: "automation", name: "Repeats on a schedule", detail: "starts one session per run" },
    { kind: "template", name: "Keep a report up to date", detail: "variables: topic, focus" },
    { kind: "specialist", name: "Researcher", detail: "runs on the API agent you pick" },
    { kind: "skill", name: "research-with-citations", detail: "the Researcher’s method" },
  ],
  in_use: 1,
};

/** A mission item (#2653): it installs nothing and asks only which project has its playbook. */
export const MISSION = {
  id: "reviewed-research-brief",
  title: "Reviewed research brief",
  summary:
    "Prepares a research mission on a schedule: one specialist drafts with sources, a second reviews. You approve each run before any agent starts.",
  category: "research",
  runs_as: "mission",
  first_run: false,
  questions: [{ name: "when", type: "schedule", label: "How often?", required: false, default: "weekly mon 08:00" }],
  limits: { max_runs_per_day: 2, pause_after_failures: 3 },
  mission: { playbook: "research-brief", flow: "research", title: "Research brief" },
  blocks: [
    {
      kind: "automation",
      name: "Repeats on a schedule",
      detail: "prepares one mission per run; you approve it before any agent starts",
    },
    {
      kind: "playbook",
      name: "Research brief",
      detail: "the one deployed in the project you pick; its team comes from your specialists",
    },
  ],
  note: "Installs nothing: it uses a playbook you deployed and your specialists.",
  in_use: 0,
};
export const PLAYBOOK_NEED = {
  code: "playbook",
  title: "Needs the playbook “Research brief” deployed in a project",
  detail: "Deploy it in a project and give its procedure a team from your specialists. This item installs neither.",
  fix: "playbooks",
};
export interface MissionProject {
  id: string;
  name: string;
  ready: boolean;
  reason: string;
}

/** What a preview says a setup creates or uses (#2653), as `install._planned_blocks` does. */
function plannedBlocks(defn: Json, folder: string, specialist: string): Json[] {
  const carried = specialist === "new" || specialist === "reused";
  return [
    {
      kind: "automation",
      name: defn.title,
      detail: carried
        ? "Starts one session per run, on its schedule, as the specialist below and with the template below."
        : "Starts one session per run, on its schedule, with the template below.",
      new: true,
    },
    { kind: "template", id: "wf-0000beef", name: defn.title, detail: "The instructions.", new: true },
    ...(carried
      ? [
          { kind: "specialist", id: "wf-researcher", name: "Researcher", detail: "The role each run works as.", new: true },
          { kind: "skill", id: "research-with-citations", name: "research-with-citations", detail: "In your Library already; used unchanged.", new: false },
        ]
      : []),
    folder
      ? { kind: "folder", name: folder, detail: "Yours already.", new: false }
      : { kind: "project", name: defn.title, detail: `/home/operator/projects/${defn.id}-0000beef`, new: true },
  ];
}

export const NEEDS = [
  {
    code: "api_agent",
    title: "Needs an API agent that can start unattended",
    detail: "No signed-in agent can run a workflow yet.",
    fix: "agents",
  },
  {
    code: "project_root",
    title: "Needs a place for projects",
    detail: "BattleLab has no projects folder configured, so it cannot create this workflow's folder.",
    fix: "project_roots",
  },
];

export interface FakeWorkflow extends Json {
  id: string;
  title: string;
  state: string;
  status: string;
  first_run: string;
  answers: Json;
}

/** The automation every faked setup makes: the address a set-up workflow forwards to (#2653). */
export const WF_AUTOMATION_ID = "7ffec9a6d0214521";

export function workflow(over: Json = {}): FakeWorkflow {
  const now = Math.floor(Date.now() / 1000);
  return {
    id: "02cdbcc4017e08eb",
    definition_id: PRICE.id,
    title: PRICE.title,
    state: "ready",
    status: "on",
    error: "",
    engine: "claude-api",
    project_id: "p-e100413e",
    automation_id: WF_AUTOMATION_ID,
    folder: "/home/operator/projects/watch-a-price-02cdbcc4",
    trigger: { kind: "schedule", cadence: { kind: "daily", time: "08:00" }, tz: "Europe/Berlin" },
    paused_reason: "",
    next_run_at: now + 20 * 3600,
    first_run: "",
    latest: null,
    drift: null,
    limits: LIMITS,
    created_at: now - 3600,
    answers: { targets: ["gpu 5080"], when: "daily 08:00", drop: "5 percent or more" },
    definition: PRICE,
    parts: [],
    in_progress: false,
    ...over,
  } as FakeWorkflow;
}

function cadence(when: string): Json {
  const [every, a, b] = when.split(" ");
  if (every === "hourly") return { kind: "interval", every: 1, unit: "hours" };
  if (every === "weekly") return { kind: "weekly", days: [a], time: b };
  return { kind: "daily", time: a };
}

/** A folder the fake refuses, the way the server refuses one outside the project folders. */
export const REFUSED_FOLDER = "/home/operator/Documents/tax";
const filesOf = (defn: { id: string }) => `workflows/${defn.id}-0000beef`;
const FOLDER_NEED = {
  code: "folder",
  title: "That folder is outside your project folders",
  detail: "A workflow can only be set up in a folder inside your project folders.",
  fix: "project_roots",
};

function lines(defn: typeof PRICE, body: Json): string[] {
  const answers = (body.answers ?? {}) as Json;
  const when = String(answers.when ?? defn.questions[1].default);
  const c = cadence(when);
  const words =
    c.kind === "interval" ? "Every 1 hours" : c.kind === "weekly" ? `Every ${a(c)} at ${c.time}` : `Every day at ${c.time}`;
  const folder = typeof body.folder === "string" ? body.folder : "";
  return [
    ...(folder
      ? [`Create no project. Use the folder ${folder}.`, `Keep this workflow’s own files in ${filesOf(defn)}/ inside it.`]
      : [`Create a project “${defn.title}” in /home/operator/projects/${defn.id}-0000beef.`]),
    `Start a session: Claude Code (API), in ${folder || "that folder"}. ${words}.`,
    "The session asks before it uses a tool. Permission bypass: off.",
    ...(folder ? ["A tool you allow can reach files outside this folder."] : []),
    `At most ${defn.limits.max_runs_per_day} runs a day. It pauses after 3 failures in a row. A run is stopped after 30 minutes. Tokens per run are not limited.`,
    ...(body.run_now === false ? [] : ["Run once now, then on its schedule."]),
  ];
}
const a = (c: Json) => String((c.days as string[])[0]);

/** The digest the fake binds a preview to: everything the confirmation covers, as text. */
const digest = (body: Json) =>
  `d-${JSON.stringify([body.definition_id, body.answers, body.engine ?? "", body.run_now ?? true, body.folder ?? "", ...(body.specialist === false ? ["no-specialist"] : [])])}`;

export interface WorkflowFake {
  workflows: FakeWorkflow[];
  requests: { method: string; path: string; body: Json | null; query: string }[];
  /** Definitions carry these needs (the "can't be set up yet" state). */
  needs: Json[];
  /** Why the picked agent cannot carry an item's specialist; empty: it can (#2653). */
  noSpecialist: string;
  /** Needs only a preview reports: the definitions said "ready", then the thing went away. */
  previewNeeds: Json[];
  /** Fail the next list read with this status. */
  failList: number;
  /** Fail the next read of ONE workflow with this status. */
  failOne: number;
  /** Fail the next read of the definitions with this status. */
  failDefinitions: number;
  /** Offer the mission item too, with these projects having its playbook deployed (#2653). */
  addMission: (projects: MissionProject[]) => void;
  /** Definitions that fit no folder: left out when the definitions are asked for one (#2624). */
  unfit: string[];
  /** Folders refused the way `REFUSED_FOLDER` is. */
  refuse: string[];
  /** Hold every install this long, so a second click lands while the first is in flight. */
  installDelayMs: number;
  /** Carry out this many installs and then drop their answers: the install happened, and the
   *  page never hears of it. */
  dropInstallAnswers: number;
  /** What a Remove answers for a workflow with a run in progress. */
  activeSession: string | null;
}

export async function mockWorkflows(page: Page, initial: FakeWorkflow[] = []): Promise<WorkflowFake> {
  const fake: WorkflowFake = {
    workflows: initial.map((w) => ({ ...w })),
    requests: [],
    needs: [],
    noSpecialist: "",
    previewNeeds: [],
    failList: 0,
    failOne: 0,
    failDefinitions: 0,
    addMission: (projects) => {
      defs.push(MISSION);
      missionProjects = projects;
    },
    unfit: [],
    refuse: [],
    installDelayMs: 0,
    dropInstallAnswers: 0,
    activeSession: null,
  };
  const byRequest = new Map<string, FakeWorkflow>();
  const refusedFolder = (f: unknown) =>
    typeof f === "string" && (f === REFUSED_FOLDER || fake.refuse.includes(f));
  const defs: Json[] = [REPORT, PRICE];
  let missionProjects: MissionProject[] = [];
  const missionNeeds = () => (missionProjects.some((p) => p.ready) ? [] : [PLAYBOOK_NEED]);
  /** As `install._resolve_mission`: one ready project is taken, several are asked for. */
  const missionPreview = (b: Json) => {
    const ready = missionProjects.filter((p) => p.ready);
    const asked = missionProjects.find((p) => p.id === b.project_id);
    const pick = asked ?? (ready.length === 1 ? ready[0] : undefined);
    const needs = missionNeeds().length
      ? missionNeeds()
      : !pick
        ? [{ code: "project", title: "Choose the project it runs in", detail: "More than one project has this playbook deployed.", fix: "" }]
        : !pick.ready
          ? [{ code: "project", title: `“${pick.name}” can’t start it yet`, detail: pick.reason, fix: "playbooks" }]
          : [];
    const base = { definition: MISSION, answers: b.answers, ready: needs.length === 0, needs, engines: [], run_now: false, projects: missionProjects };
    if (needs.length || !pick) return base;
    return {
      ...base,
      engine: null,
      project: { id: pick.id, name: pick.name },
      folder: `/home/operator/projects/${pick.id}`,
      files: null,
      lines: [
        `Create nothing but the automation. Use the playbook “Research brief” deployed in the project “${pick.name}”, and your specialists as its team.`,
        "Run the playbook “Research brief”, procedure “Question to reviewed brief”.",
        "Each run prepares a mission. No agent starts until you approve it on its card.",
      ],
      blocks: [
        { kind: "automation", name: MISSION.title, detail: "Prepares one mission per run, on its schedule, from the playbook below.", new: true },
        { kind: "playbook", id: "research-brief", name: "Research brief", detail: `Deployed in “${pick.name}”. Procedure: Question to reviewed brief.`, new: false },
        { kind: "specialist", id: "researcher", name: "researcher", detail: "Version 1, for the step “o1.draft”.", new: false },
        { kind: "specialist", id: "reviewer", name: "reviewer", detail: "Version 2, for the step “o1.review”.", new: false },
        { kind: "project", id: pick.id, name: pick.name, detail: "Yours already.", new: false },
      ],
      bound_digest: `d-mission-${pick.id}-${JSON.stringify(b.answers)}`,
    };
  };
  const prefix = new RegExp(`^${WORKFLOWS_API}`);
  await page.route(new RegExp(`${WORKFLOWS_API}(/[^?]*)?(\\?.*)?$`), async (route: Route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname.replace(prefix, "");
    const method = req.method();
    const body = (req.postDataJSON?.() ?? null) as Json | null;
    const query = new URL(req.url()).searchParams;
    fake.requests.push({ method, path, body, query: query.toString() });
    const json = (status: number, payload: unknown) => route.fulfill({ status, json: payload });
    const parts = path.split("/").filter(Boolean);
    const now = Math.floor(Date.now() / 1000);
    const preview = (b: Json): Json => {
      if (b.definition_id === MISSION.id) return missionPreview(b);
      const defn = defs.find((d) => d.id === b.definition_id)!;
      const needs = refusedFolder(b.folder)
        ? [FOLDER_NEED]
        : [...fake.needs, ...fake.previewNeeds];
      const ready = needs.length === 0;
      const folder = typeof b.folder === "string" ? b.folder : "";
      const brings = (defn as Json).blocks?.some((x: Json) => x.kind === "specialist");
      const state = !brings ? "" : b.specialist === false ? "off" : fake.noSpecialist ? "unavailable" : "new";
      return {
        definition: defn,
        answers: b.answers,
        ready,
        needs,
        engines: ready ? ENGINES : [],
        run_now: b.run_now !== false,
        ...(ready
          ? {
              engine: "claude-api",
              project: folder ? null : { name: defn.title, folder: `/home/operator/projects/${defn.id}-0000beef` },
              folder: folder || `/home/operator/projects/${defn.id}-0000beef`,
              files: folder ? filesOf(defn) : null,
              lines: lines(defn as typeof PRICE, b),
              blocks: plannedBlocks(defn as Json, folder, state),
              ...(state
                ? {
                    specialist: {
                      title: "Researcher",
                      state,
                      ...(state === "unavailable" ? { why: fake.noSpecialist } : {}),
                    },
                  }
                : {}),
              bound_digest: digest(b),
            }
          : {}),
      };
    };

    if (parts[0] === "definitions" && method === "GET") {
      if (fake.failDefinitions) {
        const status = fake.failDefinitions;
        fake.failDefinitions = 0;
        return json(status, { detail: "the workflows store is busy" });
      }
      const folder = query.get("folder");
      // For a folder: only what fits it, and the folder itself replaces the projects-folder need.
      const needs =
        folder === null
          ? fake.needs
          : [
              ...fake.needs.filter((n) => n.code !== "project_root"),
              ...(refusedFolder(folder) ? [FOLDER_NEED] : []),
            ];
      return json(200, {
        definitions: defs
          // A refused folder is not looked into: nothing is filtered by fit.
          .filter((d) => folder === null || refusedFolder(folder) || !fake.unfit.includes(d.id))
          // A mission item is never offered for a folder, and has its own one need.
          .filter((d) => folder === null || d.id !== MISSION.id)
          .map((d) => ({ ...d, needs: d.id === MISSION.id ? missionNeeds() : needs })),
        engines: needs.length ? [] : ENGINES,
        ...(folder === null ? {} : { folder }),
      });
    }
    if (parts[0] === "preview" && parts.length === 1 && method === "POST") {
      if (!defs.some((d) => d.id === body?.definition_id)) return json(404, { detail: "no such workflow" });
      return json(200, preview(body!));
    }
    if (!parts.length && method === "GET") {
      if (fake.failList) {
        const status = fake.failList;
        fake.failList = 0;
        return json(status, { detail: "the workflows store is busy" });
      }
      return json(200, { workflows: fake.workflows });
    }
    if (!parts.length && method === "POST") {
      if (fake.installDelayMs) await new Promise((r) => setTimeout(r, fake.installDelayMs));
      const b = body!;
      if (b.consent !== true || b.bound_digest !== (preview(b).bound_digest ?? digest(b)))
        return json(409, {
          detail: "what this workflow would do changed since you read it — review it again",
          preview: preview(b),
        });
      const rid = String(b.request_id);
      let w = byRequest.get(rid);
      // The same id with other inputs is not the same operation: refused, as the store does.
      if (w && JSON.stringify(w.answers) !== JSON.stringify(b.answers))
        return json(409, { detail: "this setup was already started with other answers; start a new one" });
      if (!w) {
        const defn = defs.find((d) => d.id === b.definition_id)!;
        const answers = b.answers as Json;
        const runNow = b.run_now !== false && defn.id !== MISSION.id;
        w = workflow({
          id: `${(fake.workflows.length + 1).toString(16).padStart(4, "0")}c0ffee123456`,
          definition_id: defn.id,
          title: defn.title,
          definition: defn,
          answers,
          ...(typeof b.folder === "string" ? { project_id: null, folder: b.folder, files: filesOf(defn) } : {}),
          trigger: { kind: "schedule", cadence: cadence(String(answers.when ?? "daily 08:00")), tz: "Europe/Berlin" },
          first_run: runNow ? "started" : "",
          latest: runNow
            ? { run_id: "run-1", at: now, result_class: "pending", reason: "", session_key: "claude-api:first-run", result: null }
            : null,
          created_at: now,
        });
        byRequest.set(rid, w);
        fake.workflows.push(w);
      }
      if (fake.dropInstallAnswers > 0) {
        fake.dropInstallAnswers -= 1;
        return route.abort("connectionreset");
      }
      return json(201, w);
    }
    const w = fake.workflows.find((x) => x.id === parts[0]);
    if (!w) return json(404, { detail: "no such workflow" });
    if (parts.length === 1 && method === "GET") {
      if (fake.failOne) {
        const status = fake.failOne;
        fake.failOne = 0;
        return json(status, { detail: "the workflows store is busy" });
      }
      return json(200, w);
    }
    if (parts.length === 1 && method === "DELETE") {
      fake.workflows = fake.workflows.filter((x) => x !== w);
      return json(200, {
        removed: true,
        kept: { project_id: w.project_id, folder: w.folder },
        active_session: fake.activeSession,
      });
    }
    if (parts[1] === "preview" && method === "POST") {
      const b = { definition_id: w.definition_id, answers: body?.answers, run_now: false };
      const defn = defs.find((d) => d.id === w.definition_id)!;
      return json(200, {
        answers: body?.answers,
        lines: lines(defn as typeof PRICE, b).slice(1),
        bound_digest: digest(b),
      });
    }
    if (parts.length === 1 && method === "PATCH") {
      const b = { definition_id: w.definition_id, answers: body?.answers, run_now: false };
      if (body?.consent !== true || body.bound_digest !== digest(b))
        return json(409, { detail: "what this workflow would do changed since you read it — review it again" });
      w.answers = body.answers as Json;
      w.trigger = { kind: "schedule", cadence: cadence(String(w.answers.when)), tz: "Europe/Berlin" };
      return json(200, w);
    }
    if (parts[1] === "confirm" && method === "POST") {
      const drift = w.drift as Json | null;
      if (!drift || body?.scope_digest !== drift.scope_digest)
        return json(409, { detail: "what this automation would do changed since you read it — review it again" });
      w.drift = null;
      w.status = "on";
      return json(200, w);
    }
    if (parts[1] === "continue" && method === "POST") {
      w.state = "ready";
      w.status = "on";
      w.error = "";
      w.parts = (w.parts as Json[]).map((p) => ({ ...p, state: "done" }));
      w.first_run = "started";
      w.automation_id ??= WF_AUTOMATION_ID;
      return json(200, w);
    }
    if (parts[1] === "pause" && method === "POST") {
      w.status = "paused";
      w.next_run_at = null;
      return json(200, w);
    }
    if (parts[1] === "resume" && method === "POST") {
      w.status = "on";
      w.next_run_at = now + 3600;
      return json(200, w);
    }
    if (parts[1] === "run" && method === "POST") {
      w.latest = { run_id: "run-now", at: now, result_class: "pending", reason: "", session_key: "claude-api:run-now", result: null };
      return json(202, w);
    }
    return json(405, { detail: `unmocked ${method} ${path}` });
  });
  return fake;
}
