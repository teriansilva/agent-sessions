/** What HQ sees of the starts on the canvas, and the starts it drafts there (#3047). A drafted start
 *  is a few chosen fields: everything else of it stays as it is, and what is left open reads as not
 *  finished, like one the operator is still filling in. */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

import {
  blankForm,
  bodyFromForm,
  formFromAutomation,
  formProblems,
  formTrigger,
  withStoredTrigger,
  withTrigger,
  type EditorForm,
} from "../../lib/automations";
import type { AskCanvasStart } from "../../types/api";
import type { Automation } from "../../types/automations";
import type { FlowStarts } from "../../types/flowChanges";
import type { Files } from "../playbooks/playbookDraft";
import { sameData, type HqChange, type HqMarks } from "../playbooks/hqChanges";
import { without, type StartEdits } from "./startEdits";

const sorted = <V>(o: Record<string, V>): [string, V][] =>
  Object.entries(o).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** The canvas as a message carries it: one text for one canvas, in whatever order it was edited. */
export function canvasText(at: {
  id: string;
  revision: string | null;
  files: Files;
  starts: StartEdits;
}): string {
  const starts = sorted(at.starts).map(([ref, e]) =>
    e.op === "remove"
      ? { op: e.op, ref, flow: e.flow, name: e.name, revision: e.revision }
      : {
          op: e.op,
          ref,
          flow: e.flow,
          name: e.form.name,
          ...(e.op === "change" ? { revision: e.revision } : {}),
          config: bodyFromForm(e.form),
          needs: formProblems(e.form)[0],
        },
  );
  return JSON.stringify({
    id: at.id,
    revision: at.revision,
    files: Object.fromEntries(sorted(at.files)),
    // Nothing starts a playbook that was never saved.
    starts: at.revision === null ? [] : starts,
  });
}
export const canvasDigest = (text: string) => bytesToHex(sha256(new TextEncoder().encode(text)));

/** What HQ's starts are put on. */
export interface StartsNow {
  edits: StartEdits;
  read: FlowStarts | null;
  /** The saved automations HQ changes, as they are now. Missing: it is gone. */
  automations: Record<string, Automation>;
  /** Who would do each step, by project and workflow: a start without its team can't be saved. */
  teams: Record<string, Record<string, EditorForm["playTeam"]>>;
  tz: string;
}
export interface HqStarts {
  edits: StartEdits;
  list: HqChange[];
  marks: HqMarks;
  /** HQ's change of a start that is no longer here. */
  lost: string[];
}

function drawn(form: EditorForm, s: AskCanvasStart): EditorForm {
  let next = form;
  const to = s.trigger;
  if (to?.kind === "webhook") {
    // The same webhook keeps its conditions; one HQ does not name keeps the webhook there is.
    next = withTrigger(next, "webhook");
    if (to.webhook_id) next = { ...next, webhookId: to.webhook_id };
  } else if (to) next = withStoredTrigger(withTrigger(next, to.kind), to);
  const name = s.op === "add" ? s.name : s.new_name;
  if (name) next = { ...next, name };
  // Another project has a team of its own.
  if (s.project_id && s.project_id !== next.projectId)
    next = { ...next, projectId: s.project_id, playTeam: {} };
  return next;
}

/** The only project there is for a new start, or "". */
export function soleProject(read: FlowStarts | null): string {
  const ready = (read?.projects ?? []).filter((p) => p.ready);
  return ready.length === 1 ? ready[0].id : "";
}

export function putStarts(starts: AskCanvasStart[], now: StartsNow): HqStarts {
  let edits = now.edits;
  const list: HqChange[] = [];
  const marks: HqMarks = {};
  const lost: string[] = [];
  const saved = new Map((now.read?.starts ?? []).map((s) => [s.id, s]));
  const add = (kind: HqChange["kind"], name: string, ref?: string) => {
    list.push({ kind, what: "start", name });
    if (ref && kind !== "removed") marks[ref] = kind;
  };
  const there = (s: AskCanvasStart) => {
    const same = (name: string, flow: string, trigger: unknown) =>
      name === s.name && flow === s.flow && sameData(trigger, s.trigger);
    return (
      s.ref in edits ||
      Object.values(edits).some((e) => e.op !== "remove" && same(e.form.name, e.flow, formTrigger(e.form))) ||
      [...saved.values()].some((a) => !(a.id in edits) && same(a.name, a.flow_id, a.trigger))
    );
  };
  const manned = (form: EditorForm): EditorForm => {
    const team = Object.keys(form.playTeam).length ? null : now.teams[form.projectId]?.[form.playFlow];
    return team ? { ...form, playTeam: { ...team } } : form;
  };
  for (const s of starts) {
    const edit = edits[s.ref];
    if (s.op === "add") {
      if (there(s)) continue;
      const blank: EditorForm = {
        ...blankForm(now.tz),
        actionKind: "run_playbook",
        playFlow: s.flow,
        projectId: soleProject(now.read),
      };
      edits = { ...edits, [s.ref]: { op: "create", flow: s.flow, form: manned(drawn(blank, s)) } };
      add("new", s.name, s.ref);
      continue;
    }
    const at = saved.get(s.ref);
    const is = at ?? (edit?.op === "create" ? edit : undefined);
    if (s.op === "remove") {
      if (!is || edit?.op === "remove") continue;
      edits = at
        ? { ...edits, [at.id]: { op: "remove", revision: at.revision, flow: at.flow_id, name: at.name } }
        : without(edits, [s.ref]);
      add("removed", s.name);
      continue;
    }
    const stored = now.automations[s.ref];
    const form = edit && edit.op !== "remove" ? edit.form : stored && formFromAutomation(stored, now.tz);
    if (!is || !form) {
      lost.push(s.name);
      continue;
    }
    const to = drawn(form, s);
    if (edit?.op !== "remove" && sameData(bodyFromForm(to), bodyFromForm(form))) continue;
    const next = manned(to);
    edits = {
      ...edits,
      [s.ref]:
        edit?.op === "create"
          ? { ...edit, form: next }
          : { op: "change", revision: edit?.revision ?? stored!.revision, flow: s.flow, form: next },
    };
    add("changed", next.name, s.ref);
  }
  return { edits, list, marks, lost };
}
