import { Link } from "react-router-dom";

import { useT } from "../../lib/i18n/useT";
import { ACTIONS_PATH } from "../../lib/routes";

/** The way in to the Actions list, which has no menu entry (#2626). A router link, so it carries
 *  the app's base (`/connect/` behind the relay, where a bare root path leaves the app), and a new
 *  tab, so a draft in the editor it sits in stays where it is. */
export function AllActionsLink({ className }: { className?: string }) {
  const t = useT();
  return (
    <Link
      className={className}
      to={ACTIONS_PATH}
      target="_blank"
      rel="noopener noreferrer"
      data-testid="see-all-actions"
    >
      {t("actions.seeAll")}
    </Link>
  );
}
