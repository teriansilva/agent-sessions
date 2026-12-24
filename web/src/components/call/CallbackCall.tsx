/** The Call action on a "call me back" notice (#2341 §4): it calls the session straight back,
 *  which answers in its own voice. A notice of another kind has no Call. */
import { Phone } from "lucide-react";

import { useT } from "../../lib/i18n/useT";
import b from "../ui/actionButton.module.css";
import { callActive, useCall } from "./callContext";
import s from "./call.module.css";

export function CallbackCall({
  sessionKey,
  title,
  onCall,
}: {
  sessionKey: string;
  title: string;
  onCall?: () => void;
}) {
  const t = useT();
  const { caps, snap, start } = useCall();
  if (!caps?.configured) return null;
  const why = !caps.sessions
    ? caps.session_reason || t("call.why.notAvailable")
    : callActive(snap)
      ? t("call.why.inProgress")
      : "";
  return (
    <button
      type="button"
      className={`${b.primary} ${b.compact} ${s.callbackCall}`}
      aria-label={why ? t("call.session.unavailable", { title, why }) : t("call.session.call", { title })}
      aria-disabled={why ? true : undefined}
      title={why || t("call.session.call", { title })}
      onClick={(e) => {
        if (why) return;
        onCall?.();
        start({ party: sessionKey, trigger: e.currentTarget });
      }}
      data-testid="bell-callback-call"
    >
      <Phone size={14} aria-hidden="true" /> {t("call.label.call")}
    </button>
  );
}
