/** The words a call puts on HQ's cards (#1397 P2): what to say, and what a voice settlement did. */
import { t } from "../../lib/i18n/runtime";
import type { CardSettlement } from "../../types/voice";

/** The words to SAY are the server's confirmation grammar (`voice_text.classify_confirmation`),
 *  which is English: "confirm", "dismiss", "cancel" and these ordinals are data, never translated.
 *  The sentences around them are copy. */
const ORDINAL = ["first", "second", "third", "fourth"];

/** What a batch's ONE voice band says (#2389): one yes settles every card, so no ordinals. */
export const batchPhrase = (): string => t("call.voice.batchPhrase");
export const batchNote = (): string => t("call.voice.batchNote");

/** What to say to confirm the card at `index` of `count` cards in the spoken window. */
export function confirmPhrase(index: number, count: number): string {
  return count > 1 ? `confirm the ${ORDINAL[index] ?? String(index + 1)}` : "confirm";
}

/** The stamp of a final outcome; an unknown one reads as the server named it. */
function finalWord(final: string): string {
  switch (final) {
    case "started":
      return t("call.final.started");
    case "done":
      return t("call.final.done");
    case "partly_done":
      return t("call.final.partlyDone");
    case "failed":
      return t("call.final.failed");
    case "stale":
      return t("call.final.stale");
    case "interrupted":
      return t("call.final.interrupted");
    case "unconfirmed":
      return t("call.final.unconfirmed");
    case "dismissed":
      return t("call.final.dismissed");
    default:
      return final;
  }
}

/** HQ cards a spoken "dismiss" reaches (#2120): the server's `DISMISSABLE_KINDS` a card on the call
 *  screen can have. A nudge and every Needs-you row are never dismissed by voice. */
export const DISMISSABLE_KINDS = new Set(["session", "operation", "message"]);

/** What the armed line says the Commander may answer. */
export function listeningFor(kind: string): string {
  return DISMISSABLE_KINDS.has(kind) ? t("call.voice.listenDismiss") : t("call.voice.listen");
}

/** The stamp for a voice settlement, from the route's own answer. */
export function settledWord(
  st: CardSettlement,
  kind: string,
): { text: string; tone: "ok" | "warn" | "alert" | "neutral" } {
  if (st.dismissed && st.ok && st.final === undefined) {
    return { text: t("call.settled.dismissedByVoice"), tone: "neutral" }; // nothing ran: not a success colour
  }
  if (st.final !== undefined) {
    if (st.final === null) return { text: t("call.settled.stillRunning"), tone: "warn" };
    const text = finalWord(st.final);
    return { text, tone: st.final === "started" || st.final === "done" ? "ok" : "alert" };
  }
  if (st.unknown) return { text: t("call.settled.unknown"), tone: "warn" }; // #2389
  if (!st.ok) {
    if (st.status === 409) return { text: t("call.settled.stale"), tone: "alert" };
    return {
      text: st.status ? t("call.settled.failedStatus", { status: String(st.status) }) : t("call.settled.failed"),
      tone: "alert",
    };
  }
  if (st.status === 202) return { text: t("call.settled.accepted"), tone: "warn" };
  return {
    text: kind === "nudge" || kind === "needs_you" ? t("call.settled.sentByVoice") : t("call.settled.doneByVoice"),
    tone: "ok",
  };
}
