import { useCallback, useEffect, useState } from "react";
import { api } from "../../lib/api";
import { said, type Said } from "../../lib/i18n/said";
import { useT } from "../../lib/i18n/useT";
import type { PluginCatalog } from "../../types/plugins";
import { pluginSaid } from "./model";

export function usePluginCatalog() {
  const t = useT();
  const [data, setData] = useState<PluginCatalog | null>(null);
  // Kept, never translated (#2614): `error` below reads in the language active when it is shown.
  const [error, setError] = useState<Said>("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setData(await api.plugins()); setError(""); } catch (e) { setError(pluginSaid(e)); }
  }, []);
  useEffect(() => {
    let alive = true;
    void api.plugins().then(value => { if (alive) setData(value); })
      .catch(e => { if (alive) setError(pluginSaid(e)); });
    return () => { alive = false; };
  }, []);
  const refresh = async () => {
    setBusy(true); setError("");
    try { setData(await api.pluginRefresh()); } catch (e) { await load(); setError(pluginSaid(e)); }
    finally { setBusy(false); }
  };
  return { data, error: said(t, error), busy, load, refresh };
}
