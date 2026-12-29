/** The service worker's cache for language catalogs (#2614 L0).
 *
 *  A language other than English ships as compiled JSON under `/assets/i18n/<lang>/`, which the
 *  precache ignores, so an install downloads no language it doesn't use. The first time a
 *  language's catalogs load, the worker keeps them here, and from then on serves them from this
 *  cache (they are content-hashed, so a stored copy is never stale). The page loads the active
 *  language only, so only languages actually used are ever stored.
 *
 *  Only a good JSON answer is stored: a 404 after an upgrade, or the HTML a misconfigured
 *  server answers with, must never be served again in place of the catalog, or the language could
 *  not recover when the page asks again. A failure is passed back to the page, which shows English
 *  for that namespace and asks again on the next navigation (`lib/i18n/runtime.ts`). A cache that
 *  can't be opened or read never stops the download: it is a miss, and the copy is optional.
 *
 *  Pure apart from the `caches` and `fetch` it is handed, so `swLanguageChunks.test.ts` drives it. */

export const LANGUAGE_CHUNK_PATH = "/assets/i18n/";
export const LANGUAGE_CACHE = "i18n-catalogs-v1";
/** Old builds' chunks are left behind by upgrades; the oldest go first past this many. */
export const LANGUAGE_CACHE_MAX_ENTRIES = 120;

export function isLanguageChunk(url: URL, origin: string): boolean {
  return url.origin === origin && url.pathname.startsWith(LANGUAGE_CHUNK_PATH) && url.pathname.endsWith(".json");
}

function storable(res: Response): boolean {
  return res.ok && res.status === 200 && /\bjson\b/i.test(res.headers.get("content-type") ?? "");
}

export async function serveLanguageChunk(
  request: Request,
  cacheStorage: CacheStorage,
  fetchFn: (r: Request) => Promise<Response>,
  maxEntries: number = LANGUAGE_CACHE_MAX_ENTRIES,
): Promise<Response> {
  // A cache that can't be opened or read is a miss: the network still answers, and keeping the
  // copy is optional.
  let cache: Cache | null = null;
  try {
    cache = await cacheStorage.open(LANGUAGE_CACHE);
    const hit = await cache.match(request);
    if (hit) return hit;
  } catch {
    /* storage refused or broken: fetch as if nothing were kept */
  }
  const res = await fetchFn(request);
  if (cache && storable(res)) {
    try {
      await cache.put(request, res.clone());
      const keys = await cache.keys();
      // Insertion order: the first keys are the oldest.
      for (const old of keys.slice(0, Math.max(0, keys.length - maxEntries))) await cache.delete(old);
    } catch {
      /* storage full or refused: the page still gets its answer */
    }
  }
  return res;
}
