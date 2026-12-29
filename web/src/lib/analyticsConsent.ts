/** Usage analytics consent (#1009): one save path for the setup wizard and Settings.
 *
 *  A failed save is NOT "off". A replay of setup can start from a stored `true`, so a failed untick
 *  leaves analytics on; and a write the server committed can still lose its response. So a failure
 *  is reconciled with an awaited, direct config read whose result and error are both inspected —
 *  not the ConfigContext refresh, which returns nothing and swallows its own failures. */
import { api } from "./api";
import { t } from "./i18n/runtime";
import { keep, said, type Said } from "./i18n/said";
import type { AnalyticsState } from "../types/api";

/** The docs section that lists exactly what is sent, under the brand's docs (`docsUrl`, #2551 W1):
 *  a deck whose brand has no docs links to none. */
export const ANALYTICS_DOCS_PATH = "guide/settings#usage-analytics";

export type ConsentSave =
  /** The server holds the chosen value — from the save's own response, or found on reconcile. */
  | { ok: true; state: AnalyticsState }
  /** It does not. `state` is what the server holds, or `null` when that could not be read. */
  | { ok: false; state: AnalyticsState | null };

export async function saveAnalyticsConsent(value: boolean): Promise<ConsentSave> {
  try {
    const r = await api.setAnalyticsConsent(value);
    return { ok: true, state: r.analytics };
  } catch {
    try {
      const state = (await api.config()).analytics ?? null;
      if (state && state.decided && state.enabled === value) {
        return { ok: true, state };
      }
      return { ok: false, state };
    } catch {
      return { ok: false, state: null };
    }
  }
}

/** The setting actually in effect, in words: "on", "off", or "not set, so off". */
export function settingInEffect(state: AnalyticsState): string {
  return said(t, settingSaid(state));
}

function settingSaid(state: AnalyticsState): Said {
  if (!state.decided) return keep("settings.analytics.inEffect.unset");
  return keep(state.enabled ? "settings.analytics.inEffect.on" : "settings.analytics.inEffect.off");
}

/** The error line after a failed save. */
export function consentSaveError(state: AnalyticsState | null): string {
  return said(t, consentSaveErrorSaid(state));
}

/** {@link consentSaveError} kept (#2614), for a caller that shows it later. */
export function consentSaveErrorSaid(state: AnalyticsState | null): Said {
  if (!state) return keep("settings.analytics.saveFailedUnread");
  return keep("settings.analytics.saveFailed", { setting: settingSaid(state) });
}
