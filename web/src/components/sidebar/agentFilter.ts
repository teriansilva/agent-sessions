/** The sidebar's agent filter (#2527): ONE menu with four groups, Agent, Specialist, Room and
 *  Runs as. One choice is in force at a time; picking one clears the other three. An agent's
 *  menu value is its bare id, as it always was; the other groups' is `<kind>:<id>` (an agent id
 *  has no colon). The list's filter state keeps the four fields the server takes. */
import { t } from "../../lib/i18n/runtime";
import type { SessionRefFacet } from "../../types/api";

type Kind = "engine" | "specialist" | "room" | "runtime";
const KINDS: readonly Kind[] = ["engine", "specialist", "room", "runtime"];

interface Picks {
  engine?: string;
  specialist?: string;
  room?: string;
  runtime?: string;
}

interface Facets {
  engines: string[];
  specialists?: SessionRefFacet[];
  rooms?: SessionRefFacet[];
  runtimes?: Record<string, number>;
}

export interface AgentGroup {
  label: string;
  options: { value: string; label: string }[];
}

const valueOf = (kind: Kind, id: string) => (kind === "engine" ? id : `${kind}:${id}`);

/** The menu's value for the filter in force, or "" for all. */
export function agentValue(f: Picks): string {
  for (const k of KINDS) if (f[k]) return valueOf(k, f[k] as string);
  return "";
}

/** The four fields for a menu value: the picked one set, the others cleared. */
export function agentPatch(value: string): Required<Picks> {
  const out: Required<Picks> = { engine: "", specialist: "", room: "", runtime: "" };
  const at = value.indexOf(":");
  const kind = value.slice(0, at) as Kind;
  if (at < 0) out.engine = value;
  else if (kind !== "engine" && KINDS.includes(kind)) out[kind] = value.slice(at + 1);
  return out;
}

export const ANY_ROOM = "any";
/** Read in the active language when the menu is built. */
const RUNTIME_LABEL: Record<string, string> = {
  get api() {
    return t("sidebar.agentFilter.runtimeApi");
  },
  get pty() {
    return t("sidebar.agentFilter.runtimePty");
  },
};

/** The groups worth offering. A group with fewer than two values is not a choice, so it is left
 *  out, except Room (one room is still "bots vs. everything else") and whatever is selected:
 *  a filter in force is always listed, also when no session in scope carries it any more. */
export function groupsOf(facets: Facets, picks: Picks): AgentGroup[] {
  const groups: AgentGroup[] = [];
  const add = (kind: Kind, label: string, options: { id: string; label: string }[], min: number) => {
    const picked = picks[kind];
    const list = [...options];
    if (picked && !list.some((o) => o.id === picked)) list.push({ id: picked, label: picked });
    if (list.length < min && !picked) return;
    groups.push({ label, options: list.map((o) => ({ value: valueOf(kind, o.id), label: o.label })) });
  };
  add(
    "engine",
    t("sidebar.agentFilter.agent"),
    facets.engines.map((e) => ({ id: e, label: e })),
    2,
  );
  add(
    "specialist",
    t("sidebar.agentFilter.specialist"),
    (facets.specialists ?? []).map((s) => ({ id: s.id, label: s.title })),
    1,
  );
  const rooms = (facets.rooms ?? []).map((r) => ({ id: r.id, label: r.title }));
  add(
    "room",
    t("sidebar.agentFilter.room"),
    rooms.length ? [{ id: ANY_ROOM, label: t("sidebar.agentFilter.anyRoom") }, ...rooms] : [],
    1,
  );
  add(
    "runtime",
    t("sidebar.agentFilter.runsAs"),
    Object.keys(facets.runtimes ?? {})
      .filter((r) => r in RUNTIME_LABEL)
      .sort()
      .map((r) => ({ id: r, label: RUNTIME_LABEL[r] })),
    2,
  );
  return groups;
}
