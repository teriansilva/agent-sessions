/** How often an installed workflow is read again while its page is open. */
export const REFRESH_MS = 10_000;

/** One read of a workflows endpoint (#2604), on mount, whenever `key` changes, on `reload()` and,
 *  when asked, on a timer while the page is visible.
 *  A failed read is an error, never an empty answer: "none yet" and "couldn't read them" are
 *  different things to say. The error is kept as a message and put into words at render (#2614), so
 *  a language switch after a failed read changes it too. */
import { useCallback, useEffect, useState } from "react";

import { errorMessage } from "../../lib/automations";
import { said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";

interface Read<T> {
  stamp: string;
  key: string;
  data: T | null;
  error: Said;
}

export function useRead<T>(
  key: string,
  read: () => Promise<T>,
  /** What a failed read says when the server gave no words of its own: a catalog message
   *  (`keep(id)`), resolved at render. */
  fallback: Said,
  /** Read again this often while the page is visible (a run finishes, a schedule fires, an edit
   *  is made elsewhere: none of them is this page's own action). 0: only on demand. */
  refreshMs = 0,
): { data: T | null; error: string; loading: boolean; reload: () => void; set: (v: T) => void } {
  const [state, setState] = useState<Read<T>>({ stamp: "", key: "", data: null, error: "" });
  const [nonce, setNonce] = useState(0);
  const stamp = `${key}#${nonce}`;
  useEffect(() => {
    let live = true;
    read().then(
      (data) => {
        if (live) setState({ stamp, key, data, error: "" });
      },
      (e: unknown) => {
        // A failed re-read keeps what was shown; the error says the page may be out of date.
        if (live)
          setState((s) => ({
            stamp,
            key,
            data: s.key === key ? s.data : null,
            error: errorMessage(e, fallback),
          }));
      },
    );
    return () => {
      live = false;
    };
    // `read` is rebuilt every render by its caller; `stamp` names what is read and when.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stamp]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  useEffect(() => {
    if (!refreshMs) return;
    const id = window.setInterval(() => {
      if (document.visibilityState === "visible") setNonce((n) => n + 1);
    }, refreshMs);
    return () => window.clearInterval(id);
  }, [refreshMs]);
  const set = useCallback(
    (data: T) => setState((s) => ({ stamp: s.stamp, key, data, error: "" })),
    [key],
  );
  const t = useT();
  const mine = state.key === key;
  return {
    data: mine ? state.data : null,
    error: mine && state.error ? said(t, state.error) : "",
    loading: state.stamp !== stamp,
    reload,
    set,
  };
}
