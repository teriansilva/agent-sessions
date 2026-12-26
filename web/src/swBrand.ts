/** The service worker's copy of the brand's files (#2551 W1, the epic's cache contract).
 *
 *  A custom brand's files (icon, lockups, accent sheet, manifest) are served by the app under
 *  `/brand/<hash>/…`, immutable per hash, and are never precached: they change with the brand,
 *  not with the build. So that an installed app shows its brand offline too, the worker keeps the
 *  ACTIVE brand's files in one runtime cache, `brand-<hash>`, and answers those paths from it
 *  first. The page tells it which brand is active (`app/brandWorker.ts`) on every answer of
 *  `/api/config`; the worker fills that hash's cache and only once it holds every file drops the
 *  other `brand-<hash>` caches, so a device is never left between two brands with neither.
 *
 *  - Only a plain 200 is stored, fetched past the browser's HTTP cache. An older hash's answer is
 *    a redirect to the current one (`brand_html.register`): stored, it would put one brand's file
 *    under another's name, and the HTTP cache's `immutable` copy would hide that redirect.
 *  - Contact portraits and loops (`/brand/<hash>/hq/…`) are not kept: they are large, and HQ loads
 *    only the chosen one (as the bundled Generals' media, never precached).
 *  - A cache that can't be opened or read is a miss: the network still answers.
 *  - **The worker paints its copy of the page** (`brandShell`): it writes the brand it keeps into
 *    `shell.html` as the page's `x-brand` meta, the same identity a page the server sends carries,
 *    and the shell's script paints from that before `tr-brand`. Offline, the name, icon and accent
 *    the page shows are therefore the ones whose files are in this worker's cache, whatever a page
 *    managed to write into `localStorage` (full, refused, or overwritten by an older tab).
 *  - Every brand kept gets a generation, sent back with the answer. A page writes `tr-brand` only
 *    with a generation not older than the one already there (`app/brand.ts rememberBrand`), so an
 *    older tab's late answer can't put back the brand the worker has moved on from.
 *
 *  The worker also keeps the active brand's icon, for the notifications it shows (`swPush.ts`): a
 *  push carries no brand, and a renamed instance's notification must never wear BattleLab's icon.
 *
 *  Pure apart from the `caches` and `fetch` it is handed, so `swBrand.test.ts` drives it. */

export const BRAND_CACHE_PREFIX = "brand-";
/** Where the active brand's facts are kept (its hash and icon): not a `brand-<hash>` name. */
export const BRAND_STATE_CACHE = "brand-state-v1";
const STATE_KEY = "/__brand-state";
/** The message the page posts (`app/brandWorker.ts`). */
export const BRAND_MESSAGE = "battlelab-brand";

const HASH = /^[0-9a-f]{1,64}$/;
const FILE = /^\/brand\/([0-9a-f]{1,64})\/([A-Za-z0-9._-]{1,128})$/;
const CACHE_NAME = /^brand-[0-9a-f]{1,64}$/;

export const brandCacheName = (hash: string) => `${BRAND_CACHE_PREFIX}${hash}`;

/** The identity a page paints with: what the server's `x-brand` meta carries
 *  (`brand_html.public_identity`), never the upstream's name or the instance's switches. */
export interface ShellIdentity {
  name: string;
  short_name: string;
  tagline: string;
  links: { site: string; docs: string; support: string; source: string };
  attribution: { based_on: boolean };
  urls: {
    icon: string;
    lockup_dark: string | null;
    lockup_light: string | null;
    og: string | null;
    manifest: string;
    accent: string | null;
  };
  hash: string;
}

/** What the page says: the active brand's hash, its icon, its files to keep, and the identity the
 *  worker's copy of the page is painted with. A stock brand has no files under `/brand/`. */
export interface BrandMessage {
  type: typeof BRAND_MESSAGE;
  hash: string;
  /** The brand's icon (`/brand/<hash>/…`), or null for the stock brand. */
  icon: string | null;
  files: string[];
  identity: ShellIdentity;
}

const TEXT_MAX = 2048;
const text = (v: unknown): v is string => typeof v === "string" && v.length <= TEXT_MAX;
/** One of the app's own paths (`/…`, never `//host`), as the shell's script accepts them. */
const ownPath = (v: unknown): v is string => text(v) && /^\/(?!\/)[\w./-]*$/.test(v);

/** `raw` as a {@link ShellIdentity} for `hash`, every field shape-checked and nothing else kept;
 *  `null` when it is not one. It is written into a page, so it is checked here, not trusted. */
export function shellIdentity(raw: unknown, hash: string): ShellIdentity | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const links = r.links as Record<string, unknown> | null | undefined;
  const urls = r.urls as Record<string, unknown> | null | undefined;
  const attribution = r.attribution as Record<string, unknown> | null | undefined;
  if (r.hash !== hash || !text(r.name) || !text(r.short_name) || !text(r.tagline)) return null;
  if (!links || !text(links.site) || !text(links.docs) || !text(links.support) || !text(links.source)) return null;
  if (!attribution || typeof attribution.based_on !== "boolean") return null;
  if (!urls || !ownPath(urls.icon) || !ownPath(urls.manifest)) return null;
  const opt = (v: unknown) => (v === null || v === undefined ? null : ownPath(v) ? v : undefined);
  const [lockup_dark, lockup_light, og, accent] = [urls.lockup_dark, urls.lockup_light, urls.og, urls.accent].map(opt);
  if ([lockup_dark, lockup_light, og, accent].includes(undefined)) return null;
  return {
    name: r.name,
    short_name: r.short_name,
    tagline: r.tagline,
    links: { site: links.site, docs: links.docs, support: links.support, source: links.source },
    attribution: { based_on: attribution.based_on },
    urls: {
      icon: urls.icon,
      lockup_dark: lockup_dark ?? null,
      lockup_light: lockup_light ?? null,
      og: og ?? null,
      manifest: urls.manifest,
      accent: accent ?? null,
    },
    hash,
  };
}

/** A file this worker keeps: `/brand/<hash>/<name>` on this origin (never a contact's media). */
export function brandFile(url: URL, origin: string): { hash: string; name: string } | null {
  if (url.origin !== origin || url.search) return null;
  const m = FILE.exec(url.pathname);
  return m ? { hash: m[1], name: m[2] } : null;
}

/** The message, shape-checked (it comes from a page, and is acted on): `null` when it is not one. */
export function parseBrandMessage(data: unknown): BrandMessage | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  if (d.type !== BRAND_MESSAGE || typeof d.hash !== "string" || !HASH.test(d.hash)) return null;
  if (!Array.isArray(d.files) || d.files.length > 16) return null;
  const own = (p: unknown) => typeof p === "string" && FILE.exec(p)?.[1] === d.hash;
  if (!d.files.every(own)) return null;
  if (!(d.icon === null || own(d.icon))) return null;
  const identity = shellIdentity(d.identity, d.hash);
  if (!identity) return null;
  return { type: BRAND_MESSAGE, hash: d.hash, icon: d.icon as string | null, files: [...(d.files as string[])], identity };
}

function storable(res: Response): boolean {
  return res.ok && res.status === 200 && !res.redirected && res.type !== "opaqueredirect";
}

type FetchFn = (r: Request) => Promise<Response>;

interface BrandState {
  hash: string;
  icon: string | null;
  /** What the worker's copy of the page is painted with (absent in a state written before it). */
  identity: ShellIdentity | null;
  /** This brand's generation: larger for every brand kept after it. */
  gen: number;
}

/** The active brand's facts, as last written (`null` when none was). */
async function readState(cacheStorage: CacheStorage): Promise<BrandState | null> {
  try {
    const res = await (await cacheStorage.open(BRAND_STATE_CACHE)).match(STATE_KEY);
    if (!res) return null;
    const body = (await res.json()) as Record<string, unknown>;
    if (typeof body.hash !== "string" || !HASH.test(body.hash)) return null;
    return {
      hash: body.hash,
      icon: typeof body.icon === "string" && FILE.test(body.icon) ? body.icon : null,
      identity: shellIdentity(body.identity, body.hash),
      gen: typeof body.gen === "number" && Number.isSafeInteger(body.gen) ? body.gen : 0,
    };
  } catch {
    return null;
  }
}

/** Whether the server is the stock brand now: it serves no brand files at all, so any name under
 *  any hash is a 404 (a custom server redirects an older hash to its own instead). */
async function serverIsStock(hash: string, fetchFn: FetchFn, origin: string): Promise<boolean> {
  const res = await fetchFn(new Request(new URL(`/brand/${hash}/manifest.webmanifest`, origin), { cache: "no-store" }));
  return res.status === 404 && !res.redirected;
}

/** Make `msg`'s brand the one this device keeps. Fills its `brand-<hash>` cache, and only once
 *  every file is stored writes it as the active brand and drops every other brand's cache. Every
 *  file must come back as a plain 200: an older hash's answer is a redirect, so a late message for
 *  a brand the server has moved on from fails here, and can't reactivate it or remove the current
 *  one. A stock brand (no files) is checked the same way, by the server answering 404. On any
 *  failure (offline, storage full, a refused answer) the incomplete cache is removed and the
 *  previous complete brand stays. Files already kept are not fetched again, so repeated messages
 *  for the same brand cost nothing. Returns the generation `msg`'s brand is now kept under
 *  (larger than every earlier one, and than the clock, so it outlives a cleared state), or `null`
 *  when it isn't kept. */
export async function keepBrand(
  msg: BrandMessage,
  cacheStorage: CacheStorage,
  fetchFn: FetchFn,
  origin: string,
  now: () => number = Date.now,
): Promise<number | null> {
  const name = brandCacheName(msg.hash);
  const before = await readState(cacheStorage);
  let gen: number;
  try {
    if (msg.files.length) {
      const cache = await cacheStorage.open(name);
      for (const file of new Set(msg.files)) {
        const req = new Request(new URL(file, origin));
        if (await cache.match(req)) continue;
        // Past the browser's HTTP cache: the files are `immutable` there, and an older hash's copy
        // from it would hide the server's redirect to the current brand.
        const res = await fetchFn(new Request(req, { cache: "no-store" }));
        if (!storable(res)) throw new Error(`${file}: not a plain 200`);
        await cache.put(req, res);
      }
    } else if (before?.hash !== msg.hash && !(await serverIsStock(msg.hash, fetchFn, origin))) {
      return null;
    }
    gen = Math.max((before?.gen ?? 0) + 1, Math.floor(now()));
    const kept: BrandState = { hash: msg.hash, icon: msg.icon, identity: msg.identity, gen };
    const state = await cacheStorage.open(BRAND_STATE_CACHE);
    await state.put(
      STATE_KEY,
      new Response(JSON.stringify(kept), { headers: { "Content-Type": "application/json" } }),
    );
  } catch {
    // Never leave a brand half kept: the previous one (complete) stays as it was.
    if (msg.files.length && before?.hash !== msg.hash) await cacheStorage.delete(name).catch(() => false);
    return null;
  }
  try {
    for (const key of await cacheStorage.keys()) {
      if (CACHE_NAME.test(key) && key !== name) await cacheStorage.delete(key);
    }
    if (!msg.files.length) await cacheStorage.delete(name);
  } catch {
    /* an older brand's cache left behind is dropped by the next message */
  }
  return gen;
}

/** One answer for a brand file: the kept copy, else the network (kept when its hash's cache is the
 *  active one, so a page still asking for an older brand never brings it back). */
export async function serveBrandFile(request: Request, cacheStorage: CacheStorage, fetchFn: FetchFn): Promise<Response> {
  const file = brandFile(new URL(request.url), new URL(request.url).origin);
  let cache: Cache | null = null;
  if (file) {
    try {
      const name = brandCacheName(file.hash);
      if (await cacheStorage.has(name)) {
        cache = await cacheStorage.open(name);
        const hit = await cache.match(request);
        if (hit) return hit;
      }
    } catch {
      cache = null;
    }
  }
  const res = await fetchFn(request);
  if (cache && storable(res)) {
    try {
      await cache.put(request, res.clone());
    } catch {
      /* storage full or refused: the page still gets its answer */
    }
  }
  return res;
}

const attr = (v: string) =>
  v.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/'/g, "&#39;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The worker's copy of the page (`shell.html`), painted as the brand this worker keeps: its
 *  identity as the page's `x-brand` meta, right after the charset, where the shell's script (at
 *  the end of the head) reads it. Unchanged when no brand was kept yet (the script then falls back
 *  to `tr-brand`) or when the page can't be read. */
export async function brandShell(res: Response, cacheStorage: CacheStorage): Promise<Response> {
  if (!res.ok) return res;
  const identity = (await readState(cacheStorage))?.identity;
  if (!identity) return res;
  try {
    const html = await res.clone().text();
    const charset = /<meta charset=[^>]*>/i.exec(html);
    if (!charset || html.includes('<meta name="x-brand"')) return res;
    const at = charset.index + charset[0].length;
    const meta = `<meta name="x-brand" content="${attr(JSON.stringify(identity))}" />`;
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    return new Response(html.slice(0, at) + meta + html.slice(at), {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  } catch {
    return res;
  }
}

/** The active brand's icon for a notification, or `null` (stock, or not told yet). Read from
 *  Cache Storage, so it holds after the worker was stopped, with no page open. */
export async function activeBrandIcon(cacheStorage: CacheStorage): Promise<string | null> {
  return (await readState(cacheStorage))?.icon ?? null;
}
