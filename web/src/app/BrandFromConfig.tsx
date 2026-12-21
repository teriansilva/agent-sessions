/** The operator app's brand (#2551 W1): `/api/config.brand` once it is read; until then the brand
 *  the page was served with, else the last one this device saw, else BattleLab as built. It also keeps the head in step
 *  (title, manifest, the tab's icon) and the wording style (#2551 W4) in step, and remembers the
 *  answer for the next first paint. */
import { useEffect, useLayoutEffect, useMemo, type ReactNode } from "react";

import { setNeutralWording } from "../lib/i18n/translate";

import {
  applyBrandHead,
  bootWording,
  BrandCtx,
  brandFromPage,
  lastKnownBrand,
  parseBrand,
  rememberBrand,
  isNeutral,
  STOCK_BRAND,
} from "./brand";
import { useConfig } from "./config";
import { useFavicon } from "./useFavicon";

export function BrandFromConfig({ children }: { children: ReactNode }) {
  const cfg = useConfig();
  const rawBrand = cfg?.brand;
  const served = useMemo(() => (rawBrand ? parseBrand(rawBrand) : null), [rawBrand]);
  // Until config answers: the brand this page was served with (a network load), else the last
  // one this device saw (the service worker's copy of the shell carries none), else as built.
  const brand = useMemo(() => served ?? brandFromPage() ?? lastKnownBrand() ?? STOCK_BRAND, [served]);
  useEffect(() => {
    if (served) rememberBrand(served);
  }, [served]);
  useEffect(() => applyBrandHead(brand), [brand]);
  // The wording style (#2551 W4), before paint: a saved style takes effect at once, and switching
  // back to BattleLab restores every word. Until config answers, the same answer `bootWording`
  // gave: the page's brand meta carries the identity only, never the style, so it can't decide.
  useLayoutEffect(() => setNeutralWording(served ? isNeutral(served) : bootWording()), [served]);
  // The tab's icon: relay + unread (#1736), or the brand's own icon (#2551). Once, for every route.
  useFavicon(brand);
  return <BrandCtx.Provider value={brand}>{children}</BrandCtx.Provider>;
}
