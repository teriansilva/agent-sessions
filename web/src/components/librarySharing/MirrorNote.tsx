import { Link2 } from "lucide-react";
import { Link } from "react-router-dom";
import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";
import { kindNoun, sharedViewPath, type LibraryKind, type MirroredItem } from "../../lib/librarySharing";
import own from "./librarySharing.module.css";

/** The note on a synced copy's page (#2128): who shares it, that only their updates change it,
 *  and where its updates are reviewed. Neutral: it is an origin, not a status. */
export function MirrorNote({ kind, mirror }: { kind: LibraryKind; mirror: MirroredItem }) {
  const t = useT();
  const noun = kindNoun(kind);
  return (
    <p className={own.mirrorNote} role="note" data-testid="mirror-note">
      <Link2 size={14} aria-hidden />
      <span>
        {rich(t("librarySharing.mirror.note", protect({ peer: mirror.peer_name, noun })), [
          (s) => <b>{s}</b>,
          (s) => <Link to={sharedViewPath(kind)}>{s}</Link>,
        ])}
      </span>
    </p>
  );
}
