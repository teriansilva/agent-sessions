import { t } from "../../lib/i18n/runtime";
import type { SessionMatch } from "../../types/api";

/** A text search's groups (#2373), in the order the server sorts them. Getters: each label is read
 *  in the active language when shown. */
export const TIER_LABEL: Record<SessionMatch["tier"], string> = {
  get title() {
    return t("sidebar.tier.title");
  },
  get details() {
    return t("sidebar.tier.details");
  },
  get conversation() {
    return t("sidebar.tier.conversation");
  },
};
