/** The loaded HQ roster (#2634 W3): `GET /api/hq/contacts`, held app-wide so the header, the
 *  dashboard card, the gallery, a call and a turn all read the same one.
 *
 *  - It is keyed by the brand's hash: the contacts live in the brand, so a new hash (a save, an
 *    import) means a new roster and a fresh read. The page keeps each hash's roster it read, so
 *    a return to an earlier hash (an import restoring an older pack) shows that hash's own
 *    roster, never the one held for another. Every answer names the brand it was read from
 *    (`brand_hash`) and is filed under that brand whenever it lands, so a read that settles after
 *    the page moved on never shows as another brand's roster. A hash with no roster held is read
 *    again (with a backoff when the server keeps answering for another brand). A page
 *    that must see the stored choice's fate (`chosen_removed`) calls `reloadHqRoster()`.
 *  - A returning browser shows the roster it last saw for the SAME hash at once (localStorage),
 *    then the server's answer: HQ's face never waits on a round trip, and a brand that turned the
 *    Generals off never flashes them (a different hash never matches). Within a page, a new hash
 *    keeps the roster already held until its read lands (a save's answer carried it already).
 *  - An answer that isn't a roster (a failed read) keeps what is held and retries with a backoff:
 *    a blip never empties HQ. */
import { useEffect, useSyncExternalStore } from "react";

import { useBrand } from "../../app/brand";
import { api } from "../../lib/api";
import type { HqRoster } from "./contacts";
import {
  applyHqRoster,
  cached,
  emit,
  generation,
  reading,
  rosterState,
  snapshot,
  subscribe,
} from "./hqRosterStore";

export { applyHqRoster, HQ_ROSTER_CACHE_KEY, primeHqRoster } from "./hqRosterStore";

const RETRY_MAX_MS = 60_000;
let retry = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;

/** One read of the roster, asked for while brand `hash` was wanted. Its answer is filed under
 *  the brand it was read from (`applyHqRoster`), whenever it lands: no answer is thrown away as
 *  superseded, and none is shown as another brand's. If the brand wanted now still has no roster
 *  of its own afterwards (the read failed, or it answered for a brand this page has moved off),
 *  it is read again with a backoff. */
async function load(hash: string): Promise<void> {
  const at = ++generation.n;
  clearTimeout(retryTimer);
  try {
    if (applyHqRoster(await api.hqContacts(), hash, at) !== null) retry = 0;
  } catch {
    /* not a roster: the check below retries */
  }
  const want = rosterState().hash;
  if (want === null || snapshot(want)) return;
  retry = Math.min(RETRY_MAX_MS, retry ? retry * 2 : 2_000);
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    const now = rosterState().hash;
    if (now !== null && !snapshot(now)) ensure(now);
  }, retry);
}

/** What to show for `hash` before its read lands: the roster this page read for it, else its
 *  cache, else the roster this page already holds (the brand changed in this session — a save,
 *  whose answer already carried the new roster). At boot nothing is held, so another brand's
 *  roster can never show. */
function interim(hash: string): HqRoster | null {
  const held = rosterState();
  return snapshot(hash) ?? cached(hash) ?? (held.hash !== null ? held.roster : null);
}

function ensure(hash: string): void {
  if (rosterState().hash !== hash) emit({ hash, roster: interim(hash) });
  // Only a roster actually held for this hash (or a read asked for it, still on its way) spares a
  // read: a stand-in borrowed from another hash is replaced by this hash's own answer. A read asked
  // for it always settles into a roster for this hash or a retry (`load`), never into nothing.
  if (snapshot(hash) || reading.has(hash)) return;
  reading.add(hash);
  void load(hash).finally(() => reading.delete(hash));
}

/** Read the roster again (the Contacts page, after the stored choice may have changed). */
export function reloadHqRoster(): Promise<void> {
  return load(rosterState().hash ?? "");
}

/** The roster for the current brand; null until one is known. */
export function useHqRoster(): HqRoster | null {
  const { hash } = useBrand();
  const snap = useSyncExternalStore(subscribe, rosterState);
  useEffect(() => ensure(hash), [hash]);
  return snap.hash === hash ? snap.roster : interim(hash);
}
