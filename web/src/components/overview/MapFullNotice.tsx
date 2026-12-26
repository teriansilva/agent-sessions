import { X } from "lucide-react";
import { useEffect } from "react";
import { rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import styles from "./MapFullNotice.module.css";

/** How long the notice stays before it goes by itself. */
export const MAP_FULL_NOTICE_MS = 8000;

/** "The map was full — opened full screen" (#1648), on the session page the map's drain handed a
 *  refused window back to. The map has unmounted by then, so the notice rides the hand-back's
 *  router state and is shown here, once. A status, never an alert: nothing was lost. */
export function MapFullNotice({ onDismiss }: { onDismiss: () => void }) {
  const t = useT();
  useEffect(() => {
    const timer = setTimeout(onDismiss, MAP_FULL_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [onDismiss]);
  return (
    <div className={styles.notice} role="status" data-testid="map-full-notice">
      <span>{rich(t("sessions.mapFull.notice"), [(s) => <b>{s}</b>])}</span>
      <button
        type="button"
        className={styles.close}
        onClick={onDismiss}
        aria-label={t("sessions.mapFull.dismiss")}
      >
        <X size={14} aria-hidden="true" />
      </button>
    </div>
  );
}
