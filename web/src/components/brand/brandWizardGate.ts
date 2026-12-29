/** When "Make it yours" (#2636) shows, and how it is acknowledged.
 *
 *  Due comes from the server (`brand_wizard_due`: a white-label install that hasn't acknowledged
 *  it); this tab shows it when no setup overlay is pending, open or just closed here (first-run
 *  setup carries its own brand step and acknowledges it). Every way out acknowledges through
 *  `POST /api/prefs`. If that write fails, this tab remembers the dismissal (session storage) and
 *  the next load retries the write instead of showing it: it may show once more in a new tab,
 *  never in a loop. The operator menu replays it whatever the pref says. */
import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../../lib/api";
import type { AppConfig } from "../../types/api";

export const DISMISSED_KEY = "tr-brand-wizard-dismissed";

function flag(): boolean {
  try {
    return sessionStorage.getItem(DISMISSED_KEY) === "1";
  } catch {
    return false;
  }
}
function setFlag(on: boolean): void {
  try {
    if (on) sessionStorage.setItem(DISMISSED_KEY, "1");
    else sessionStorage.removeItem(DISMISSED_KEY);
  } catch {
    /* storage refused: the server's pref is the record */
  }
}

export function useBrandWizardGate({
  config,
  setupOpen,
  setupClosedHere,
  refreshConfig,
}: {
  config: AppConfig | null | undefined;
  /** First-run setup (or its replay) is open: it carries the brand step. */
  setupOpen: boolean;
  /** First-run setup closed in this tab: its exit acknowledged the wizard; config may lag. */
  setupClosedHere: boolean;
  refreshConfig: () => void;
}) {
  // A dismissal whose acknowledgement failed, read once: this load retries the write, silently.
  const [retry] = useState(flag);
  const [dismissed, setDismissed] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const due = config?.brand_wizard_due === true;

  const retried = useRef(false);
  useEffect(() => {
    if (!retry || !due || retried.current) return;
    retried.current = true;
    api.ackBrandWizard().then(
      () => {
        setFlag(false);
        refreshConfig();
      },
      () => {
        /* still unacknowledged: the flag stays, the next load tries again */
      },
    );
  }, [retry, due, refreshConfig]);

  const open =
    replaying ||
    (due &&
      !retry &&
      !dismissed &&
      !setupOpen &&
      !setupClosedHere &&
      config?.onboarded !== false &&
      !config?.must_change_password);

  const close = useCallback(() => {
    setDismissed(true);
    setReplaying(false);
    setFlag(true);
    api.ackBrandWizard().then(
      () => {
        setFlag(false);
        refreshConfig();
      },
      () => {
        /* not acknowledged: this tab stays dismissed; the next load retries the write */
      },
    );
  }, [refreshConfig]);

  const replay = useCallback(() => setReplaying(true), []);
  return { open, close, replay };
}
