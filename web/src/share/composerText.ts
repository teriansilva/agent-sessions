import { asIs } from "../lib/i18n/asIs";

/** The English of `shareViewer.composer.expiredHint`, for the tests that read it (#2614: `asIs`, the
 *  screen reads the catalog). Its own module, so `Composer.tsx` exports components only. */
export const EXPIRED_HINT = asIs("An attachment expired. Re-attach it or remove it, then send.");
