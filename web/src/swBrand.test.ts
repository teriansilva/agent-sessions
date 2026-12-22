import { readFileSync } from "node:fs";

import { afterEach, describe, expect, test, vi } from "vitest";

import { lastKnownBrand, rememberBrand, STOCK_BRAND, type BrandInfo } from "./app/brand";
import { shellFromIndex } from "./pwaShell";
import { createPushHandler, STOCK_PUSH_ICON } from "./swPush";
import {
  activeBrandIcon,
  BRAND_MESSAGE,
  BRAND_STATE_CACHE,
  brandFile,
  brandShell,
  keepBrand,
  parseBrandMessage,
  serveBrandFile,
  type BrandMessage,
  type ShellIdentity,
} from "./swBrand";

const ORIGIN = "https://deck.example.com";
const A = "aaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbb";
const STOCK = "5555555555555555";

const key = (r: Request | string) => (typeof r === "string" ? new URL(r, ORIGIN).href : r.url);

/** A Cache Storage stand-in: named caches keyed by URL. `full` makes every write fail (a quota). */
function fakeCaches() {
  const stores = new Map<string, Map<string, Response>>();
  let full = false;
  const open = (name: string) => {
    const m = stores.get(name) ?? new Map<string, Response>();
    stores.set(name, m);
    return {
      async match(r: Request | string) {
        return m.get(key(r))?.clone();
      },
      async put(r: Request | string, res: Response) {
        if (full) throw new DOMException("quota", "QuotaExceededError");
        m.set(key(r), res);
      },
    };
  };
  const storage = {
    async open(name: string) {
      return open(name);
    },
    async has(name: string) {
      return stores.has(name);
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name: string) {
      return stores.delete(name);
    },
  } as unknown as CacheStorage;
  return {
    storage,
    names: () => [...stores.keys()].sort(),
    files: (name: string) => [...(stores.get(name)?.keys() ?? [])].map((u) => new URL(u).pathname).sort(),
    fill: (on: boolean) => (full = on),
  };
}

/** The server, as `brand_html.register` answers: the current hash's files, a redirect (followed,
 *  so a 200 marked `redirected`) for an older hash's, 404 when the brand is stock. */
function fakeServer(initial: string | null) {
  let current = initial;
  const requests: string[] = [];
  let offline = false;
  // The browser's HTTP cache: the files are served `immutable`, so a request that doesn't bypass
  // it gets the copy it saw before, whatever the server would say now.
  const http = new Map<string, string>();
  const fetchFn = async (r: Request) => {
    const path = new URL(r.url).pathname;
    if (r.cache !== "no-store" && http.has(path)) return new Response(http.get(path), { status: 200 });
    requests.push(path);
    if (offline) throw new TypeError("offline");
    const m = /^\/brand\/([0-9a-f]+)\/(.+)$/.exec(path);
    if (!m || current === null) return new Response("", { status: 404 });
    const body = `${current}:${m[2]}`;
    const res = new Response(body, { status: 200 });
    if (m[1] !== current) Object.defineProperty(res, "redirected", { value: true });
    else http.set(path, body);
    return res;
  };
  return {
    fetchFn,
    requests,
    set: (h: string | null) => (current = h),
    offline: (on: boolean) => (offline = on),
  };
}

const identity = (hash: string, name = `Deck ${hash.slice(0, 4)}`): ShellIdentity => ({
  name,
  short_name: name,
  tagline: "",
  links: { site: "", docs: "", support: "", source: "https://git.example.com/deck" },
  attribution: { based_on: true },
  urls: {
    icon: `/brand/${hash}/mark.svg`,
    lockup_dark: null,
    lockup_light: null,
    og: null,
    manifest: `/brand/${hash}/manifest.webmanifest`,
    accent: `/brand/${hash}/accent.css`,
  },
  hash,
});
const msg = (hash: string, names = ["mark.svg", "accent.css", "manifest.webmanifest"]): BrandMessage => ({
  type: BRAND_MESSAGE,
  hash,
  icon: `/brand/${hash}/mark.svg`,
  files: names.map((n) => `/brand/${hash}/${n}`),
  identity: identity(hash),
});
const STOCK_IDENTITY: ShellIdentity = {
  name: "BattleLab",
  short_name: "BattleLab",
  tagline: "Command & Code",
  links: { site: "https://battlelabos.com/", docs: "", support: "", source: "https://github.com/teriansilva/agent-sessions" },
  attribution: { based_on: false },
  urls: { icon: "/favicon.svg", lockup_dark: null, lockup_light: null, og: "/og-image.png", manifest: "/manifest.webmanifest", accent: null },
  hash: STOCK,
};
const stock: BrandMessage = { type: BRAND_MESSAGE, hash: STOCK, icon: null, files: [], identity: STOCK_IDENTITY };

describe("the brand message", () => {
  test("is shape-checked: only this hash's own files, never another path", () => {
    expect(parseBrandMessage(msg(A))).toEqual(msg(A));
    expect(parseBrandMessage(stock)).toEqual(stock);
    expect(parseBrandMessage({ ...msg(A), files: [`/brand/${B}/mark.svg`] })).toBeNull();
    expect(parseBrandMessage({ ...msg(A), files: ["/api/config"] })).toBeNull();
    expect(parseBrandMessage({ ...msg(A), files: [`/brand/${A}/hq/c-mia/portrait.jpg`] })).toBeNull();
    expect(parseBrandMessage({ ...msg(A), icon: "https://evil.example/x.png" })).toBeNull();
    expect(parseBrandMessage({ ...msg(A), hash: "../x" })).toBeNull();
    expect(parseBrandMessage({ type: "other" })).toBeNull();
    expect(parseBrandMessage(null)).toBeNull();
  });

  test("its identity is checked too: this hash's, the app's own paths, nothing extra kept", () => {
    const id = identity(A);
    const said = (over: Record<string, unknown>) => parseBrandMessage({ ...msg(A), identity: { ...id, ...over } });
    expect(parseBrandMessage({ ...msg(A), identity: undefined })).toBeNull();
    expect(said({ hash: B })).toBeNull();
    expect(said({ name: 7 })).toBeNull();
    expect(said({ name: "x".repeat(5000) })).toBeNull();
    expect(said({ attribution: { based_on: "yes" } })).toBeNull();
    expect(said({ links: { site: "" } })).toBeNull();
    expect(said({ urls: { ...id.urls, icon: "//evil.example/x.svg" } })).toBeNull();
    expect(said({ urls: { ...id.urls, accent: "https://evil.example/a.css" } })).toBeNull();
    expect(said({ urls: { ...id.urls, manifest: "/m.json?<x>" } })).toBeNull();
    // Extra fields (the instance's switches, the upstream's name) are dropped, not kept.
    expect(said({ edition: "whitelabel", attribution: { based_on: true, upstream: "BattleLab" } })?.identity).toEqual(id);
  });

  test("only top-level brand files on this origin are routed to the cache", () => {
    expect(brandFile(new URL(`${ORIGIN}/brand/${A}/mark.svg`), ORIGIN)).toEqual({ hash: A, name: "mark.svg" });
    expect(brandFile(new URL(`${ORIGIN}/brand/${A}/hq/c-mia/loop.webm`), ORIGIN)).toBeNull();
    expect(brandFile(new URL(`https://cdn.example.com/brand/${A}/mark.svg`), ORIGIN)).toBeNull();
    expect(brandFile(new URL(`${ORIGIN}/brand/${A}/mark.svg?x=1`), ORIGIN)).toBeNull();
  });
});

describe("keeping the active brand", () => {
  test("fills the brand's cache, then drops the previous brand's", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    expect(await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN)).not.toBeNull();
    expect(c.files(`brand-${A}`)).toEqual([`/brand/${A}/accent.css`, `/brand/${A}/manifest.webmanifest`, `/brand/${A}/mark.svg`]);
    s.set(B);
    expect(await keepBrand(msg(B), c.storage, s.fetchFn, ORIGIN)).not.toBeNull();
    expect(c.names()).toEqual([BRAND_STATE_CACHE, `brand-${B}`].sort());
    expect(await activeBrandIcon(c.storage)).toBe(`/brand/${B}/mark.svg`);
  });

  test("the same brand again downloads nothing", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN);
    const after = s.requests.length;
    for (let i = 0; i < 5; i++) expect(await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN)).not.toBeNull();
    expect(s.requests.length).toBe(after);
  });

  test("a late message for an older brand (a second tab) can't bring it back or drop the current one", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN);
    // The page loaded A's files too: the HTTP cache holds them, warm.
    for (const f of msg(A).files) await s.fetchFn(new Request(new URL(f, ORIGIN)));
    s.set(B);
    await keepBrand(msg(B), c.storage, s.fetchFn, ORIGIN);
    // The other tab read its config before the save, and says A after B: the server redirects.
    expect(await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN)).toBeNull();
    expect(c.names()).toEqual([BRAND_STATE_CACHE, `brand-${B}`].sort());
    expect(c.files(`brand-${B}`)).toHaveLength(3);
    expect(await activeBrandIcon(c.storage)).toBe(`/brand/${B}/mark.svg`);
  });

  test.each([
    ["offline", (s: ReturnType<typeof fakeServer>) => s.offline(true)],
    ["a 500", (s: ReturnType<typeof fakeServer>) => s.set(null)],
  ])("a fill that fails (%s) keeps the previous complete brand and removes the half-filled one", async (_n, fail) => {
    const c = fakeCaches();
    const s = fakeServer(A);
    await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN);
    s.set(B);
    // The first file arrives, then the rest can't.
    let n = 0;
    const flaky = async (r: Request) => {
      if (n++ === 1) fail(s);
      return s.fetchFn(r);
    };
    expect(await keepBrand(msg(B), c.storage, flaky, ORIGIN)).toBeNull();
    expect(c.names()).toEqual([BRAND_STATE_CACHE, `brand-${A}`].sort());
    expect(await activeBrandIcon(c.storage)).toBe(`/brand/${A}/mark.svg`);
  });

  test("storage full: the previous brand stays, and nothing half-kept is left", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN);
    s.set(B);
    c.fill(true);
    expect(await keepBrand(msg(B), c.storage, s.fetchFn, ORIGIN)).toBeNull();
    expect(c.names()).toEqual([BRAND_STATE_CACHE, `brand-${A}`].sort());
  });

  test("back to the stock brand: every brand cache goes, and notifications wear the stock icon", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN);
    s.set(null); // the server is stock: no brand files at all
    expect(await keepBrand(stock, c.storage, s.fetchFn, ORIGIN)).not.toBeNull();
    expect(c.names()).toEqual([BRAND_STATE_CACHE]);
    expect(await activeBrandIcon(c.storage)).toBeNull();
  });

  test("a stale stock message while the server is custom changes nothing", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN);
    expect(await keepBrand(stock, c.storage, s.fetchFn, ORIGIN)).toBeNull();
    expect(c.names()).toEqual([BRAND_STATE_CACHE, `brand-${A}`].sort());
  });

  test("storage plateaus at one brand over many swaps", async () => {
    const c = fakeCaches();
    const s = fakeServer(null);
    const hashes = Array.from({ length: 20 }, (_, i) => i.toString(16).padStart(16, "c"));
    for (const h of hashes) {
      s.set(h);
      expect(await keepBrand(msg(h), c.storage, s.fetchFn, ORIGIN)).not.toBeNull();
      expect(c.names()).toEqual([BRAND_STATE_CACHE, `brand-${h}`].sort());
    }
  });
});

describe("generations", () => {
  test("every brand kept gets a larger one, past the clock, so a cleared state never goes back", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    let clock = 1000;
    const now = () => clock;
    const g1 = await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN, now);
    const g2 = await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN, now);
    s.set(B);
    const g3 = await keepBrand(msg(B), c.storage, s.fetchFn, ORIGIN, now);
    expect([g1, g2, g3]).toEqual([1000, 1001, 1002]);
    // The clock stepped back: still larger.
    clock = 5;
    expect(await keepBrand(msg(B), c.storage, s.fetchFn, ORIGIN, now)).toBe(1003);
    // The state was cleared (site data): the clock carries the order on.
    await c.storage.delete(BRAND_STATE_CACHE);
    clock = 2000;
    expect(await keepBrand(msg(B), c.storage, s.fetchFn, ORIGIN, now)).toBe(2000);
  });

  test("a brand not kept has none", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    s.offline(true);
    expect(await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN)).toBeNull();
  });
});

describe("the worker's copy of the page, painted as the brand it keeps", () => {
  // The real shell, as the build makes it from index.html: its script reads the meta by name.
  const SHELL = shellFromIndex(readFileSync("index.html", "utf8"));
  const shellResponse = () =>
    new Response(SHELL, { status: 200, headers: { "Content-Type": "text/html", "Content-Length": String(SHELL.length) } });
  /** The identity the shell's script would read (the `x-brand` meta), or `null` for none. */
  const painted = async (res: Response): Promise<ShellIdentity | null> => {
    const doc = new DOMParser().parseFromString(await res.text(), "text/html");
    const meta = doc.head.querySelector<HTMLMetaElement>('meta[name="x-brand"]');
    return meta ? (JSON.parse(meta.content) as ShellIdentity) : null;
  };

  afterEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
  });

  test("before any brand is kept the page is passed on as it is (tr-brand paints it)", async () => {
    const c = fakeCaches();
    const res = shellResponse();
    expect(await brandShell(res, c.storage)).toBe(res);
  });

  test("the kept brand's identity, after the charset and ahead of the script, its text escaped", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    const tricky = { ...msg(A), identity: { ...identity(A), name: `"><script>alert(1)</script>&'` } };
    await keepBrand(tricky, c.storage, s.fetchFn, ORIGIN);
    const res = await brandShell(shellResponse(), c.storage);
    expect(res.headers.get("Content-Type")).toBe("text/html");
    expect(res.headers.get("Content-Length")).toBeNull();
    const html = await res.clone().text();
    expect(html.indexOf('<meta charset="UTF-8" />')).toBeLessThan(html.indexOf('name="x-brand"'));
    expect(html.indexOf('name="x-brand"')).toBeLessThan(html.indexOf("<script>"));
    expect(html.match(/<script>/g)).toHaveLength(1);
    expect(await painted(res)).toEqual(tricky.identity);
  });

  test("a stock brand kept paints the stock identity (a stale tr-brand can't paint another)", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN);
    s.set(null);
    await keepBrand(stock, c.storage, s.fetchFn, ORIGIN);
    expect(await painted(await brandShell(shellResponse(), c.storage))).toEqual(STOCK_IDENTITY);
  });

  test("a refused tr-brand write leaves the offline page complete: it paints what the cache holds (Hermes on #2827)", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    const page = (id: ShellIdentity): BrandInfo => ({ ...STOCK_BRAND, ...id, attribution: { based_on: true, upstream: "" } });
    // The device took A on: the worker keeps it, the page remembered it.
    const gA = await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN);
    rememberBrand(page(identity(A)), gA!);
    // The operator saves B. Cache Storage takes B, but localStorage refuses the page's write.
    s.set(B);
    const gB = await keepBrand(msg(B), c.storage, s.fetchFn, ORIGIN);
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("quota", "QuotaExceededError");
    });
    rememberBrand(page(identity(B)), gB!);
    expect(lastKnownBrand()?.hash).toBe(A);
    // Offline, the worker's page paints B, and every file B's identity names is in B's cache.
    s.offline(true);
    const id = await painted(await brandShell(shellResponse(), c.storage));
    expect(id?.hash).toBe(B);
    const named = [id!.urls.icon, id!.urls.manifest, id!.urls.accent].filter((u): u is string => !!u);
    for (const u of named) {
      const res = await serveBrandFile(new Request(new URL(u, ORIGIN)), c.storage, s.fetchFn);
      expect(await res.text(), u).toBe(`${B}:${u.split("/").pop()}`);
    }
    expect(c.names()).toEqual([BRAND_STATE_CACHE, `brand-${B}`].sort());
  });
});

describe("serving a brand file", () => {
  test("the kept copy first; the network for a miss, kept only under the active brand's cache", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    await keepBrand(msg(A, ["mark.svg"]), c.storage, s.fetchFn, ORIGIN);
    const before = s.requests.length;
    const hit = await serveBrandFile(new Request(`${ORIGIN}/brand/${A}/mark.svg`), c.storage, s.fetchFn);
    expect(await hit.text()).toBe(`${A}:mark.svg`);
    expect(s.requests.length).toBe(before);
    // A file the page didn't list: from the network, then kept.
    await serveBrandFile(new Request(`${ORIGIN}/brand/${A}/lockup_dark.svg`), c.storage, s.fetchFn);
    expect(c.files(`brand-${A}`)).toContain(`/brand/${A}/lockup_dark.svg`);
    // An older hash: redirected by the server, passed on, never kept, and no cache is made for it.
    s.set(B);
    const old = await serveBrandFile(new Request(`${ORIGIN}/brand/${B}/mark.svg`), c.storage, s.fetchFn);
    expect(old.status).toBe(200);
    expect(c.names()).not.toContain(`brand-${B}`);
  });

  test("offline: the kept copy answers", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN);
    s.offline(true);
    const res = await serveBrandFile(new Request(`${ORIGIN}/brand/${A}/accent.css`), c.storage, s.fetchFn);
    expect(await res.text()).toBe(`${A}:accent.css`);
  });
});

describe("the notification icon", () => {
  /** A notification surface that records what it was asked to show. */
  const surface = () => {
    const shown: NotificationOptions[] = [];
    return {
      shown,
      reg: {
        async showNotification(_t: string, o?: NotificationOptions) {
          shown.push(o ?? {});
        },
        async getNotifications() {
          return [];
        },
      },
    };
  };

  test("a renamed instance's push wears the brand's icon, read by a fresh handler with no page open", async () => {
    const c = fakeCaches();
    const s = fakeServer(A);
    await keepBrand(msg(A), c.storage, s.fetchFn, ORIGIN);
    // A worker restarted since: nothing in memory, only Cache Storage.
    const { shown, reg } = surface();
    await createPushHandler(reg, "/mission", async () => false, () => activeBrandIcon(c.storage))({ title: "x" });
    expect(shown[0]).toMatchObject({ icon: `/brand/${A}/mark.svg`, badge: `/brand/${A}/mark.svg` });
  });

  test("the stock brand, or a worker not told any brand, keeps the app's icon", async () => {
    const c = fakeCaches();
    const { shown, reg } = surface();
    await createPushHandler(reg, "/mission", async () => false, () => activeBrandIcon(c.storage))({ title: "x" });
    await createPushHandler(reg, "/mission", async () => false)({ title: "y" });
    expect(shown.map((o) => [o.icon, o.badge])).toEqual([
      [STOCK_PUSH_ICON, STOCK_PUSH_ICON],
      [STOCK_PUSH_ICON, STOCK_PUSH_ICON],
    ]);
  });
});
