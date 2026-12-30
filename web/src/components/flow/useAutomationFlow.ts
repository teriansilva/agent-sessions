/** The one read behind an automation's flow (#2981 P1a): every 2 s while the shown run is going,
 *  every 30 s otherwise, never while the tab is hidden. The next read is timed from the last answer,
 *  so a slow server is never asked twice at once. A failed read keeps what was shown. */
import { useCallback, useEffect, useState } from "react";

import { api, ApiError } from "../../lib/api";
import { errorMessage } from "../../lib/automations";
import { keep, type Said } from "../../lib/i18n/said";
import type { AutomationFlow } from "../../types/automationFlow";

export const FLOW_POLL_MS = 2_000;
export const FLOW_POLL_IDLE_MS = 30_000;

export function isGoing(flow: AutomationFlow | null): boolean {
  const r = flow?.run;
  if (!r) return false;
  return r.state === "dispatching" || r.state === "queued" || r.outcome === "started" || r.outcome === "review";
}

interface Read {
  key: string;
  flow: AutomationFlow | null;
  at: number | null;
  error: Said;
  missing: boolean;
}
const NONE: Read = { key: "", flow: null, at: null, error: "", missing: false };

export function useAutomationFlow(id: string, run: string | null) {
  const key = `${id}\n${run ?? ""}`;
  const [read, setRead] = useState<Read>(NONE);
  const [nonce, setNonce] = useState(0);
  useEffect(() => {
    let live = true;
    let timer: number | undefined;
    let waiting = false;
    // The last answer's: one failed refresh doesn't slow down the watching of a run in progress.
    let going = false;
    const next = (ms: number) => {
      timer = window.setTimeout(() => {
        if (document.hidden) waiting = true;
        else void load();
      }, ms);
    };
    const load = async () => {
      let gone = false;
      try {
        const flow = await api.automationFlow(id, run);
        if (!live) return;
        going = isGoing(flow);
        setRead({ key, flow, at: Date.now(), error: "", missing: false });
      } catch (e) {
        if (!live) return;
        gone = e instanceof ApiError && e.status === 404;
        setRead((was) => ({
          ...(was.key === key ? was : { ...NONE, key }),
          error: errorMessage(e, keep("flow.loadFailed")),
          missing: gone,
        }));
      }
      if (!gone) next(going ? FLOW_POLL_MS : FLOW_POLL_IDLE_MS);
    };
    const onVisible = () => {
      if (document.hidden || !waiting) return;
      waiting = false;
      void load();
    };
    document.addEventListener("visibilitychange", onVisible);
    void load();
    return () => {
      live = false;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [id, run, key, nonce]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);
  return { ...(read.key === key ? read : NONE), reload };
}
