/** One automation's flow as nodes and arrows (#2981 P1a). Pure: the canvas and the list both draw
 *  this result, so they can't show different things. It decides nothing: every state word and reason
 *  is the server's, through the same functions the mission page uses (`missionStepState`).
 *
 *  An arrow means "runs after". No arrow says a value was handed over: nothing records that yet. */
import { actionIdOf, actionLabel, isPluginId, outcomeWord, runTriggerWords, triggerWords } from "../../lib/automations";
import { BLOCK_KINDS, blockPath } from "../../lib/automationBlocks";
import { sessionPathFromKey } from "../../lib/format";
import { missionLink } from "../../lib/missionLink";
import { automationEditPath, specialistPath } from "../../lib/routes";
import type { AutomationFlow, FlowStep } from "../../types/automationFlow";
import type { ActionKind, AutomationAction, AutomationBlock } from "../../types/automations";
import type { LedTone } from "../hud/Meters";
import { ledTone, reasonOf, stateOf } from "../pulse/missionStepState";
import { missionStateLabel } from "../pulse/missionState";

type T = (id: string, values?: Record<string, unknown>) => string;

export type FlowKind = "start" | "action" | "mission" | "step";
export interface FlowLink {
  to: string;
  label: string;
}
/** A step's agent, by the session it runs in. */
export interface FlowAgent {
  /** `<engine>:<id>`. */
  key: string;
  step: string;
  title: string;
  round: number;
}

export interface FlowNode {
  id: string;
  kind: FlowKind;
  title: string;
  /** Who or what, in one line. */
  detail: string;
  /** Null where there is nothing to report: a plan has no states. */
  state: { word: string; tone: LedTone } | null;
  /** Being worked on right now, by a record. */
  working: boolean;
  /** Why it waits, for the canvas; also the first of `notes`. */
  why: string | null;
  /** The newest session that worked on this step. */
  agent: FlowAgent | null;
  /** Everything else there is to say, one sentence each. */
  notes: string[];
  links: FlowLink[];
  /** The objective a step belongs to. */
  group: string | null;
}
export interface FlowEdge {
  id: string;
  from: string;
  to: string;
  kind: "order" | "rework";
  label: string;
  /** The hand-off the working step was started by. */
  live: boolean;
}
export interface FlowGroup {
  id: string;
  title: string;
  members: string[];
}
export interface FlowPicture {
  nodes: FlowNode[];
  edges: FlowEdge[];
  groups: FlowGroup[];
  /** Steps exist, so there is something to show or hide. */
  steps: number;
}

export const START = "flow:start";
export const ACTION = "flow:action";
export const MISSION = "flow:mission";
export const stepNode = (id: string) => `step:${id}`;

const TONE: Record<"up" | "degraded" | "down" | "idle", LedTone> = {
  up: "up",
  degraded: "att",
  down: "down",
  idle: "idle",
};

function blockLink(b: AutomationBlock, t: T): FlowLink | null {
  const to = b.missing ? null : blockPath(b);
  if (!to) return null;
  const kind = Object.prototype.hasOwnProperty.call(BLOCK_KINDS, b.kind) ? BLOCK_KINDS[b.kind] : null;
  return { to, label: kind ? kind.open(t, b.name) : b.name };
}

const links = (all: (FlowLink | null)[]): FlowLink[] => {
  const seen = new Set<string>();
  return all.filter((l): l is FlowLink => !!l && !seen.has(l.to) && !!seen.add(l.to));
};

const missing = (blocks: AutomationBlock[], t: T) =>
  blocks.filter((b) => b.missing).map((b) => t("flow.missing", { name: b.name }));

/** The gallery's own name for an action this build has no words for (a newer server). */
function actionName(a: NonNullable<AutomationFlow["automation"]["action"]>): string {
  const id = actionIdOf(a as unknown as AutomationAction);
  const known = id && (a.kind !== "plugin" || isPluginId(id));
  const words = known ? actionLabel(id as ActionKind) : "";
  return words && words !== actionLabel(undefined) ? words : (a.label ?? a.kind);
}

function startNode(flow: AutomationFlow, t: T): FlowNode {
  const { automation: a, run } = flow;
  const words = triggerWords(a.trigger);
  const hooks = a.blocks.filter((b) => b.kind === "webhook");
  return {
    id: START,
    kind: "start",
    title: words.label,
    detail: words.detail,
    state: null,
    working: false,
    why: null,
    agent: null,
    notes: [...(run ? [t("flow.startedBy", { how: runTriggerWords(run) })] : []), ...missing(hooks, t)],
    links: links([
      ...hooks.map((b) => blockLink(b, t)),
      { to: automationEditPath(a.id), label: t("flow.editStart") },
    ]),
    group: null,
  };
}

function actionNode(flow: AutomationFlow, t: T): FlowNode {
  const { automation: a, run } = flow;
  const act = a.action;
  const parts = a.blocks.filter((b) => b.kind !== "webhook");
  const out = run ? outcomeWord(run.outcome, run.state) : null;
  const session = run?.session_key ? sessionPathFromKey(run.session_key) : null;
  return {
    id: ACTION,
    kind: "action",
    title: act ? actionName(act) : actionLabel(undefined),
    detail: parts.map((b) => b.name).join(", "),
    state: out ? { word: out.word, tone: TONE[out.tone] } : null,
    // A run that started a mission is worked on in the mission's steps.
    working: !!run && !run.mission_id && (run.state === "dispatching" || run.outcome === "started"),
    why: run?.reason || null,
    agent: null,
    notes: [
      ...(run?.reason ? [run.reason] : []),
      ...(act?.start === "approval" ? [t("flow.startApproval")] : []),
      ...(act?.start === "unattended" ? [t("flow.startUnattended")] : []),
      ...(act?.close_when_done ? [t("flow.closeWhenDone")] : []),
      ...missing(parts, t),
    ],
    links: links([
      session ? { to: session, label: t("flow.openSession") } : null,
      ...parts.map((b) => blockLink(b, t)),
      { to: automationEditPath(a.id), label: t("flow.editAction") },
    ]),
    group: null,
  };
}

const MISSION_TONE: Record<string, LedTone> = {
  dispatching: "draft",
  running: "draft",
  review: "att",
  done: "up",
  failed: "down",
};

function missionNode(flow: AutomationFlow, t: T): FlowNode {
  const m = flow.mission;
  const playbook = flow.automation.blocks.find((b) => b.kind === "playbook");
  return {
    id: MISSION,
    kind: "mission",
    title: m?.title || playbook?.name || t("flow.kind.mission"),
    detail: t("flow.steps", { count: flow.steps.length, n: String(flow.steps.length) }),
    working: false,
    why: null,
    agent: null,
    state: m?.state ? { word: missionStateLabel(m.state), tone: MISSION_TONE[m.state] ?? "idle" } : null,
    notes: [],
    links: m ? [{ to: missionLink(m.id), label: t("flow.openMission") }] : [],
    group: null,
  };
}

/** The steps each step runs after: its own, or for the first steps of an objective every last step
 *  of the objectives it comes after. The arrows and the waiting reasons both read this. */
function prerequisites(flow: AutomationFlow): Map<string, FlowStep[]> {
  const { steps } = flow;
  const byId = new Map(steps.map((s) => [s.id, s]));
  const followed = new Set(steps.flatMap((s) => s.after));
  const before = new Map(flow.objectives.map((o) => [o.id, o.after]));
  const lastOf = (objective: string) => steps.filter((s) => s.objective === objective && !followed.has(s.id));
  return new Map(
    steps.map((s) => {
      const own = s.after.flatMap((id) => byId.get(id) ?? []);
      return [s.id, own.length ? own : (before.get(s.objective) ?? []).flatMap(lastOf)];
    }),
  );
}

/** Why a step waits, naming what it waits for by title. */
function waits(s: FlowStep, from: FlowStep[], t: T): string | null {
  if (s.held || s.hold_text || s.refusal) return null; // said in the server's own words
  if (s.derived === "waiting") {
    const open = from.filter((o) => o.derived !== "done").map((o) => o.title);
    if (open.length) return t("flow.waitsFor", { names: open.join(", ") });
  }
  return s.actor === "operator" && s.derived === "ready" ? t("flow.waitsForYou") : null;
}

function stepOf(s: FlowStep, from: FlowStep[], planned: boolean, t: T): FlowNode {
  const st = stateOf(s);
  const last = s.runs[s.runs.length - 1];
  const who = last?.specialist ?? s.assignment?.specialist ?? null;
  const session = last?.session_key ? sessionPathFromKey(last.session_key) : null;
  const reason = planned ? null : (waits(s, from, t) ?? reasonOf(s, st));
  return {
    id: stepNode(s.id),
    kind: "step",
    title: s.title,
    detail:
      s.actor === "operator"
        ? t("flow.you")
        : who
          ? t("flow.specialist", { id: who.id, version: String(who.version) })
          : s.actor === "agent"
            ? t("flow.noSpecialist")
            : s.actor,
    state: planned ? null : { word: st.word, tone: ledTone(s, st) },
    working: !planned && isWorking(s),
    why: reason,
    agent: stepAgents(s, t).at(-1) ?? null,
    notes: [...(reason ? [reason] : []), ...(s.rework ? [s.rework.text] : [])],
    links: links([
      session ? { to: session, label: t("flow.openSession") } : null,
      who ? { to: specialistPath(who.id), label: t("flow.openSpecialist", { id: who.id }) } : null,
    ]),
    group: s.objective,
  };
}

const isWorking = (s: FlowStep) => {
  const last = s.runs[s.runs.length - 1];
  return last?.state === "claimed" || last?.state === "running";
};

/** Every session that worked on a step, oldest round first. */
function stepAgents(s: FlowStep, t: T): FlowAgent[] {
  return s.runs.flatMap((r) => {
    if (!r.session_key || !sessionPathFromKey(r.session_key)) return [];
    const title = r.episode > 1 ? t("flow.history.round", { title: s.title, n: String(r.episode) }) : s.title;
    return [{ key: r.session_key, step: s.id, title, round: r.episode }];
  });
}

/** The shown run's agents by session, each with its step's newest one: an open window stays on its
 *  session when the step goes on in another. */
export function flowAgents(flow: AutomationFlow, t: T): Map<string, { agent: FlowAgent; newest: FlowAgent }> {
  return new Map(
    flow.steps.flatMap((s) => {
      const all = stepAgents(s, t);
      return all.map((agent) => [agent.key, { agent, newest: all[all.length - 1] }] as const);
    }),
  );
}

/** `folded`: the mission is one node and its steps are hidden. */
export function projectFlow(flow: AutomationFlow, folded: boolean, t: T): FlowPicture {
  const nodes = [startNode(flow, t), actionNode(flow, t)];
  const edges: FlowEdge[] = [];
  const order = (from: string, to: string, live = false) =>
    edges.push({ id: `after:${from}:${to}`, from, to, kind: "order", label: "", live });
  order(START, ACTION, nodes[1].working);
  const { steps } = flow;
  const shown = !!flow.mission || steps.length > 0;
  if (shown) {
    nodes.push(missionNode(flow, t));
    order(ACTION, MISSION);
  }
  if (folded && steps.some(isWorking)) nodes[2].working = true;
  if (folded || !steps.length) return { nodes, edges, groups: [], steps: steps.length };

  const ids = new Set(steps.map((s) => s.id));
  const after = prerequisites(flow);
  for (const s of steps) {
    const from = after.get(s.id)!;
    nodes.push(stepOf(s, from, flow.source === "plan", t));
    // The way the work came: back along the rework arrow, or on along the ordinary ones.
    const live = flow.source === "run" && isWorking(s);
    const on = live && !s.returned_by;
    if (from.length) from.forEach((o) => order(stepNode(o.id), stepNode(s.id), on));
    else order(MISSION, stepNode(s.id), on);
    if (s.rework_edge && ids.has(s.rework_edge.to))
      edges.push({
        id: `rework:${s.id}`,
        from: stepNode(s.id),
        to: stepNode(s.rework_edge.to),
        kind: "rework",
        live: flow.source === "run" && steps.some((o) => o.returned_by === s.id && isWorking(o)),
        label: t("flow.rework", { when: s.rework_edge.when, max: String(s.rework_edge.max_rounds) }),
      });
  }
  const titles = new Map(flow.objectives.map((o) => [o.id, o.title]));
  // The objectives' order is the plan's; one it does not name follows, in step order.
  const seen = [...new Set([...flow.objectives.map((o) => o.id), ...steps.map((s) => s.objective)])];
  const groups = seen
    .map((id) => ({
      id,
      title: titles.get(id) || id,
      members: steps.filter((s) => s.objective === id).map((s) => stepNode(s.id)),
    }))
    .filter((g) => g.members.length);
  return { nodes, edges, groups, steps: steps.length };
}
