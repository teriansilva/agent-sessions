import { Link2 } from "lucide-react";
import { Link } from "react-router-dom";
import { sharedViewPath, type LibraryKind, type MirroredItem } from "../../lib/librarySharing";
import own from "./librarySharing.module.css";

/** The note on a synced copy's page (#2128): who shares it, that only their updates change it,
 *  and where its updates are reviewed. Neutral: it is an origin, not a status. */
export function MirrorNote({ kind, mirror }: { kind: LibraryKind; mirror: MirroredItem }) {
  const noun = kind === "playbook" ? "playbook" : "skill";
  return (
    <p className={own.mirrorNote} role="note" data-testid="mirror-note">
      <Link2 size={14} aria-hidden />
      <span>
        <b>Shared by {mirror.peer_name}</b> and kept in sync: only {mirror.peer_name}’s updates change
        this {noun}, after you review them. To change it, make a local copy.{" "}
        <Link to={sharedViewPath(kind)}>Shared with me</Link>
      </span>
    </p>
  );
}
