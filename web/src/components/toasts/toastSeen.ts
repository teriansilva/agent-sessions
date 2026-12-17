/** The device's record of the bell rows it has already brought to the operator's attention
 *  (#2668 P4), so a reload never replays a toast.
 *
 *  Kept in `localStorage` under a key scoped to this origin and the signed-in username (another
 *  operator on the same browser has their own), bounded to the newest `SEEN_CAP` ids. When
 *  storage can't be used (private mode, quota, a sandboxed frame) it lives in memory: the worst
 *  case is one on-open summary per reload, never a toast per row. Ids only; no row text. */

export const SEEN_CAP = 500;
const PREFIX = "battlelab.toastSeen.v1:";
const ID_RE = /^[A-Za-z0-9:_.-]{1,200}$/;

export interface SeenSet {
  has(id: string): boolean;
  add(ids: readonly string[]): void;
}

export function seenKey(origin: string, username: string): string {
  return `${PREFIX}${origin}|${username}`;
}

function readIds(key: string): string[] {
  try {
    const raw = globalThis.localStorage?.getItem(key);
    if (!raw || raw.length > SEEN_CAP * 210) return [];
    const doc: unknown = JSON.parse(raw);
    return Array.isArray(doc) ? doc.filter((v): v is string => typeof v === "string" && ID_RE.test(v)).slice(-SEEN_CAP) : [];
  } catch {
    return [];
  }
}

/** The seen set for one origin + username. Oldest ids go first once the cap is reached. */
export function seenSet(origin: string, username: string): SeenSet {
  const key = seenKey(origin, username);
  const ids = new Set(readIds(key));
  let persist = true;
  return {
    has: (id) => ids.has(id),
    add(more) {
      let changed = false;
      for (const id of more) {
        if (ids.has(id)) continue;
        ids.add(id);
        changed = true;
      }
      if (!changed) return;
      // Insertion order is age: drop the oldest past the cap.
      for (const id of ids) {
        if (ids.size <= SEEN_CAP) break;
        ids.delete(id);
      }
      if (!persist) return;
      try {
        globalThis.localStorage?.setItem(key, JSON.stringify([...ids]));
      } catch {
        persist = false; // quota or no storage: memory from here on
      }
    },
  };
}
