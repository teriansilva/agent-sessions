import type { MouseEvent } from "react";
import { useLocation } from "react-router-dom";

import { MAP_PATH, useMapWindows } from "../../app/workspaceWindows";

/** What "+ New session" does, for the session list and the strip it closes to: one answer, so the
 *  two can never disagree.
 *
 *  Its result goes back to the map only when a map is up and can host a window (`mapReady`, the
 *  same boolean the rows use). On the map it opens the form OVER the map (#1648), so no window
 *  disconnects: keyed on the ROUTE, not `mapReady`, because a phone shows the map but cannot host
 *  a window, and it gets the sheet too. A modified click (new tab or window) keeps the link. */
export function useNewSessionLink(onNavigate?: () => void) {
  const mapWindows = useMapWindows();
  const onMap = useLocation().pathname === MAP_PATH;
  return {
    state: mapWindows?.mapReady ? { returnTo: MAP_PATH } : undefined,
    onClick: (e: MouseEvent<HTMLAnchorElement>) => {
      onNavigate?.(); // a phone's drawer closes, as for any navigation
      if (!onMap || !mapWindows || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      mapWindows.openNewSession(e.currentTarget);
    },
  };
}
