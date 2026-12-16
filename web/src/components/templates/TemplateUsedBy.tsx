/** The automations that send a prompt template, named on its editor (#2653).
 *
 *  An automation pins the template it sends (its text and its saved revision). After a save, that
 *  automation refuses its next run and asks for approval again, showing the new text. That is the
 *  automation's rule, not this editor's; the editor's part is to say so BEFORE the save, and to
 *  link to each automation it concerns. A read that fails shows nothing: this is a hint, and the
 *  automation says the same thing itself when it waits. */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";

import { api } from "../../lib/api";
import { automationPath } from "../../lib/routes";
import { automationsUsing } from "../../lib/automationBlocks";
import { formatNumber } from "../../lib/i18n/format";
import type { Automation } from "../../types/automations";
import styles from "../../routes/Templates.module.css";

export function TemplateUsedBy({ templateId }: { templateId: string }) {
  const [users, setUsers] = useState<Automation[]>([]);
  useEffect(() => {
    let live = true;
    // Inside the chain, so a read that cannot even start is the same quiet "nothing to say".
    Promise.resolve()
      .then(() => api.automations())
      .then((r) => {
        if (live) setUsers(automationsUsing(templateId, r.automations));
      })
      .catch(() => {
        if (live) setUsers([]);
      });
    return () => {
      live = false;
    };
  }, [templateId]);
  if (!users.length) return null;
  return (
    <div className={styles.usedBy} role="note" data-testid="template-used-by">
      <strong>Automations that send this template: {formatNumber(users.length)}</strong>
      <span>
        After you save a change, every automation listed here waits for your approval before its next run. It shows
        you the new text and you approve it there.
      </span>
      <span className={styles.usedByLinks}>
        {users.map((a) => (
          <Link key={a.id} className={styles.ghost} to={automationPath(a.id)}>
            {a.name}
          </Link>
        ))}
      </span>
    </div>
  );
}
