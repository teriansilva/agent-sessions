import { Link2 } from "lucide-react";

/** A copy a paired instance keeps in sync here (#2128): who shares it, and that it follows them.
 *  The provenance line of a Library card and of an item's Source fact. */
export function SharedMark({ peer }: { peer?: string }) {
  return (
    <>
      <Link2 size={14} aria-hidden />
      Shared by <b>{peer || "a paired instance"}</b> · kept in sync
    </>
  );
}
