import { useEffect, useRef, useState } from "react";
import { api } from "../../lib/api";
import { useT } from "../../lib/i18n/useT";
import type { DesktopRelayState } from "../../types/api";
import { AnchoredMenu } from "../ui/AnchoredMenu";
import help from "./HelpMenu.module.css";
import styles from "./OperatorMenu.module.css";

type Action = "enable" | "disable" | "login" | "rotate";
declare global {
  interface Window {
    battlelabDesktop?: { action: (name: Action) => Promise<void> };
  }
}

export function DesktopRelay({ desktop }: { desktop?: boolean }) {
  if (!desktop || !window.battlelabDesktop) return null;
  return <Control host={window.battlelabDesktop} />;
}

function Control({ host }: { host: NonNullable<Window["battlelabDesktop"]> }) {
  const t = useT();
  const [state, set] = useState<DesktopRelayState>();
  const [error, fail] = useState(false);
  const [busy, setBusy] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    if (busy) return;
    let timer: ReturnType<typeof setTimeout>;
    const id = ++generation.current;
    async function read() {
      try {
        const next = await api.desktopRelay();
        if (id === generation.current) set(next);
      } catch {
        if (id === generation.current) set(undefined);
      } finally {
        if (id === generation.current) timer = setTimeout(read, 5000);
      }
    }
    void read();
    return () => { ++generation.current; clearTimeout(timer); };
  }, [busy]);
  async function act(run: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    fail(false);
    try { await run(); } catch { fail(true); } finally { setBusy(false); }
  }
  const enabled = state?.configured;
  const viewers = state?.viewers ?? [];
  const status = t(!state ? "shell.desktopRelay.status.unavailable" : state.online ? "shell.desktopRelay.status.online" : enabled ? "shell.desktopRelay.status.offline" : "shell.desktopRelay.status.off");
  return (
    <AnchoredMenu label={t("shell.desktopRelay.label")} triggerLabel={t("shell.desktopRelay.trigger", { status, count: viewers.length })}
      trigger={<span>⇅ {state ? enabled ? viewers.length : t("shell.desktopRelay.off") : "?"}</span>}
      triggerClassName={styles.tile} portal classes={{ wrap: help.wrap, panel: help.panel, items: help.items }}
      head={<div className={styles.who}>{t("shell.desktopRelay.head", { status })}
        {error && <div role="alert">{t("shell.desktopRelay.failed")}</div>}</div>}>
      {() => <>
        {viewers.map(v => <button key={v.id} role="menuitem" className={help.item} disabled={busy}
          onClick={() => void act(() => api.disconnectDesktopViewer(v.id))}>
          {t("shell.desktopRelay.disconnectOne", { time: new Date(v.since * 1000).toLocaleTimeString() })}
        </button>)}
        {viewers.length > 0 && <button className={help.item} role="menuitem" disabled={busy}
          onClick={() => void act(() => api.disconnectDesktopViewer())}>{t("shell.desktopRelay.disconnectAll", { count: viewers.length })}</button>}
        {enabled && <><button className={help.item} role="menuitem" disabled={busy}
          onClick={() => void act(() => host.action("login"))}>{t("shell.desktopRelay.showLogin")}</button>
          <button className={help.item} role="menuitem" disabled={busy}
          onClick={() => void act(() => host.action("rotate"))}>{t("shell.desktopRelay.rotate")}</button></>}
        <button role="menuitem" className={help.item} disabled={busy || !state}
          onClick={() => void act(() => host.action(enabled ? "disable" : "enable"))}>
          {t(enabled ? "shell.desktopRelay.turnOff" : "shell.desktopRelay.turnOn")}
        </button>
      </>}
    </AnchoredMenu>
  );
}
