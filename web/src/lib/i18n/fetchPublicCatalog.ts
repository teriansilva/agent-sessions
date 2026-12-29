/** How a public viewer loads a visitor's catalog (#2614 L1): a plain fetch of its compiled JSON,
 *  made by `virtual:i18n-public-catalogs` (`catalogPlugin.ts`). Without credentials and without a
 *  referrer: a catalog is a static, content-addressed file, so nothing of the visitor's (a share
 *  cookie, the page's address) needs to go with it. A failure throws, so the viewer stays in
 *  English. */
export async function fetchPublicCatalog(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { credentials: "omit", referrerPolicy: "no-referrer" });
  if (!res.ok) throw new Error(`catalog ${url}: HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}
