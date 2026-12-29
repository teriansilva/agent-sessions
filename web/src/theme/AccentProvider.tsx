import { useCallback, useEffect, useLayoutEffect, useState } from "react";
import type { ReactNode } from "react";
import { useConfig } from "../app/config";
import { api } from "../lib/api";
import { brandAccent, useBrand } from "../app/brand";
import { coerceAccent, DEFAULT_ACCENT } from "./accent";
import { applyAccent, readAccentChoice, storeAccent } from "./applyAccent";
import { AccentCtx } from "./accentStore";
import { useTheme } from "./themeStore";

/** Owns the active brand accent. Mirrors ThemeProvider (#172): the initial value is the
 *  device cache (already applied pre-paint by the inline boot script). On a brand-new device
 *  (no `tr-accent` in localStorage) we seed from the server once `/api/config` arrives so the
 *  user's accent follows across devices. Once a valid local choice exists, **the local cache
 *  wins** — a stale server value can't override it on every reload. `setAccent` applies +
 *  caches locally and best-effort persists to the server. Must render inside <ConfigProvider>. */
export function AccentProvider({ children }: { children: ReactNode }) {
  const config = useConfig();
  const brand = useBrand();
  // The operator's own choice on this device, `null` while they have none (#2551: a brand's accent
  // then applies, so "never chose" and "chose amber" are different states).
  const [choice, setChoice] = useState<string | null>(() => readAccentChoice());

  // A fresh device (no valid local choice) takes the server's ONCE: the operator's choice made on
  // another device. The first valid seed becomes this device's own choice, so a later config
  // read (another device changed the shared value, or now sends `null`) can't move it: the
  // device cache wins after that. The server sends `null` when they never chose one: nothing to
  // seed, and the brand's accent (or the default) stands. Adjusted during render (React's
  // derived-state pattern), so the seeded value is what the first commit shows.
  if (choice === null && config?.accent) setChoice(coerceAccent(config.accent));
  useEffect(() => {
    if (choice !== null) storeAccent(choice); // also overwrites an invalid cache, if any
  }, [choice]);
  const own = choice;

  // Keep the inline custom properties in sync with state (covers StrictMode remounts + any
  // path where state was set without applying).
  // Layout effect: --accent-text depends on the RESOLVED mode (#1494), so a mode flip (or Match
  // device following the OS) must re-derive it before the frame paints, not after.
  const { theme } = useTheme();
  const fromBrand = brandAccent(brand, theme);
  useLayoutEffect(() => {
    applyAccent(own, theme, fromBrand !== null);
  }, [own, theme, fromBrand]);

  const setAccent = useCallback((hex: string) => {
    const next = coerceAccent(hex);
    setChoice(next);
    storeAccent(next);
    // Best-effort: a failed persist still applies locally; it just won't follow devices.
    api.setAccent(next).catch(() => {});
  }, []);

  // What is on screen: the operator's, else the brand's, else Nightjar's amber.
  const accent = own ?? fromBrand ?? DEFAULT_ACCENT;
  return (
    <AccentCtx.Provider value={{ accent, own, setAccent }}>
      {children}
    </AccentCtx.Provider>
  );
}

export { DEFAULT_ACCENT };
