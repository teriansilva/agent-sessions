import { Link2 } from "lucide-react";
import { protect, rich } from "../../lib/i18n/rich";
import { useT } from "../../lib/i18n/useT";

/** A copy a paired instance keeps in sync here (#2128): who shares it, and that it follows them.
 *  The provenance line of a Library card and of an item's Source fact. */
export function SharedMark({ peer }: { peer?: string }) {
  const t = useT();
  return (
    <>
      <Link2 size={14} aria-hidden />
      {rich(t("librarySharing.mark.sharedBy", protect({ peer: peer || t("librarySharing.mark.aPairedInstance") })), [
        (s) => <b>{s}</b>,
      ])}
    </>
  );
}
