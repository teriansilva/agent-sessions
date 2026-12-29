import { api } from "../lib/api";
import type { Session, SessionsPage, SessionsQuery } from "../types/api";
import { asIs } from "../lib/i18n/asIs";

const PAGE_LIMIT = 200;

/** Refresh a loaded sidebar window as one result (#2752). A pin lasts only for this read.
 *  Scope and order can change between pages, so the hook deduplicates after assembly. */
export async function readSessionWindow(
  query: SessionsQuery,
  signal: AbortSignal,
): Promise<SessionsPage> {
  signal.throwIfAborted();
  const depth = query.limit ?? 0;
  if ((query.offset ?? 0) !== 0 || depth <= PAGE_LIMIT) {
    const page = await api.sessions(query, { signal });
    signal.throwIfAborted();
    return page;
  }
  if (!Number.isSafeInteger(depth)) throw new RangeError(asIs("Invalid session window size"));

  const sessions: Session[] = [];
  let first: SessionsPage | undefined;
  let offset = 0;
  let snapshot: string | undefined;
  for (;;) {
    const limit = Math.min(PAGE_LIMIT, depth - offset);
    const page = await api.sessions(
      { ...query, offset, limit, snapshot: offset === 0 ? "new" : snapshot },
      { signal },
    );
    // A transport may still resolve after cancellation. Discard its rows before requesting more.
    signal.throwIfAborted();

    // Offsets count raw rows, including duplicates. Reject gaps and overlaps even on the last page.
    const next = page.next_offset;
    const count = page.sessions.length;
    if (count > limit || (next !== null && (count === 0 || next !== offset + count))) {
      throw new Error(asIs("Invalid session page cursor"));
    }
    first ??= page;
    sessions.push(...page.sessions);
    if (next === null || next === depth) {
      const result = { ...first, sessions, next_offset: next };
      delete result.snapshot;
      return result;
    }
    offset = next;
    if (page.snapshot) snapshot = page.snapshot;
  }
}
