import type { RemoteShare } from "../../lib/federation";
import { leaveAria } from "../../lib/federationLeave";
import { useT } from "../../lib/i18n/useT";
import btn from "../ui/actionButton.module.css";
import styles from "./Remote.module.css";

/** The Leave button itself: a plain ghost button, never a menu item. */
export function LeaveButton({
  share,
  onLeave,
  className,
}: {
  share: RemoteShare;
  onLeave: (share: RemoteShare, opener: HTMLElement) => void;
  className?: string;
}) {
  const t = useT();
  return (
    <button
      type="button"
      className={`${btn.ghost} ${btn.compact} ${styles.leave} ${className ?? ""}`}
      aria-label={leaveAria(share.title, share.peer_name || t("peers.common.otherInstance"))}
      data-testid="share-leave"
      onClick={(e) => onLeave(share, e.currentTarget)}
    >
      {t("federation.leave.label")}
    </button>
  );
}
