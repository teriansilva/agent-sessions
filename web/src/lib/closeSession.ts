/** "Close a session" (#2489): which automations its sessions may come from, and which of their
 *  delivered fields name the same item. Mirrors `actions/close_session.source_pin`; the server's
 *  check at save is the authority. */
import type { Automation, DeliveryMapping } from "../types/automations";
import type { MappingDraft } from "./automations";

/** The once-per fields that are a REVISION of the thing, never which thing it is
 *  (`webhook_events._REVISIONS`). */
const REVISIONS: readonly (readonly string[])[] = [
  ["pull_request.head.sha", "pull_request.title", "pull_request.body", "pull_request.base.ref"],
  ["issue.updated_at", "issue.title", "issue.body"],
];

export function identityPaths(paths: readonly string[]): string[] {
  for (const revision of REVISIONS) {
    const rest = paths.filter((p) => !revision.includes(p));
    if (rest.length && rest.length < paths.length) return rest;
  }
  return [...paths];
}

/** One delivered field of the source automation that a match may use. */
export interface MatchField {
  name: string;
  source: DeliveryMapping;
  /** Part of WHICH item it is: always matched. A revision (a commit) only narrows. */
  required: boolean;
}

/** The fields a match on `a`'s sessions uses, or why its sessions can't be matched. */
export function matchFields(a: Automation): { fields: MatchField[]; problem: string } {
  const action = a.action;
  const trigger = a.trigger;
  if (!action || !trigger) return { fields: [], problem: "It can’t be read" };
  if (action.kind !== "start_session" || trigger.kind !== "webhook")
    return { fields: [], problem: "It doesn’t start sessions from a webhook" };
  const once = trigger.once_per ?? [];
  if (!once.length) return { fields: [], problem: "It has no “run once per”" };
  const message = action.message;
  const mapped = "template_id" in message ? (message.from_delivery ?? {}) : {};
  const identity = identityPaths(once);
  const fields = Object.entries(mapped)
    .filter(([, m]) => once.includes(m.path))
    .map(([name, source]) => ({ name, source, required: identity.includes(source.path) }));
  const lost = identity.filter((p) => !fields.some((f) => f.source.path === p));
  if (lost.length)
    return { fields: [], problem: `Its first message doesn’t take ${lost.join(" and ")} from the delivery` };
  return { fields, problem: "" };
}

/** The automations whose sessions can be closed: the ones a match can be made for. */
export function closeSources(all: readonly Automation[]): Automation[] {
  return all.filter((a) => !matchFields(a).problem);
}

/** The match a newly chosen automation starts with: every field, where the source has it. */
export function defaultMatch(a: Automation): Record<string, MappingDraft> {
  return Object.fromEntries(
    matchFields(a).fields.map((x) => [
      x.name,
      { path: x.source.path, type: x.source.type, choices: [...(x.source.choices ?? [])] },
    ]),
  );
}
