/** HQ contacts (#1525, #2634 W3): the client keeps NO list of its own. The roster — who may
 *  answer, in order, with their media, and the order Random walks — is the server's
 *  (`GET /api/hq/contacts`, `hq_contacts.roster`): the Generals when the brand has them on, then
 *  the brand's own contacts. This module is the pure functions over it; `hqRoster.ts` holds the
 *  loaded one. */

export interface HqContact {
  id: string;
  name: string;
  /** The line under the name: a General's region, a brand contact's role. */
  role: string;
  /** One of the Generals (the package), or a contact the brand brought. */
  builtin: boolean;
  /** The portrait; null for a brand contact without one (the placeholder shows). */
  poster: string | null;
  webm: string | null;
  mp4: string | null;
  voiceGroup: "woman" | "man";
  callStyle: string;
  callSpeed: number;
}

export interface HqRoster {
  contacts: readonly HqContact[];
  /** Random's order, one contact per UTC day: `cycle[day % cycle.length]`. */
  cycle: readonly string[];
  /** Whether the Generals package is on. */
  generals: boolean;
  /** Whether this instance's contacts can be edited (the white-label edition, no managed pack). */
  editable: boolean;
  /** The stored choice names a contact that was removed or hidden: it reads as Off, and the
   *  gallery says why. */
  chosenRemoved: boolean;
}

export const EMPTY_ROSTER: HqRoster = {
  contacts: [],
  cycle: [],
  generals: false,
  editable: false,
  chosenRemoved: false,
};

/** Under the build's base, never the root: the relay's connect build serves the SPA from
 *  `/connect/`, where a root `/hq/…` is the landing site's 301, not the portrait. The e2e specs
 *  import this module under plain Node, which has no `import.meta.env`: there it is the root. */
const BASE: string = import.meta.env?.BASE_URL ?? "/";

/** A roster media path: the Generals' ship in the build (`hq/<id>.jpg`, under the base), a brand
 *  contact's are absolute (`/brand/<hash>/hq/<id>/…`). */
function mediaUrl(v: unknown): string | null {
  if (typeof v !== "string" || !v) return null;
  return v.startsWith("/") ? v : `${BASE}${v}`;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The server's roster, shape-checked; null when it isn't one (a failed or foreign answer), so a
 *  caller keeps what it had rather than emptying HQ. */
export function parseRoster(raw: unknown): HqRoster | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!Array.isArray(r.contacts) || !Array.isArray(r.cycle)) return null;
  const contacts: HqContact[] = [];
  for (const c of r.contacts as unknown[]) {
    if (!c || typeof c !== "object") return null;
    const o = c as Record<string, unknown>;
    const media = (o.media ?? {}) as Record<string, unknown>;
    if (!str(o.id) || !str(o.name)) return null;
    contacts.push({
      id: str(o.id),
      name: str(o.name),
      role: str(o.role),
      builtin: o.builtin === true,
      poster: mediaUrl(media.poster),
      webm: mediaUrl(media.webm),
      mp4: mediaUrl(media.mp4),
      voiceGroup: o.voice_group === "man" ? "man" : "woman",
      callStyle: str(o.call_style) || "neutral",
      callSpeed: typeof o.call_speed === "number" ? o.call_speed : 1,
    });
  }
  const ids = new Set(contacts.map((c) => c.id));
  return {
    contacts,
    cycle: (r.cycle as unknown[]).filter((id): id is string => typeof id === "string" && ids.has(id)),
    generals: r.generals === true,
    editable: r.editable === true,
    chosenRemoved: r.chosen_removed === true,
  };
}

/** The stored choice: a contact id, a new contact every day, or no portrait. */
export type HqChoice = string | "random" | "off";

/** The default when nothing (or something unknown) is stored: it shows the gallery off and keeps
 *  HQ fresh (#1525, a recorded decision). */
export const DEFAULT_HQ_CHOICE: HqChoice = "random";

export function contactById(roster: HqRoster, id: string | null | undefined): HqContact | null {
  return (id && roster.contacts.find((c) => c.id === id)) || null;
}

/** A stored value as a choice: a contact in the roster, "random" or "off". Anything else is the
 *  default in the stock edition. In the white-label one, a contact that left the roster reads as
 *  Off (`hq_contacts.coerce_pref`): the operator removed or hid them, and another contact must
 *  never answer in their place. */
export function coerceHqChoice(value: unknown, roster: HqRoster, edition?: string): HqChoice {
  if (value === "random" || value === "off") return value;
  if (typeof value === "string" && contactById(roster, value)) return value;
  if (edition === "whitelabel" && typeof value === "string" && value) return "off";
  return DEFAULT_HQ_CHOICE;
}

/** THE DAY CONTRACT (#1837, Hermes 7619 finding 5): UTC days since 1970-01-01, the SAME number
 *  the server uses (`hq_contacts.utc_day_number`), so a dispatch HQ writes on the server is signed
 *  by the contact this page shows that day. A local date could not be shared: the host and the
 *  browser may sit in different timezones. Random therefore changes contact at UTC midnight. */
export function utcDayNumber(now: Date): number {
  return Math.floor(now.getTime() / 86_400_000);
}

/** Random's pick for UTC day `day` over `cycle` (the server's `contact_for_day`); null when
 *  nobody is in it. */
export function idForDay(day: number, cycle: readonly string[]): string | null {
  if (!cycle.length) return null;
  return cycle[((day % cycle.length) + cycle.length) % cycle.length];
}

/** Random's pick for the UTC day `now` falls in: null when the roster is empty (HQ is Off). */
export function contactForDay(now: Date, roster: HqRoster): HqContact | null {
  return contactById(roster, idForDay(utcDayNumber(now), roster.cycle));
}

/** The contact a choice shows on `now`'s day: null for Off. */
export function resolveHqContact(choice: HqChoice, now: Date, roster: HqRoster): HqContact | null {
  if (choice === "off") return null;
  if (choice === "random") return contactForDay(now, roster);
  return contactById(roster, choice);
}

/** Milliseconds from `now` to the next UTC midnight (at least 1): when Random's pick changes. */
export function msToUtcMidnight(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1);
  return Math.max(1, next - now.getTime());
}

/** How a call names a contact when it is short of space: a General by rank and surname, anyone
 *  else by the name they were given. */
export function shortName(c: HqContact): string {
  return c.builtin ? `General ${c.name.split(" ").at(-1)}` : c.name;
}
