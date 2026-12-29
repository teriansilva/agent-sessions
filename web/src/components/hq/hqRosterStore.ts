/** The HQ roster's state (#2634 W3), apart from the read that fills it (`hqRoster.ts`): what
 *  is held for which brand hash, the per-hash cache a returning browser shows at once, and the
 *  test seam. Kept free of the API client so the test setup can prime it before any mock. */
import { parseRoster, type HqRoster } from "./contacts";

export const HQ_ROSTER_CACHE_KEY = "battlelab.hqRoster.v1";
const CACHE_MAX_BYTES = 64 * 1024;

export interface RosterState {
  hash: string | null;
  roster: HqRoster | null;
}

let state: RosterState = { hash: null, roster: null };
/** The rosters this page load holds, per brand hash (the newest few): a return to a hash shows
 *  that hash's own roster, never the one held for another (Hermes on #2660). */
const snapshots = new Map<string, HqRoster>();
const SNAPSHOTS_MAX = 8;
/** Hashes whose read is in flight: one read each at a time. */
export const reading = new Set<string>();

/** The roster this page load holds for `hash`, or null. */
export function snapshot(hash: string): HqRoster | null {
  return snapshots.get(hash) ?? null;
}

function keep(hash: string, roster: HqRoster): void {
  snapshots.delete(hash);
  snapshots.set(hash, roster);
  while (snapshots.size > SNAPSHOTS_MAX) snapshots.delete(snapshots.keys().next().value!);
}
const listeners = new Set<() => void>();
/** The order answers were asked for in: a later-asked answer for a brand is the fresher one. */
export const generation = { n: 0 };
/** Per brand hash, the `generation` of the answer held for it. */
const applied = new Map<string, number>();

/** The brand hash a roster answer says it was read from (`brand_hash`), if it says. */
function brandHashOf(raw: unknown): string | null {
  const h = (raw as { brand_hash?: unknown } | null)?.brand_hash;
  return typeof h === "string" ? h : null;
}

export function rosterState(): RosterState {
  return state;
}

export function emit(next: RosterState): void {
  state = next;
  for (const l of listeners) l();
}

export function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function cached(hash: string): HqRoster | null {
  try {
    const raw = globalThis.localStorage?.getItem(HQ_ROSTER_CACHE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { hash?: unknown; roster?: unknown };
    return v.hash === hash ? parseRoster(v.roster) : null;
  } catch {
    return null;
  }
}

function remember(hash: string, raw: unknown): void {
  try {
    const s = JSON.stringify({ hash, roster: raw });
    if (s.length <= CACHE_MAX_BYTES) globalThis.localStorage?.setItem(HQ_ROSTER_CACHE_KEY, s);
  } catch {
    /* storage full or blocked: the next load reads the server again */
  }
}

/** Take the server's roster `raw` (a read, or a contacts write's answer), asked for while brand
 *  `hash` was wanted. It is filed under the brand it says it was read from (`hash` when it doesn't
 *  say), unless a later-asked answer for that brand is already held, and shown only when that is
 *  the brand wanted now. Returns the hash it was filed under, or null when it isn't a roster. */
export function applyHqRoster(raw: unknown, hash: string = state.hash ?? "", at: number = ++generation.n): string | null {
  const roster = parseRoster(raw);
  if (!roster) return null;
  const h = brandHashOf(raw) ?? hash;
  if ((applied.get(h) ?? 0) > at) return h;
  applied.set(h, at);
  keep(h, roster);
  remember(h, raw);
  if (state.hash === null || state.hash === h) emit({ hash: h, roster });
  return h;
}

/** Tests: hold `raw` for brand `hash` without a read. */
export function primeHqRoster(raw: unknown, hash = ""): void {
  generation.n++;
  snapshots.clear();
  applied.clear();
  reading.clear();
  const roster = parseRoster(raw);
  if (roster) keep(hash, roster);
  emit({ hash, roster });
}
