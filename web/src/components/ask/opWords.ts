/** A card's Action row and button in the UI's language (#2614 L2). The server sends them as
 *  English words (`ask_operations.Operation.label` / `.verb`) beside the operation's id (`op`);
 *  the card shows the `hqOps.<op>.label|verb` message for that id instead, so it follows the
 *  language. A word the catalog has no message for (a verb the server computes, such as
 *  "Save as version 3", or an op a newer server added) is shown as the server sent it.
 *  `tests/test_hq_card_words.py` holds the catalog's English to the server's words. */
import { ENGLISH } from "../../lib/i18n/runtime";

type Translate = (id: string, values?: Record<string, unknown>) => string;

export function opWord(t: Translate, op: string | null | undefined, part: "label" | "verb", sent: string): string {
  if (!op) return sent;
  const id = `hqOps.${op}.${part}`;
  return Object.prototype.hasOwnProperty.call(ENGLISH, id) ? t(id) : sent;
}
