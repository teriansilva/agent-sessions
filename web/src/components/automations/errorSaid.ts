/** `errorWords` (lib/automations) for state that is shown later (#2614): the server's words stay a
 *  plain string, and this page's own fallback (and lib/automations' own words for a 404, 413 or
 *  503) are kept as messages (`keep`), so they read in the language active when they are shown.
 *  Same choice of words as `errorWords`, decided by `errorMessage`. */
import { errorMessage } from "../../lib/automations";
import { keep, type Said } from "../../lib/i18n/said";

export function errorSaid(e: unknown, fallback: Said = keep("automations.error.generic")): Said {
  return errorMessage(e, fallback);
}
