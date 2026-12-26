/// <reference lib="webworker" />
/**
 * BattleLab service worker (#726 Phase 3).
 *
 * Hand-written because Web Push needs a `push` listener, and `generateSW` gives no seam to add
 * one. Everything else is deliberately a like-for-like reproduction of what `generateSW` was
 * emitting — precache the built shell, navigation-fallback to `index.html`, and deny that
 * fallback for every server-rendered route.
 *
 * The migration risk is entirely in that last part. A dropped denylist entry doesn't fail a
 * build or throw at runtime; the SW just starts answering `/login` with the cached React shell
 * and someone is locked out of their own box. So the list lives in `sw-denylist.ts`, shared
 * with a test that walks concrete paths in both directions.
 *
 * Push notifications carry title + project + link ONLY (#726). The payload has already crossed
 * a third-party push service by the time it reaches this file, so there is nothing sensitive in
 * it — evidence is fetched from our own server after the tap, under the session cookie.
 */
import { clientsClaim } from "workbox-core";
import { NavigationRoute, registerRoute } from "workbox-routing";
import { createHandlerBoundToURL, precacheAndRoute } from "workbox-precaching";
import { NAVIGATE_FALLBACK_DENYLIST } from "./sw-denylist";
import { SHELL_HTML } from "./pwaShell";
import { isLanguageChunk, serveLanguageChunk } from "./swLanguageChunks";
import { activeBrandIcon, brandFile, brandShell, keepBrand, parseBrandMessage, serveBrandFile } from "./swBrand";
import { MISSION_PATH } from "./lib/missionLink";
import {
  createPushHandler,
  serverRetractions,
  type PushPayload,
} from "./swPush";

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string | null }>;
};

// `registerType: "autoUpdate"` + these two = a new SW takes over without the user having to
// close every tab, matching the previous generateSW behaviour (#661 relies on it).
self.skipWaiting();
clientsClaim();

precacheAndRoute(self.__WB_MANIFEST);

// A language's catalogs (#2614): never precached, kept on first use (swLanguageChunks.ts says why).
registerRoute(
  ({ url }) => isLanguageChunk(url, self.location.origin),
  ({ request }) => serveLanguageChunk(request, self.caches, (r) => self.fetch(r)),
);

// The active brand's files (#2551 W1): kept on the device, so an installed app shows its brand
// offline too. The page says which brand is active; swBrand.ts says why the rest is as it is.
registerRoute(
  ({ url, request }) => request.method === "GET" && brandFile(url, self.location.origin) !== null,
  ({ request }) => serveBrandFile(request, self.caches, (r) => self.fetch(r)),
);
let brandChain: Promise<unknown> = Promise.resolve();
self.addEventListener("message", (event: ExtendableMessageEvent) => {
  const msg = parseBrandMessage(event.data);
  if (!msg) return;
  // One brand at a time, in the order the pages said them: a later message never races an earlier.
  const done = brandChain.then(() => keepBrand(msg, self.caches, (r) => self.fetch(r), self.location.origin));
  brandChain = done.catch(() => null);
  const reply = event.ports[0];
  event.waitUntil(
    done.then(
      (gen) => reply?.postMessage({ ready: gen === null ? null : msg.hash, gen }),
      () => reply?.postMessage({ ready: null }),
    ),
  );
});

// Navigation fallback: serve the cached SPA shell for client-side routes, and ONLY those.
const shellHandler = createHandlerBoundToURL(SHELL_HTML);
registerRoute(
  // `shell.html`, not `index.html` (#2551 W1): the copy a device keeps names no product, so a
  // renamed instance never opens as BattleLab (`pwaShell.ts`). The worker paints it as the brand
  // whose files it keeps (`brandShell`).
  new NavigationRoute((options) => shellHandler(options).then((res) => brandShell(res, self.caches)), {
    // The shared list, passed STRAIGHT through — no adapter object, no cast.
    //
    // This previously wrapped `isDenied` in a fake RegExp whose `test` took a `URL`. Workbox
    // calls `regExp.test(url.pathname + url.search)` — a STRING — so `url.pathname` was
    // `undefined`, `isDenied(undefined)` matched nothing, and NOTHING was denied: /login and
    // /change-password were being served the cached SPA shell. The `as unknown as RegExp`
    // cast is what silenced the type error that would have caught it.
    //
    // The list is already `RegExp[]`, so the adapter was never needed. Anything that has to
    // wrap it in future must accept the pathname+search STRING.
    denylist: NAVIGATE_FALLBACK_DENYLIST,
  }),
);

// ONE handler for the worker's life: it serializes pushes and asks the server what is retracted.
const onPush = createPushHandler(
  self.registration,
  MISSION_PATH,
  // The server's closed-episode ledger decides what is retracted (#1086 Phase 4).
  serverRetractions((input, init) => self.fetch(input, init)),
  // A renamed instance's notification wears its own icon, never BattleLab's (#2551 W1).
  () => activeBrandIcon(self.caches),
);

self.addEventListener("push", (event: PushEvent) => {
  let data: PushPayload;
  try {
    data = (event.data?.json() ?? {}) as PushPayload;
  } catch {
    // A malformed or unencrypted push must still surface something rather than throwing away
    // the wake-up — the operator being told "Mission control needs you" with no detail beats silence.
    data = {};
  }
  event.waitUntil(onPush(data));
});

self.addEventListener("notificationclick", (event: NotificationEvent) => {
  event.notification.close();
  const target = (event.notification.data?.url as string) || MISSION_PATH;
  event.waitUntil(
    (async () => {
      const all = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      // Prefer focusing an existing tab and navigating it — opening a second BattleLab window
      // every time a notification is tapped is its own small hell.
      for (const client of all) {
        if ("focus" in client) {
          await client.focus();
          if ("navigate" in client) await client.navigate(target);
          return;
        }
      }
      await self.clients.openWindow(target);
    })(),
  );
});
