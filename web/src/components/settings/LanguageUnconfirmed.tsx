/** Said under either language picker (#2614) when the server accepted a pick but this page could
 *  not read it back: the pick stays shown, because the server holds it, and a re-read confirms it.
 *  Never an error (nothing was refused) and never silent (the page may still be in the old
 *  language until the read lands). */
import { RefreshCw } from "lucide-react";
import { useState } from "react";

import action from "../ui/actionButton.module.css";
import { useLanguage } from "../../lib/i18n/languageStore";
import { useT } from "../../lib/i18n/useT";

export function LanguageUnconfirmed() {
  const t = useT();
  const { saving, unconfirmed, recheck } = useLanguage();
  const [busy, setBusy] = useState(false);
  if (!unconfirmed) return null;
  const again = () => {
    setBusy(true);
    void recheck().finally(() => setBusy(false));
  };
  return (
    <div role="status" data-testid="language-unconfirmed">
      <p className="nj-hint">{t("language.unconfirmed")}</p>
      <button type="button" className={action.ghost} onClick={again} disabled={busy || saving}>
        <RefreshCw size={14} aria-hidden="true" /> {t("language.recheck")}
      </button>
    </div>
  );
}
