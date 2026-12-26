/** The action gallery (#2248 P1), read on mount and on `reload()`. The last complete answer is kept
 *  (data only) so the wizard's What step, which mounts again on every visit, draws its list at once
 *  while it reads again. A failed read is an error string, never an empty list: "no actions" and
 *  "couldn't read them" are different answers. */
import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../../lib/api";
import { errorWords } from "../../lib/automations";
import { keep, type Said } from "../../lib/i18n/said";
import type { ActionGallery } from "../../types/actions";

let last: ActionGallery | null = null;

/** Stands for "errorWords knew nothing better": never a real answer. */
const NO_WORDS = "\u0000";

/** Tests only: forget the kept answer. */
export function resetActionsCache(): void {
  last = null;
}

export function useActions(): {
  gallery: ActionGallery | null;
  /** The server's words, or a kept message; "" when the last read worked. */
  error: Said;
  loading: boolean;
  reload: () => void;
} {
  const [gallery, setGallery] = useState<ActionGallery | null>(last);
  const [error, setError] = useState<Said>("");
  const [loading, setLoading] = useState(true);
  const live = useRef(true);
  const load = useCallback(() => {
    setLoading(true);
    api.actions().then(
      (g) => {
        if (!live.current) return;
        const ok: ActionGallery = {
          actions: Array.isArray(g?.actions) ? g.actions : [],
          categories: Array.isArray(g?.categories) ? g.categories : [],
          effects: Array.isArray(g?.effects) ? g.effects : [],
        };
        last = ok;
        setGallery(ok);
        setError("");
        setLoading(false);
      },
      (e: unknown) => {
        if (!live.current) return;
        // `errorWords` falls back to its second argument when nothing better is known: that one is
        // kept as a message, so it reads in the language active when it shows.
        const words = errorWords(e, NO_WORDS);
        setError(words === NO_WORDS ? keep("actions.readFailed") : words);
        setLoading(false);
      },
    );
  }, []);
  useEffect(() => {
    live.current = true;
    // The read's state lands after its await, never synchronously in this body.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
    return () => {
      live.current = false;
    };
  }, [load]);
  return { gallery, error, loading, reload: load };
}
