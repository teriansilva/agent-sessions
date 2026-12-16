/** HQ rosters for tests (#2634 W3): the stock one the server serves (generated, pinned by
 *  `tests/test_web_hq_roster_fixture.py`) and builders for a brand's. */
import { parseRoster, type HqContact, type HqRoster } from "../components/hq/contacts";
import fixture from "./hqRoster.fixture.json";

export const STOCK_HQ_ROSTER_RAW = fixture;
export const STOCK_HQ_ROSTER: HqRoster = parseRoster(fixture)!;
export const GENERALS: readonly HqContact[] = STOCK_HQ_ROSTER.contacts;

export function general(id: string): HqContact {
  const c = GENERALS.find((g) => g.id === id);
  if (!c) throw new Error(`no General ${id}`);
  return c;
}

/** A server roster answer with the brand's own contacts (`{id, name, role?, poster?}`) after
 *  the Generals, or instead of them when `generals` is false. */
export function brandRosterRaw(
  contacts: { id: string; name: string; role?: string; poster?: string | null }[],
  { generals = true, chosenRemoved = false }: { generals?: boolean; chosenRemoved?: boolean } = {},
) {
  const own = contacts.map((c) => ({
    id: c.id,
    name: c.name,
    role: c.role ?? "",
    builtin: false,
    media: { poster: c.poster ?? null, webm: null, mp4: null },
    voice_group: "woman",
    call_style: "neutral",
    call_speed: 1,
  }));
  const all = [...(generals ? fixture.contacts : []), ...own];
  return {
    contacts: all,
    cycle: generals && !own.length ? fixture.cycle : all.map((c) => c.id),
    generals,
    editable: true,
    chosen_removed: chosenRemoved,
  };
}
