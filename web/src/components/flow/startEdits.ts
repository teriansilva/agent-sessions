/** The starts of a playbook's workflows as the canvas edits them (#3033). A start is an automation
 *  that runs the playbook; only what the operator changed is held here, over the server's read. */
import {
  blankForm,
  bodyFromForm,
  formProblems,
  formTrigger,
  triggerWords,
  withAction,
  withTrigger,
  type EditorForm,
} from "../../lib/automations";
import type { AutomationChange, FlowStart, FlowStarts, StartProject } from "../../types/flowChanges";
import type { PluginAction } from "../../types/automations";
import type { FlowNode, FlowNodes } from "../../types/flowNodes";
import type { HqMark, HqMarks } from "../playbooks/hqChanges";

export type StartEdit =
  | { op: "create"; flow: string; form: EditorForm }
  | { op: "change"; revision: number; flow: string; form: EditorForm }
  | { op: "remove"; revision: number; flow: string; name: string };
/** By automation id, or a new one's own key. */
export type StartEdits = Record<string, StartEdit>;

export interface StartView {
  ref: string;
  name: string;
  /** What starts it, in words. */
  when: string;
  project: string;
  /** Null for one that is not saved yet. */
  saved: FlowStart | null;
  mark: "new" | "changed" | null;
  /** HQ made that change, and it is not kept yet (#3047). */
  hq?: HqMark;
  /** What it still needs, or null. */
  problem: string | null;
  /** It is on and its project has another version of the steps. */
  waits: boolean;
}

export const isStartPart = (part: FlowNode) => part.source === "start" || part.source === "webhook";

/** What starts it, in words; a webhook by its name. */
export const whenOf = (trigger: FlowStart["trigger"], parts: FlowNodes | null) => {
  const hook =
    trigger.kind === "webhook"
      ? parts?.nodes.find((n) => n.type === `webhook:${trigger.webhook_id}`)?.label
      : "";
  const words = triggerWords(trigger);
  return hook || (trigger.kind === "manual" ? words.label : words.detail);
};

/** A workflow's starts as they will be after Save, by name. */
export function startsOf(
  read: FlowStarts | null,
  edits: StartEdits,
  flow: string,
  parts: FlowNodes | null,
  hq?: HqMarks,
): StartView[] {
  const project = (id: string) => read?.projects.find((p) => p.id === id);
  const view = (ref: string, saved: FlowStart | null, edit?: StartEdit): StartView | null => {
    if (edit?.op === "remove") return null;
    const form = edit?.form;
    const at = form ? form.projectId : saved!.project_id;
    return {
      ref,
      name: form ? form.name : saved!.name,
      when: whenOf(form ? formTrigger(form) : saved!.trigger, parts),
      project: project(at)?.name ?? at,
      saved,
      mark: edit ? (edit.op === "create" ? "new" : "changed") : null,
      problem: form ? (formProblems(form)[0] ?? null) : null,
      hq: edit && hq?.[ref],
      waits: !!saved?.enabled && project(saved.project_id)?.ready === false,
    };
  };
  const known = (read?.starts ?? []).filter((s) => s.flow_id === flow);
  const out = [
    ...known.map((s) => view(s.id, s, edits[s.id])),
    ...Object.entries(edits)
      .filter(([, e]) => e.op === "create" && e.flow === flow)
      .map(([ref, e]) => view(ref, null, e)),
  ].filter((v): v is StartView => !!v);
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.ref.localeCompare(b.ref));
}

/** What a part of "What starts it" makes of a form. */
export function withStartPart(form: EditorForm, part: FlowNode): EditorForm {
  if (part.source === "webhook")
    return { ...withTrigger(form, "webhook"), webhookId: part.type.slice("webhook:".length) };
  const kind = part.op as EditorForm["triggerKind"];
  return { ...withTrigger(form, kind), webhookId: "" };
}

/** What a part of "What it does" makes of a form. */
export function withActionPart(form: EditorForm, part: FlowNode): EditorForm {
  const to = withAction(form, part.saves_as!.action as EditorForm["actionKind"]);
  const connector = part.saves_as!.inputs?.connector;
  // Another service has its own recipients.
  return connector && connector !== to.connector ? { ...to, connector, recipient: "" } : to;
}

export function newStart(
  part: FlowNode,
  name: string,
  flow: string,
  tz: string,
  projects: StartProject[],
): Extract<StartEdit, { op: "create" }> {
  const ready = projects.filter((p) => p.ready);
  const blank: EditorForm = {
    ...blankForm(tz),
    name,
    actionKind: "run_playbook",
    playFlow: flow,
    projectId: ready.length === 1 ? ready[0].id : "",
  };
  return { op: "create", flow, form: withStartPart(blank, part) };
}

export interface Unfinished {
  ref: string;
  name: string;
  why: string;
}

/** What Save sends, and what is not finished and stays on the canvas. */
export function changesOf(edits: StartEdits): { automations: AutomationChange[]; unfinished: Unfinished[] } {
  const automations: AutomationChange[] = [];
  const unfinished: Unfinished[] = [];
  for (const [ref, e] of Object.entries(edits)) {
    if (e.op === "remove") {
      automations.push({ op: "remove", id: ref, revision: e.revision });
      continue;
    }
    const why = formProblems(e.form)[0];
    if (why) unfinished.push({ ref, name: e.form.name, why });
    else if (e.op === "create") automations.push({ op: "create", key: ref, config: bodyFromForm(e.form) });
    else automations.push({ op: "change", id: ref, revision: e.revision, config: bodyFromForm(e.form) });
  }
  return { automations, unfinished };
}

/** What is still to save once a save is taken over. The operator may have gone on editing before its
 *  answer was known: an edit that is not the one that was sent stays, over what is saved now. A new
 *  start removed meanwhile left no edit behind, so its removal is made one here: to be reviewed. */
export function leftAfter(
  edits: StartEdits,
  saved: { ref: string; id: string | null }[],
  sent: AutomationChange[],
  read: FlowStarts | null,
): StartEdits {
  const out = without(edits, saved.map((s) => s.ref));
  for (const { ref, id } of saved) {
    const edit = edits[ref];
    const was = sent.find((a) => (a.op === "create" ? a.key : a.id) === ref);
    if (!edit) {
      if (was?.op !== "create" || !id) continue;
      const start = read?.starts.find((s) => s.id === id);
      const { flow_id } = (was.config.action as PluginAction).inputs;
      out[id] = { op: "remove", revision: start?.revision ?? 1, flow: String(flow_id), name: was.config.name };
      continue;
    }
    const now = changesOf({ [ref]: edit }).automations[0];
    if (now && JSON.stringify(now) === JSON.stringify(was)) continue;
    const at = id ?? ref;
    const revision = read?.starts.find((s) => s.id === at)?.revision ?? (edit.op === "create" ? 1 : edit.revision);
    out[at] =
      edit.op === "remove" ? { ...edit, revision } : { op: "change", revision, flow: edit.flow, form: edit.form };
  }
  return out;
}

export const without = (edits: StartEdits, refs: Iterable<string>): StartEdits => {
  const gone = new Set(refs);
  return Object.fromEntries(Object.entries(edits).filter(([ref]) => !gone.has(ref)));
};
