/** A session was nested under another or made a main session from somewhere in this tab. The
 *  session list listens and re-reads: a patch cannot move a row out of the main list or correct a
 *  parent's subagent count, and an open group re-reads when that count moves.
 *
 *  Its own module, like `clusterEvents`, so a listener needs the event name and not the API
 *  client. */
export const LINEAGE_CHANGED_EVENT = "agent-sessions:lineage-changed";

/** Never throws: the server has already recorded the change by the time this runs. */
export function announceLineageChanged(): void {
  try {
    window.dispatchEvent(new CustomEvent(LINEAGE_CHANGED_EVENT));
  } catch {
    // no-op — the change stands whether or not anything is listening
  }
}
