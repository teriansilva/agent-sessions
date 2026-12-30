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
export interface FlowNode {
  id: string;
  kind: FlowKind;
  title: string;
  /** Who or what, in one line. */
  detail: string;
  /** Null where there is nothing to report: a plan has no states. */
  state: { word: string; tone: LedTone } | null;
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
const ACTION = "flow:action";
const MISSION = "flow:mission";
const stepNode = (id: string) => `step:${id}`;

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
    state: m?.state ? { word: missionStateLabel(m.state), tone: MISSION_TONE[m.state] ?? "idle" } : null,
    notes: [],
    links: m ? [{ to: missionLink(m.id), label: t("flow.openMission") }] : [],
    group: null,
  };
}

function stepOf(s: FlowStep, planned: boolean, t: T): FlowNode {
  const st = stateOf(s);
  const last = s.runs[s.runs.length - 1];
  const who = last?.specialist ?? s.assignment?.specialist ?? null;
  const session = last?.session_key ? sessionPathFromKey(last.session_key) : null;
  const reason = planned ? null : reasonOf(s, st);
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
    notes: [...(reason ? [reason] : []), ...(s.rework ? [s.rework.text] : [])],
    links: links([
      session ? { to: session, label: t("flow.openSession") } : null,
      who ? { to: specialistPath(who.id), label: t("flow.openSpecialist", { id: who.id }) } : null,
    ]),
    group: s.objective,
  };
}

/** `folded`: the mission is one node and its steps are hidden. */
export function projectFlow(flow: AutomationFlow, folded: boolean, t: T): FlowPicture {
  const nodes = [startNode(flow, t), actionNode(flow, t)];
  const edges: FlowEdge[] = [];
  const order = (from: string, to: string) =>
    edges.push({ id: `after:${from}:${to}`, from, to, kind: "order", label: "" });
  order(START, ACTION);
  const { steps } = flow;
  const shown = !!flow.mission || steps.length > 0;
  if (shown) {
    nodes.push(missionNode(flow, t));
    order(ACTION, MISSION);
  }
  if (folded || !steps.length) return { nodes, edges, groups: [], steps: steps.length };

  const ids = new Set(steps.map((s) => s.id));
  const followed = new Set(steps.flatMap((s) => s.after));
  // An objective starts after every last step of the objectives it comes after.
  const before = new Map(flow.objectives.map((o) => [o.id, o.after]));
  const lastOf = (objective: string) =>
    steps.filter((s) => s.objective === objective && !followed.has(s.id)).map((s) => s.id);
  for (const s of steps) {
    nodes.push(stepOf(s, flow.source === "plan", t));
    const own = s.after.filter((id) => ids.has(id));
    const from = own.length ? own : (before.get(s.objective) ?? []).flatMap(lastOf);
    if (from.length) from.forEach((id) => order(stepNode(id), stepNode(s.id)));
    else order(MISSION, stepNode(s.id));
    if (s.rework_edge && ids.has(s.rework_edge.to))
      edges.push({
        id: `rework:${s.id}`,
        from: stepNode(s.id),
        to: stepNode(s.rework_edge.to),
        kind: "rework",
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
