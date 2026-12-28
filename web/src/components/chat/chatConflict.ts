/** A chat 409 as the pane reads it (#2942). */

/** `chat_runtime`'s transient conflicts, told by the 409 itself (not by a read, which can race it):
 *  another worker holds the conversation's fence (`in_flight — another worker owns …`, raised
 *  BEFORE any turn is appended, so a read may still show nothing in flight), a reply is running,
 *  or a proposed change awaits a decision. The bare `in_flight` is different: the server holds
 *  THIS turn pending (an exact repeat). */
const BUSY_DETAIL = /^in_flight — |still waiting for its reply|awaiting your decision/;
/** The same conflicts by the code the server sends beside them (#2942), in any language. */
const BUSY_CODES = new Set(["in_flight_elsewhere", "awaiting_reply", "awaiting_decision"]);

/** A chat 409 as the pane reads it (#2942): by its code; a server older than this page sends
 *  none, and then its English words are matched, for one release. */
export function chatConflict(detail: string, code: string | undefined): { held: boolean; busy: boolean } {
  if (code !== undefined) return { held: code === "in_flight", busy: BUSY_CODES.has(code) };
  const held = detail === "in_flight";
  return { held, busy: !held && BUSY_DETAIL.test(detail) };
}
