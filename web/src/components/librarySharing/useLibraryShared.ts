import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { keep, type Said } from "../../lib/i18n/said";
import { mirrorIndex, type MirroredItem, type SharedList } from "../../lib/librarySharing";

/** How often a screen that shows shared items reads the list again while it is open: an update
 *  the owner saved arrives on its own (the receiver stages it in the background). */
export const SHARED_POLL_MS = 15_000;

/** What peers share with this instance (`GET /api/federation/library/shared`), read when the
 *  screen opens and every {@link SHARED_POLL_MS} while the page is visible. A failed read keeps
 *  the last list; `error` says so (a kept message or the server's words: render it with `said`). `mirrors` indexes every synced local copy by `kind:id`. */
export function useLibraryShared(opts: { poll?: boolean } = {}) {
  const poll = opts.poll ?? true;
  const [data, setData] = useState<SharedList | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const sequence = useRef(0);
  const reload = useCallback(async () => {
    const current = ++sequence.current;
    try {
      const value = await api.libraryShared();
      if (current !== sequence.current) return null;
      const list: SharedList = {
        shared: Array.isArray(value?.shared) ? value.shared : [],
        mirrored: Array.isArray(value?.mirrored) ? value.mirrored : [],
        owner: value?.owner !== false,
      };
      setData(list);
      setError(null);
      return list;
    } catch (e) {
      if (current === sequence.current)
        setError(e instanceof Error && e.message ? e.message : keep("librarySharing.withMe.readFailed"));
      return null;
    }
  }, []);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
    if (!poll) return () => void (sequence.current += 1);
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void reload();
    }, SHARED_POLL_MS);
    return () => {
      clearInterval(timer);
      sequence.current += 1;
    };
  }, [reload, poll]);
  const mirrors = mirrorIndex(data?.mirrored);
  return { data, error, reload, mirrors };
}

/** The synced mirror record of one local item, or `undefined` for an ordinary item. */
export function mirrorOf(
  mirrors: Map<string, MirroredItem>,
  kind: string,
  id: string,
): MirroredItem | undefined {
  return mirrors.get(`${kind}:${id}`);
}
