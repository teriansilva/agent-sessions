/** Pages that are tabs of one menu entry (#2626): `Automations | Webhooks`, `Templates |
 *  Variables`. Each tab is a page with its own route, so a tab is a plain link: the URL holds the
 *  choice, a bookmark opens it and the back button works. The look is the Library view tabs'
 *  (`gallery/viewTabs.module.css`), which Playbooks and Skills already wear for their views. */
import { Link } from "react-router-dom";

import { useT } from "../../lib/i18n/useT";
import styles from "../gallery/viewTabs.module.css";

export interface LinkTab {
  to: string;
  /** The tab's label, as a message id (`shell.tabs.*`). */
  labelId: string;
}

export function LinkTabs({
  label,
  tabs,
  here,
}: {
  /** The strip's accessible name ("Automations pages"). */
  label: string;
  tabs: LinkTab[];
  /** The `to` of the tab this page is. */
  here: string;
}) {
  const t = useT();
  return (
    <nav className={styles.tabs} aria-label={label} data-testid="page-tabs">
      {tabs.map((tab) => (
        <Link
          key={tab.to}
          className={styles.tab}
          to={tab.to}
          aria-current={tab.to === here ? "page" : undefined}
        >
          {t(tab.labelId)}
        </Link>
      ))}
    </nav>
  );
}
