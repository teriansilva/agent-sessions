/** The page's half of the brand cache contract (#2551 W1).
 *
 *  - **Telling the worker.** Every answer of `/api/config` says which brand is active; the page
 *    passes it on (hash, icon, files) so the service worker keeps that brand's files and drops the
 *    rest (`swBrand.ts`), and waits for its answer. A worker that takes control later (the first
 *    install) is told too.
 *  - **The offline-ready boundary.** The worker paints its copy of the page as the brand whose
 *    files it keeps (`swBrand.brandShell`), so offline the shell and its files agree: the device
 *    shows the last brand it fully took on, never one it has only heard of. `tr-brand` (the
 *    paint before a worker kept anything) names a brand once the worker keeps it, under the
 *    worker's generation, so a late answer in an older tab can't overwrite a newer brand. Online
 *    the new brand is applied in place either way. Without a worker `tr-brand` is written at once.
 *  - **One reload per brand.** An installed app opens from the worker's copy, painted as the last
 *    brand this device took on. When the first config answer of a page load names another brand
 *    and the worker has kept it, the page reloads once, so it starts again as that brand. At most
 *    once per hash: a marker is stored first and read back, and without it (storage refused)
 *    there is no reload, so it can never loop. Never after the operator pressed, tapped or typed
 *    (`watchInteraction`), and never for a later answer (another tab saved, the periodic
 *    revalidation): those are applied in place, not by reloading under the operator's hands. */
import { BRAND_MESSAGE, type BrandMessage, type ShellIdentity } from "../swBrand";
import { isCustom, lastKnownBrand, rememberBrand, type BrandInfo } from "./brand";

/** The hash the page last reloaded for (`localStorage`). */
export const BRAND_RELOAD_KEY = "tr-brand-reload";

/** The identity the worker paints its copy of the page with: what the server's `x-brand` meta
 *  carries (`brand_html.public_identity`), nothing more. */
export function shellIdentityOf(b: BrandInfo): ShellIdentity {
  const { site, docs, support, source } = b.links;
  const { icon, lockup_dark, lockup_light, og, manifest, accent } = b.urls;
  return {
    name: b.name,
    short_name: b.short_name,
    tagline: b.tagline,
    links: { site, docs, support, source },
    attribution: { based_on: b.attribution.based_on },
    urls: { icon, lockup_dark, lockup_light, og, manifest, accent: accent ?? null },
    hash: b.hash,
  };
}

/** What the worker is told: a custom brand's files under `/brand/<hash>/` (none for the stock
 *  one), and the identity to paint its copy of the page with. */
export function brandMessage(b: BrandInfo): BrandMessage {
  const identity = shellIdentityOf(b);
  if (!isCustom(b)) return { type: BRAND_MESSAGE, hash: b.hash, icon: null, files: [], identity };
  const own = (u: string | null | undefined): u is string => typeof u === "string" && u.startsWith(`/brand/${b.hash}/`);
  const { icon, lockup_dark, lockup_light, manifest, accent } = b.urls;
  return {
    type: BRAND_MESSAGE,
    hash: b.hash,
    icon: own(icon) ? icon : null,
    files: [icon, lockup_dark, lockup_light, manifest, accent].filter(own),
    identity,
  };
}

/** What the worker said about a brand: it keeps it (under generation `gen`), it couldn't (or
 *  didn't answer), or there is no worker (nothing to wait for). */
export type WorkerAck = { ack: "ready"; gen: number } | { ack: "failed" | "none" };

/** How long the page waits for the worker to keep a brand (a few files, each at most 2 MB). */
export const WORKER_ACK_MS = 30_000;

const HEX = /^[0-9a-f]{1,64}$/;

/** Tell the worker which brand is active, and wait until it keeps that brand's files. */
export function tellWorker(
  b: BrandInfo,
  nav: Navigator | undefined = globalThis.navigator,
  timeoutMs: number = WORKER_ACK_MS,
): Promise<WorkerAck> {
  const worker = nav && "serviceWorker" in nav ? nav.serviceWorker?.controller : null;
  if (!worker || !HEX.test(b.hash) || typeof MessageChannel === "undefined") return Promise.resolve({ ack: "none" });
  return new Promise((resolve) => {
    const channel = new MessageChannel();
    const settle = (ack: WorkerAck) => {
      clearTimeout(timer);
      channel.port1.close();
      resolve(ack);
    };
    const timer = setTimeout(() => settle({ ack: "failed" }), timeoutMs);
    channel.port1.onmessage = (e: MessageEvent) => {
      const said = e.data as { ready?: unknown; gen?: unknown } | null;
      const gen = said?.gen;
      settle(said?.ready === b.hash && typeof gen === "number" && Number.isSafeInteger(gen) ? { ack: "ready", gen } : { ack: "failed" });
    };
    try {
      worker.postMessage(brandMessage(b), [channel.port2]);
    } catch {
      settle({ ack: "failed" });
    }
  });
}

// ---- the operator's first move --------------------------------------------------------------

let interacted = false;

/** From the bundle's first script on (`main.tsx`): has the operator pressed, tapped or typed? A
 *  reload after that could lose what they started, so the brand is then applied in place. */
export function watchInteraction(target: EventTarget = window): void {
  const mark = () => {
    interacted = true;
    for (const type of ["keydown", "pointerdown", "input"]) target.removeEventListener(type, mark, true);
  };
  for (const type of ["keydown", "pointerdown", "input"]) target.addEventListener(type, mark, true);
}

export const hasInteracted = (): boolean => interacted;

/** Test seam: forget the operator's first move. */
export function resetInteraction(): void {
  interacted = false;
}

// ---- adopting the server's brand ------------------------------------------------------------

/** Whether to reload for `served`, the first config answer of this page load, when the page was
 *  painted as `bootHash` (`null`: as nothing in particular, so applying in place is enough), and
 *  the worker keeps it under generation `gen`. Stores the marker and the brand first; `false`
 *  unless both were stored (a newer brand already held means the brand wasn't). */
export function reloadForBrand(
  bootHash: string | null,
  served: BrandInfo,
  gen?: number,
  store: Storage = localStorage,
): boolean {
  if (bootHash === null || bootHash === served.hash) return false;
  try {
    if (store.getItem(BRAND_RELOAD_KEY) === served.hash) return false;
    store.setItem(BRAND_RELOAD_KEY, served.hash);
    if (store.getItem(BRAND_RELOAD_KEY) !== served.hash) return false;
  } catch {
    return false;
  }
  rememberBrand(served, gen);
  return lastKnownBrand()?.hash === served.hash;
}

let latest: BrandInfo | null = null;
let watching = false;

/** The server's brand, `served`, taken on by this device: the worker keeps its files, then
 *  `tr-brand` names it (without a worker at once). On the first config answer of a page load the
 *  page may reload once (`reloadForBrand`): only when the worker kept the brand and the operator
 *  hasn't started anything. Resolves whether it reloaded. */
export async function adoptBrand(
  served: BrandInfo,
  opts: { first: boolean; bootHash: string | null; reload?: () => void; nav?: Navigator },
): Promise<boolean> {
  latest = served;
  const nav = opts.nav ?? globalThis.navigator;
  const container = nav && "serviceWorker" in nav ? nav.serviceWorker : undefined;
  if (container && !watching) {
    watching = true;
    // The first install claims this page after it loaded: the new worker is told too.
    container.addEventListener("controllerchange", () => {
      if (latest) void adoptBrand(latest, { first: false, bootHash: null, nav });
    });
  }
  // Without a worker there is nothing to wait for: remembered at once, as before the contract.
  if (!container?.controller) {
    rememberBrand(served);
    return false;
  }
  const said = await tellWorker(served, nav);
  // A worker that couldn't keep the brand: the device stays on the last brand it holds whole.
  if (said.ack === "failed" || latest !== served) return false;
  const gen = said.ack === "ready" ? said.gen : undefined;
  if (said.ack === "ready" && opts.first && !hasInteracted() && reloadForBrand(opts.bootHash, served, gen)) {
    (opts.reload ?? (() => window.location.reload()))();
    return true;
  }
  rememberBrand(served, gen);
  return false;
}
