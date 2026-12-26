/** The English text of two share disclosures, for code that holds the dialogs to their words
 *  (#2614). The dialogs render the same catalog messages in the active language; these are read
 *  once, at import, while English is active. Their own module, so the dialogs' files export
 *  components only (fast refresh). */
import { t } from "../../lib/i18n/runtime";

/** The send-link risk, word for word as the server states it (`routes/shares.SEND_RISK`, the
 *  operator's decision on #1423). `shareCopy.test.ts` holds it to the server's text. */
export const SEND_RISK = t("sharing.public.sendRisk");

/** What a visitor of a reply link sees (#1956), said before the link exists. */
export const REPLY_DISCLOSURE = t("sharing.reply.disclosure");
