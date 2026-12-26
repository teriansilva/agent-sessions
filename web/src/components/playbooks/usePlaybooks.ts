import { useCallback, useEffect, useRef, useState } from "react";
import { t as tNow } from "../../lib/i18n/runtime";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";

/** Keep the last successful read visible on failure; only the newest read may publish. */
export function usePlaybookRead<T>(read: () => Promise<T>) {
  const t = useT();
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<Said | null>(null);
  const [loading, setLoading] = useState(true);
  const sequence = useRef(0);
  const reload = useCallback(async () => {
    const current = ++sequence.current;
    setLoading(true);
    try {
      const value = await read();
      if (current === sequence.current) {
        setData(value);
        setError(null);
      }
      // Callers use the return value to clear a stale-write refusal. An older request must
      // not clear it after a newer refresh failed, even though its own HTTP request succeeded.
      return current === sequence.current ? value : null;
    } catch (e) {
      if (current === sequence.current) setError(errorSaid(e));
      return null;
    } finally {
      if (current === sequence.current) setLoading(false);
    }
  }, [read]);
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void reload();
    return () => {
      sequence.current += 1;
    };
  }, [reload]);
  return { data, error: error === null ? null : said(t, error), loading, reload };
}

/** An error the playbook screens raise themselves, kept as a message so it reads in the language
 *  active when it is shown (#2614). Its `message` is the id, never shown. */
export class KeptError extends Error {
  readonly said: Said;
  constructor(message: Said) {
    super(typeof message === "string" ? message : message.id);
    this.said = message;
  }
}

/** What to show for a failure: the server's own words, else ours (kept, never translated here). */
export function errorSaid(e: unknown): Said {
  if (e instanceof KeptError) return e.said;
  return e instanceof Error ? e.message : keep("playbooks.error.request");
}

/** {@link errorSaid} as text in the active language, for a caller that keeps a string. */
export function errorText(e: unknown): string {
  return said(tNow, errorSaid(e));
}
