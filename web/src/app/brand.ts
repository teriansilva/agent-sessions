/** The product's identity in the SPA (#2551 W1): what the server's config says (its `brand`), never a literal.
 *
 *  The stock build is BattleLab, and `STOCK_BRAND` is exactly what the server sends for it, so an
 *  install nobody re-branded renders as it always has. A custom brand (a pack or an in-app brand on
 *  the server) brings its own name, links and files under `/brand/<hash>/`; the bundled BattleLab
 *  kit is then never shown. Until the server answers, the app paints with the last brand it saw on
 *  this device (`tr-brand`), so a renamed install never flashes BattleLab's name on a reload.
 *
 *  The public viewers (share, reply, artifact) have no config: they read the same identity from the
 *  page itself, where the server wrote it (`PageBrandProvider`). */
import { createContext, createElement, useContext, useState, type ReactNode } from "react";
import { asIs } from "../lib/i18n/asIs";

export type BrandLinks = { site: string; docs: string; support: string; source: string };

export type BrandUrls = {
  icon: string;
  lockup_dark: string | null;
  lockup_light: string | null;
  og: string | null;
  manifest: string;
  /** The brand's accent sheet (`brand_accent.sheet`), when it sets colours. */
  accent?: string | null;
};

/** A brand's accent-family colours per theme (`brand.COLOR_TOKENS`), validated hex. */
export type BrandColors = { dark?: Record<string, string>; light?: Record<string, string> };

/** The services a brand runs itself (`brand.Brand.public()`'s `own_endpoints`). */
export type OwnEndpoints = { relay: boolean; analytics: boolean };

/** What the server sends (`brand.Brand.public()` + `brand_html.urls()`). A page's `x-brand` meta
 *  carries the identity fields only; the rest are optional here for that reason. */
export type BrandInfo = {
  name: string;
  short_name: string;
  tagline: string;
  links: BrandLinks;
  attribution: { based_on: boolean; upstream: string };
  urls: BrandUrls;
  hash: string;
  edition?: string;
  wording?: string;
  battlelab_services?: boolean;
  /** Which of BattleLab's services the brand replaced with its own (`endpoints.relay`,
   *  `endpoints.analytics`, #2551 W6): the copy then names "the relay", never BattleLab's. */
  own_endpoints?: OwnEndpoints;
  colors?: BrandColors;
  managed?: boolean;
  problem?: string;
};

/** BattleLab as built: the server's answer for a stock install (`brand._BUILTIN`). */
export const STOCK_BRAND: BrandInfo = {
  name: "BattleLab",
  short_name: "BattleLab",
  tagline: asIs("Command & Code"),
  links: {
    site: "https://battlelabos.com/",
    docs: "https://docs.battlelabos.com/",
    support: "",
    source: "https://github.com/teriansilva/agent-sessions",
  },
  attribution: { based_on: false, upstream: "BattleLab" },
  urls: {
    icon: "/favicon.svg",
    lockup_dark: null,
    lockup_light: null,
    og: "/og-image.png",
    manifest: "/manifest.webmanifest",
    accent: null,
  },
  hash: "",
  battlelab_services: true,
  own_endpoints: { relay: false, analytics: false },
};

/** The stock wordmark as lettered in a bar: its two halves, the second in the heavier weight. The
 *  product's name as artwork, part of the brand definition, the same in every language. */
export const STOCK_WORDMARK = ["BATTLE", "LAB"] as const;

/** Whether this is a custom brand: its files are served under `/brand/<hash>/`, and the bundled
 *  BattleLab kit is never shown. */
export function isCustom(b: BrandInfo): boolean {
  return b.urls.manifest.startsWith("/brand/");
}

/** Whose service copy names (#2551 W6), as a catalog `select` value: `own` when the brand set its
 *  own endpoint for it, else `battlelab` (BattleLab's own service: a renamed brand without its own
 *  endpoint has the feature off, so that copy is not shown). */
export function serviceOf(b: BrandInfo, service: keyof OwnEndpoints): "own" | "battlelab" {
  return b.own_endpoints?.[service] === true ? "own" : "battlelab";
}

/** Whether the brand's wording style is neutral (#2551 W4): plain words, no military terms. */
export function isNeutral(b: BrandInfo | null | undefined): boolean {
  return b?.wording === "neutral";
}

/** The wording style before the first render (#2551 W4): the last brand this device saw, when it
 *  is the brand this page was served with (a page's meta carries the identity only, not the
 *  style) or the page carries none. So a neutral brand's first paint is neutral too. */
export function bootWording(): boolean {
  const page = brandFromPage();
  const last = lastKnownBrand();
  return isNeutral(page?.wording ? page : !page || page.hash === last?.hash ? last : null);
}

/** Whether BattleLab's own extras belong on screen (the creator credit, Buy me a coffee, the
 *  GitHub issue form): only on BattleLab itself, never on a renamed product. */
export function isBattleLab(b: BrandInfo): boolean {
  return !b.attribution.based_on;
}

/** The brand's accent in `mode`: its own, else its dark one (a brand that sets one accent has it
 *  in both modes), else `null` (Nightjar's amber stands). Hex only, as the server validated it. */
export function brandAccent(b: BrandInfo, mode: "dark" | "light"): string | null {
  const hex = /^#[0-9a-f]{6}$/i;
  const pick = (v: unknown) => (typeof v === "string" && hex.test(v) ? v.toLowerCase() : null);
  return pick(b.colors?.[mode]?.accent) ?? pick(b.colors?.dark?.accent);
}

// ---- the last brand this device saw ------------------------------------------------------------

const KEY = "tr-brand";

const str = (v: unknown): v is string => typeof v === "string";
const strOrNull = (v: unknown) => v === null || str(v);

/** A stored brand, shape-checked (localStorage is anyone's to edit); `null` if absent or odd. A
 *  stored path must be one of the app's own (`/…`), never another origin. */
export function parseBrand(raw: unknown): BrandInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const links = b.links as Record<string, unknown> | undefined;
  const urls = b.urls as Record<string, unknown> | undefined;
  const attr = b.attribution as Record<string, unknown> | undefined;
  if (!str(b.name) || !str(b.short_name) || !str(b.tagline) || !str(b.hash)) return null;
  if (!links || !["site", "docs", "support", "source"].every((k) => str(links[k]))) return null;
  // A page's meta carries `based_on` alone (a renamed page never names its upstream).
  if (!attr || typeof attr.based_on !== "boolean" || !(attr.upstream === undefined || str(attr.upstream))) return null;
  if (!urls || !str(urls.icon) || !str(urls.manifest)) return null;
  if (!strOrNull(urls.lockup_dark) || !strOrNull(urls.lockup_light) || !strOrNull(urls.og)) return null;
  if (urls.accent !== undefined && !strOrNull(urls.accent)) return null;
  const own = (u: unknown) => u === null || (str(u) && u.startsWith("/") && !u.startsWith("//"));
  if (![urls.icon, urls.manifest, urls.lockup_dark, urls.lockup_light, urls.og, urls.accent ?? null].every(own))
    return null;
  return { ...b, attribution: { based_on: attr.based_on, upstream: str(attr.upstream) ? attr.upstream : "" } } as unknown as BrandInfo;
}

export function lastKnownBrand(): BrandInfo | null {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? parseBrand(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

/** Remember `b` for the next first paint. `gen` is the service worker's generation for it
 *  (`swBrand.keepBrand`): a brand the worker kept is written only when no later one is held, so an
 *  older tab's late answer never puts back a brand the worker has moved on from. Without `gen`
 *  (no worker, the server's own answer) it is written as is. */
export function rememberBrand(b: BrandInfo, gen?: number): void {
  try {
    if (gen !== undefined) {
      const held = (JSON.parse(localStorage.getItem(KEY) || "null") as { gen?: unknown } | null)?.gen;
      if (typeof held === "number" && held > gen) return;
    }
    localStorage.setItem(KEY, JSON.stringify({ ...b, gen }));
  } catch {
    /* private mode / quota: the next load paints from the server's answer instead */
  }
}

// ---- links -------------------------------------------------------------------------------------

/** `path` under the brand's docs, or `null` when the brand has no docs (the link is then hidden). */
export function docsUrl(b: BrandInfo, path = ""): string | null {
  if (!b.links.docs) return null;
  try {
    return new URL(path, b.links.docs).href;
  } catch {
    return null;
  }
}

/** A link's host for display ("docs.example.com"), or "" for none / an unparsable one. */
export function hostOf(url: string | null | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

// ---- context -----------------------------------------------------------------------------------

export const BrandCtx = createContext<BrandInfo | null>(null);

/** The brand to render with. Outside any provider (a unit test, a stand-alone page) it is the stock
 *  one, as the build ships. */
export function useBrand(): BrandInfo {
  return useContext(BrandCtx) ?? STOCK_BRAND;
}

/** The brand the server wrote into this page (`<meta name="x-brand">`, `brand_html.rebrand`):
 *  present on every page it serves for a custom brand, absent for the stock one and in the
 *  service worker's precached copy of the app's shell. Data in an attribute, shape-checked. */
export function brandFromPage(doc: Document = document): BrandInfo | null {
  const meta = doc.head?.querySelector<HTMLMetaElement>('meta[name="x-brand"]');
  if (!meta) return null;
  try {
    return parseBrand(JSON.parse(meta.content));
  } catch {
    return null;
  }
}

/** The public viewers' provider (share, reply, artifact): they have no config, so the page the
 *  server rendered is the source. No `x-brand` means the stock brand. */
export function PageBrandProvider({ children }: { children: ReactNode }) {
  const [brand] = useState<BrandInfo>(() => brandFromPage() ?? STOCK_BRAND);
  return createElement(BrandCtx.Provider, { value: brand }, children);
}

// ---- the document head -------------------------------------------------------------------------

let appliedTitle = STOCK_BRAND.name;

/** The app's own head: the title (the stock build's `<title>` names BattleLab; the service
 *  worker's copy, `shell.html`, has none until its script names the last brand seen), and the
 *  manifest link. The icon is `useFavicon`'s. Only the shell's title is replaced (as built, empty,
 *  or the name this put there): a route's own title (a pop-out's "<session> · <product>") is the
 *  route's. */
export function applyBrandHead(b: BrandInfo, doc: Document = document): void {
  const shellTitle = doc.title === "" || doc.title === STOCK_BRAND.name || doc.title === appliedTitle;
  if (shellTitle && doc.title !== b.name) {
    doc.title = b.name;
  }
  appliedTitle = b.name;
  const manifest = doc.head.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (manifest && manifest.getAttribute("href") !== b.urls.manifest) {
    manifest.setAttribute("href", b.urls.manifest);
  }
  // The accent sheet, last in the head so it wins over the app's tokens (an operator's own accent,
  // inline on <html>, still wins over it). The server put it there already on a network load.
  let sheet = doc.head.querySelector<HTMLLinkElement>("link[data-brand-accent]");
  const href = b.urls.accent ?? null;
  if (!href) {
    sheet?.remove();
  } else if (!sheet) {
    sheet = doc.createElement("link");
    sheet.rel = "stylesheet";
    sheet.setAttribute("data-brand-accent", "");
    sheet.setAttribute("href", href);
    doc.head.append(sheet);
  } else if (sheet.getAttribute("href") !== href) {
    sheet.setAttribute("href", href);
  }
}
