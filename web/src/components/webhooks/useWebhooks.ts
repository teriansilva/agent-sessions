/** The webhook list (#2221), read once on mount and again on `reload()`. A failed read is an error
 *  string, never an empty list: "no webhooks" and "couldn't read them" are different answers. The
 *  error is kept as a message and put into words at render (#2614), so it follows a language switch. */
import { useCallback, useEffect, useRef, useState } from "react";

import { api } from "../../lib/api";
import { errorMessage } from "../../lib/automations";
import { keep, said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { Webhook, WebhookDetail } from "../../types/webhooks";

export function useWebhooks(): {
  list: Webhook[] | null;
  error: string;
  loading: boolean;
  reload: () => void;
} {
  const t = useT();
  const [list, setList] = useState<Webhook[] | null>(null);
  const [error, setError] = useState<Said>("");
  const [loading, setLoading] = useState(true);
  const live = useRef(true);
  const load = useCallback(() => {
    setLoading(true);
    api.webhooks().then(
      (r) => {
        if (!live.current) return;
        setList(Array.isArray(r?.webhooks) ? r.webhooks : []);
        setError("");
        setLoading(false);
      },
      (e: unknown) => {
        if (!live.current) return;
        setError(errorMessage(e, keep("webhooks.read.listFailed")));
        setLoading(false);
      },
    );
  }, []);
  useEffect(() => {
    live.current = true;
    // The read's state lands after its await, never synchronously in this body.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    load();
    return () => {
      live.current = false;
    };
  }, [load]);
  return { list, error: said(t, error), loading, reload: load };
}

/** One webhook's detail — its last delivery's shape and the presets recognised from it (#2221 P2) —
 *  read whenever `id` changes and again on `reload()`. `detail` is `null` while it loads; a failed
 *  read is an error string. */
export function useWebhookDetail(id: string): {
  detail: WebhookDetail | null;
  error: string;
  reload: () => void;
} {
  const t = useT();
  const [state, setState] = useState<{ key: string; detail: WebhookDetail | null; error: Said }>({
    key: "",
    detail: null,
    error: "",
  });
  const [nonce, setNonce] = useState(0);
  const key = id ? `${id}#${nonce}` : "";
  useEffect(() => {
    if (!id) return;
    let live = true;
    api.webhook(id).then(
      (d) => live && setState({ key, detail: d, error: "" }),
      (e: unknown) =>
        live && setState({ key, detail: null, error: errorMessage(e, keep("webhooks.read.oneFailed")) }),
    );
    return () => {
      live = false;
    };
  }, [id, key]);
  const mine = state.key === key && !!id;
  return {
    detail: mine ? state.detail : null,
    error: mine ? said(t, state.error) : "",
    reload: useCallback(() => setNonce((n) => n + 1), []),
  };
}
