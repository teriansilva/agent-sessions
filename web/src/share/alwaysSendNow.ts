/** Always send now on a public link (#2518): while on, the view presses Send now for the link's
 *  own first queued message as soon as there is something running to send it into — the same
 *  request as the button, never a new message.
 *
 *  Only a message sent through THIS link (`mine`, what the server checks) is ever pressed: an
 *  operator's queued message, or another link's, is never pushed ahead. The choice is kept per
 *  link on this device (the link's opaque id, never a token) and forgotten when the link is gone. */
import type { PublicSnapshot } from "./publicApi";

const PREFIX = "as:always-send-now:v1:link:";

export function readAlwaysSendNow(link: string): boolean {
  try {
    return localStorage.getItem(PREFIX + link) === "1";
  } catch {
    return false;
  }
}

export function writeAlwaysSendNow(link: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(PREFIX + link, "1");
    else localStorage.removeItem(PREFIX + link);
  } catch {
    /* private mode / quota: the choice holds for this page only */
  }
}

/** The queued message Always send now would press next, or null. The first queued message only
 *  (the worker refuses any other, #1451), only when it is this link's own, only while a turn runs
 *  (or a background task does) to send it into, and only while nothing is already on its way. A
 *  refused selection (`interrupt_failed`) waits for a deliberate click instead of looping. */
export function autoSendNowTarget(snap: PublicSnapshot | null): string | null {
  if (!snap || !snap.can_send) return null;
  if (!snap.active_turn && !snap.background) return null;
  const turns = snap.turns.filter((t) => t.kind !== "agent");
  const head = turns.find((t) => t.state === "queued");
  if (!head || head.mine !== true || head.delivery) return null;
  const inFlight = turns.some(
    (t) => t.state === "delivering" || (t.state === "queued" && !!t.delivery && t.delivery !== "interrupt_failed"),
  );
  return inFlight ? null : head.turn_id;
}
