/** How a built app loads a non-English catalog (#2614 L0): a plain fetch of its compiled JSON, made
 *  by the module `virtual:i18n-catalogs` that `catalogPlugin.ts` writes. A failure throws, so the
 *  runtime shows English for that namespace and asks again on the next navigation; unlike a module
 *  import, a fetch that failed can be made again. */
export async function fetchCatalog(url: string): Promise<Record<string, unknown>> {
  const res = await fetch(url, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`catalog ${url}: HTTP ${res.status}`);
  return (await res.json()) as Record<string, unknown>;
}
