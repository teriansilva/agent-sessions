/** Band names, worded exactly as the card grid worded them (#878).
 *
 * Colour alone is not an accessible state. When the grid dropped its section headings (#750) the
 * band moved onto the LED's accessible name, and dropping the grid must not drop that with it —
 * so this map is shared rather than restated, and lives outside a component file so importing it
 * does not break fast refresh.
 */
import { t } from "../../lib/i18n/runtime";

export const BAND_LABEL: Record<string, string> = {
  get needs_you() {
    return t("missions.band.needsYou");
  },
  get in_flight() {
    return t("missions.band.inFlight");
  },
  get recently_active() {
    return t("missions.band.recentlyActive");
  },
  get idle() {
    return t("missions.band.idle");
  },
};
