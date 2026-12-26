/** The names this operator gave its paired instances (#2347 P2), for a copy from a peer's
 *  repository: "hosted by Stephan's lab". Read once, and only when the page shows such a copy
 *  (`enabled`), so a page of the agents' own artifacts never asks federation anything. A failed
 *  read (federation off) names nobody; the caller then says "a paired instance". */
import { useCallback, useEffect, useState } from "react";

import { api } from "../../lib/api";

export function usePeerNames(enabled: boolean): (peerId: string | undefined) => string | null {
  const [names, setNames] = useState<Map<string, string> | null>(null);
  const wanted = enabled && names === null;
  useEffect(() => {
    if (!wanted) return;
    let live = true;
    Promise.resolve()
      .then(() => api.federation())
      .then(
        (state) => live && setNames(new Map(state.peers.map((p) => [p.peer_id, p.name]))),
        () => live && setNames(new Map()),
      );
    return () => {
      live = false;
    };
  }, [wanted]);
  return useCallback((peerId) => (peerId ? (names?.get(peerId) ?? null) : null), [names]);
}
