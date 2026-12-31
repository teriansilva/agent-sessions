/** The automations' own limits, agents and zones, which every form of one needs. */
import { useCallback, useEffect, useState } from "react";

import { api } from "../../lib/api";
import { keep, type Said } from "../../lib/i18n/said";
import type { AutomationList } from "../../types/automations";
import { errorSaid } from "./errorSaid";

export function useAutomationList() {
  const [list, setList] = useState<AutomationList | null>(null);
  const [error, setError] = useState<Said>("");
  const load = useCallback(() => {
    setError("");
    api.automations().then(setList, (e: unknown) =>
      setError(errorSaid(e, keep("automations.editor.loadFailed"))),
    );
  }, []);
  useEffect(() => {
    // The read's state lands after its await, never synchronously in this body.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
  }, [load]);
  return { list, error, reload: load };
}
