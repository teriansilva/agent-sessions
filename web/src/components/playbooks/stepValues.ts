/** What a step hands to later ones and what it gets (#3054, format 6). Pure. The server settles every
 *  rule again on save; here they keep a draft from saying what it could not save. */
import type { Translate, Said } from "../../lib/i18n/said";
import { keep } from "../../lib/i18n/said";
import { ROLE_FORMAT, ancestors, type Give, type Step, type Take } from "./playbookDraft";
import { dependencyProblem, isNote } from "./playbookGraph";

export type { Give, Take } from "./playbookDraft";
/** What the server reads itself (`schema.SLOT_TYPES`): never the name of an agent's value. */
export const FACTS = ["pr_number", "branch", "head_branch", "head_sha"] as const;
const isFact = (name: string): name is (typeof FACTS)[number] => (FACTS as readonly string[]).includes(name);
export const MAX_GIVES = 8;
export const MAX_TAKES = 16;
const NAME = /^[a-z][a-z0-9_]{0,31}$/;

/** One thing a step has for later ones. `fact`: the server read it, no agent said it. */
export interface Value {
  name: string;
  type: string;
  fact: boolean;
  about?: string;
  optional?: boolean;
  choices?: string[];
}
/** One value a step gets. `value` is missing when its step no longer has it. */
export interface Got {
  /** What it is called here. */
  name: string;
  from: string;
  step?: Step;
  source: string;
  value?: Value;
}

const factType = (name: string) => (name === "pr_number" ? "number" : name === "head_sha" ? "commit" : "branch");

export const has = (step: Step): Value[] => [
  ...(step.outputs ?? []).filter(isFact).map((name) => ({ name, type: factType(name), fact: true })),
  ...(step.gives ?? []).map((g) => ({ ...g, type: g.type ?? "text", fact: false })),
];
const split = (from: string): [string, string] => {
  const at = from.lastIndexOf(".");
  return [from.slice(0, at), from.slice(at + 1)];
};
export const source = (take: Take) => split(take.from)[0];
export const takeName = (take: Take) => take.as || split(take.from)[1];

export function gets(steps: Step[], step: Step): Got[] {
  return (step.takes ?? []).map((take) => {
    const [id, name] = split(take.from);
    const from = steps.find((s) => s.id === id);
    return { name: takeName(take), from: take.from, source: id, step: from, value: from && has(from).find((v) => v.name === name) };
  });
}

/** What `step` could still get from the steps before it. */
export function offers(steps: Step[], step: Step): { step: Step; value: Value }[] {
  const before = ancestors(steps, step.id);
  const taken = new Set((step.takes ?? []).map((t) => t.from));
  return steps
    .filter((s) => before.has(s.id))
    .flatMap((s) => has(s).filter((v) => !taken.has(`${s.id}.${v.name}`)).map((value) => ({ step: s, value })));
}

/** A free name made from `base`: `summary`, `summary_2`, … */
export function freeName(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  let name = base;
  for (let n = 2; used.has(name); n++) name = `${base.slice(0, 31 - String(n).length)}_${n}`;
  return name;
}

/** Why `source`'s value can't go to `target` ("" when it can, with or without a new arrow). */
export function takeProblem(steps: Step[], from: string, name: string, target: string): Said {
  const to = steps.find((s) => s.id === target);
  const giver = steps.find((s) => s.id === from);
  if (!to || !giver) return keep("playbooks.graph.missing");
  if (from === target) return keep("builder.values.self");
  if (to.actor.kind !== "agent") return keep("builder.values.agentOnly", { title: to.title });
  if (to.takes?.some((t) => t.from === `${from}.${name}`)) return keep("builder.values.twice", { title: to.title });
  if ((to.takes?.length ?? 0) >= MAX_TAKES) return keep("builder.values.takesFull", { max: String(MAX_TAKES) });
  if (ancestors(steps, target).has(from)) return "";
  return isNote(giver) ? keep("playbooks.graph.note") : dependencyProblem(steps, from, target);
}

/** `steps` with the value given to `target`, which then also runs after its step. */
export function give(steps: Step[], from: string, name: string, target: string): Step[] {
  return steps.map((s) => {
    if (s.id !== target) return s;
    const as = freeName(name, (s.takes ?? []).map(takeName));
    const next: Step = { ...s, takes: [...(s.takes ?? []), { from: `${from}.${name}`, ...(as !== name && { as }) }] };
    if (!ancestors(steps, target).has(from)) next.after = [...(s.after ?? []), from];
    return next;
  });
}

export function leave(step: Step, from: string): Step {
  const takes = (step.takes ?? []).filter((t) => t.from !== from);
  const next: Step = { ...step, takes };
  if (!takes.length) delete next.takes;
  return next;
}

/** A name typed by a person, as the format spells it. */
export const spell = (text: string) =>
  text
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^[^a-z]+/, "")
    .slice(0, 32)
    .replace(/_+$/, "");

/** Why a value of `step` can't be called `name`, as a kept message. */
export function nameProblem(step: Step, index: number, name: string, product: string): Said {
  if (!NAME.test(name)) return keep("builder.values.nameShape");
  if (isFact(name)) return keep("builder.values.nameFact", { product });
  if (step.gives?.some((g, i) => i !== index && g.name === name)) return keep("builder.values.nameTwice");
  return "";
}

/** The step with value `index` renamed, and every step that gets it following. */
export function renameGive(steps: Step[], id: string, index: number, name: string): Step[] {
  const old = steps.find((s) => s.id === id)?.gives?.[index]?.name;
  if (!old || old === name) return steps;
  return steps.map((s) => {
    const next = { ...s };
    if (s.id === id) next.gives = s.gives!.map((g, i) => (i === index ? { ...g, name } : g));
    if (s.takes?.some((t) => t.from === `${id}.${old}`)) {
      const others = s.takes.filter((t) => t.from !== `${id}.${old}`).map(takeName);
      next.takes = s.takes.map((t) => {
        if (t.from !== `${id}.${old}`) return t;
        const as = t.as ?? freeName(name, others);
        return { from: `${id}.${name}`, ...(as !== name && { as }) };
      });
    }
    return next;
  });
}

export const newGive = (step: Step): Give => ({
  name: freeName("value", (step.gives ?? []).map((g) => g.name)),
  type: "text",
});

/** An older flow names agents in its steps and is upgraded to roles first. */
export const canHoldValues = (format: number) => format >= ROLE_FORMAT;

/* ---- words ---- */

/** A value's name as people read it: `what_changed` is “What changed”. */
export function valueWord(t: Translate, name: string, fact = isFact(name)): string {
  if (fact)
    switch (name) {
      case "pr_number":
        return t("builder.values.fact.pr");
      case "branch":
        return t("builder.values.fact.branch");
      case "head_branch":
        return t("builder.values.fact.headBranch");
      case "head_sha":
        return t("builder.values.fact.commit");
    }
  const text = name.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The short word beside a port. */
export const portWord = (t: Translate, type: string) =>
  type === "choice" ? t("builder.values.port.list") : typeWord(t, type).toLowerCase();

export function typeWord(t: Translate, type: string): string {
  switch (type) {
    case "text":
      return t("builder.values.type.text");
    case "number":
      return t("builder.values.type.number");
    case "yes_no":
      return t("builder.values.type.yesNo");
    case "choice":
      return t("builder.values.type.choice");
    case "link":
      return t("builder.values.type.link");
    case "artifact":
      return t("builder.values.type.artifact");
    case "branch":
      return t("builder.values.type.branch");
    case "commit":
      return t("builder.values.type.commit");
    default:
      return type;
  }
}
