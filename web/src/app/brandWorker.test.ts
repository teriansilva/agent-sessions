import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { lastKnownBrand, rememberBrand, STOCK_BRAND, type BrandInfo } from "./brand";
import { shellIdentity } from "../swBrand";
import {
  adoptBrand,
  BRAND_RELOAD_KEY,
  brandMessage,
  reloadForBrand,
  resetInteraction,
  shellIdentityOf,
  tellWorker,
  watchInteraction,
} from "./brandWorker";

const custom = (hash: string, name = "Northwind Ops"): BrandInfo => ({
  ...STOCK_BRAND,
  name,
  short_name: name,
  attribution: { based_on: true, upstream: "BattleLab" },
  hash,
  urls: {
    icon: `/brand/${hash}/mark.svg`,
    lockup_dark: `/brand/${hash}/lockup_dark.svg`,
    lockup_light: null,
    og: `/brand/${hash}/og.png`,
    manifest: `/brand/${hash}/manifest.webmanifest`,
    accent: `/brand/${hash}/accent.css`,
  },
});
const A = custom("aaaaaaaaaaaaaaaa");
const B = custom("bbbbbbbbbbbbbbbb", "Contoso Deck");
const STOCK = { ...STOCK_BRAND, hash: "5555555555555555" };

/** A page's `navigator` with a controlling worker that answers `ack` (or never, for `undefined`),
 *  under generation `gen` (counting up from 1 per brand kept, as `keepBrand` does). */
function workerNav(ack: (hash: string) => string | null | undefined = (h) => h, gen?: (hash: string) => number) {
  const said: unknown[] = [];
  let kept = 0;
  const nav = {
    serviceWorker: {
      controller: {
        postMessage(msg: { hash: string }, ports: MessagePort[]) {
          said.push(msg);
          const reply = ack(msg.hash);
          const g = gen ? gen(msg.hash) : ++kept;
          if (reply !== undefined) setTimeout(() => ports[0].postMessage({ ready: reply, gen: g }), 0);
        },
      },
      addEventListener() {},
    },
  } as unknown as Navigator;
  return { nav, said };
}

beforeEach(() => {
  localStorage.clear();
  resetInteraction();
});
afterEach(() => vi.useRealTimers());

describe("what the worker is told", () => {
  test("a custom brand's own files (never the link-preview image), its icon, its identity", () => {
    expect(brandMessage(A)).toEqual({
      type: "battlelab-brand",
      hash: A.hash,
      icon: `/brand/${A.hash}/mark.svg`,
      files: [`/brand/${A.hash}/mark.svg`, `/brand/${A.hash}/lockup_dark.svg`, `/brand/${A.hash}/manifest.webmanifest`, `/brand/${A.hash}/accent.css`],
      identity: shellIdentityOf(A),
    });
    // What the server's x-brand meta carries: never the upstream's name or the switches.
    expect(shellIdentityOf({ ...A, edition: "whitelabel", managed: true, colors: { dark: { accent: "#2ec4b6" } } })).toEqual({
      name: A.name,
      short_name: A.short_name,
      tagline: A.tagline,
      links: A.links,
      attribution: { based_on: true },
      urls: A.urls,
      hash: A.hash,
    });
    expect(shellIdentity(shellIdentityOf(A), A.hash)).toEqual(shellIdentityOf(A));
  });

  test("the stock brand: nothing to keep, no icon", () => {
    expect(brandMessage(STOCK)).toEqual({
      type: "battlelab-brand",
      hash: STOCK.hash,
      icon: null,
      files: [],
      identity: shellIdentityOf(STOCK),
    });
  });

  test("the worker's answer: ready for this hash with its generation, failed otherwise or after the wait, none without a worker", async () => {
    expect(await tellWorker(A, workerNav(undefined, () => 7).nav)).toEqual({ ack: "ready", gen: 7 });
    expect(await tellWorker(A, workerNav(() => null).nav)).toEqual({ ack: "failed" });
    expect(await tellWorker(A, workerNav(() => B.hash).nav)).toEqual({ ack: "failed" });
    expect(await tellWorker(A, workerNav(() => undefined).nav, 20)).toEqual({ ack: "failed" });
    expect(await tellWorker(A, {} as Navigator)).toEqual({ ack: "none" });
  });
});

describe("one reload per brand", () => {
  test("stores the marker and the brand, then says reload; never twice for one hash", () => {
    expect(reloadForBrand(A.hash, B)).toBe(true);
    expect(localStorage.getItem(BRAND_RELOAD_KEY)).toBe(B.hash);
    expect(lastKnownBrand()?.hash).toBe(B.hash);
    expect(reloadForBrand(A.hash, B)).toBe(false);
  });

  test("no reload for the brand the page was painted as, or a page painted as nothing in particular", () => {
    expect(reloadForBrand(B.hash, B)).toBe(false);
    expect(reloadForBrand(null, B)).toBe(false);
  });

  test("no reload when the marker can't be stored (it could loop)", () => {
    const refused = {
      getItem: () => null,
      setItem: () => {
        throw new DOMException("quota", "QuotaExceededError");
      },
    } as unknown as Storage;
    expect(reloadForBrand(A.hash, B, undefined, refused)).toBe(false);
    const forgetful = { getItem: () => null, setItem: () => undefined } as unknown as Storage;
    expect(reloadForBrand(A.hash, B, undefined, forgetful)).toBe(false);
  });

  test("no reload for a brand the worker has already moved on from", () => {
    rememberBrand(B, 5);
    expect(reloadForBrand(B.hash, A, 4)).toBe(false);
    expect(lastKnownBrand()?.hash).toBe(B.hash);
  });
});

describe("adopting the server's brand", () => {
  test("the first answer, a new brand, the worker kept it, nothing touched yet: one reload", async () => {
    rememberBrand(A);
    const reload = vi.fn();
    expect(await adoptBrand(B, { first: true, bootHash: A.hash, reload, nav: workerNav().nav })).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
    expect(lastKnownBrand()?.hash).toBe(B.hash);
  });

  test("the worker couldn't keep it: no reload, and the device stays on the brand it holds whole", async () => {
    rememberBrand(A);
    const reload = vi.fn();
    expect(await adoptBrand(B, { first: true, bootHash: A.hash, reload, nav: workerNav(() => null).nav })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(lastKnownBrand()?.hash).toBe(A.hash);
  });

  test("the operator pressed a key before (or while) the worker kept it: applied in place, no reload", async () => {
    watchInteraction(window);
    rememberBrand(A);
    const reload = vi.fn();
    const pending = adoptBrand(B, { first: true, bootHash: A.hash, reload, nav: workerNav().nav });
    // Typing while the worker is still filling its cache.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "a" }));
    expect(await pending).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(lastKnownBrand()?.hash).toBe(B.hash);
  });

  test("a later answer (another tab saved) is applied in place", async () => {
    rememberBrand(A);
    const reload = vi.fn();
    expect(await adoptBrand(B, { first: false, bootHash: A.hash, reload, nav: workerNav().nav })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(lastKnownBrand()?.hash).toBe(B.hash);
  });

  test("no worker (a plain tab): the brand is remembered at once, no reload", async () => {
    rememberBrand(A);
    const reload = vi.fn();
    expect(await adoptBrand(B, { first: true, bootHash: A.hash, reload, nav: {} as Navigator })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(lastKnownBrand()?.hash).toBe(B.hash);
  });

  test("another tab's late answer for an older brand never overwrites the newer one (#2826, Hermes on #2827)", async () => {
    // The worker kept A (generation 1), then B (generation 2) for another tab, which wrote B.
    rememberBrand(B, 2);
    // This tab's answer for A arrives only now: it must neither write A nor reload.
    const reload = vi.fn();
    const late = workerNav(undefined, () => 1);
    expect(await adoptBrand(A, { first: true, bootHash: B.hash, reload, nav: late.nav })).toBe(false);
    expect(reload).not.toHaveBeenCalled();
    expect(lastKnownBrand()?.hash).toBe(B.hash);
    // A newer generation (the worker took A on again later) is written.
    rememberBrand(A, 3);
    expect(lastKnownBrand()?.hash).toBe(A.hash);
    // The server's own answer without a worker is written as is.
    rememberBrand(B);
    expect(lastKnownBrand()?.hash).toBe(B.hash);
  });

  test("an answer overtaken by a newer one while the worker worked is dropped", async () => {
    const slow = workerNav();
    const first = adoptBrand(A, { first: true, bootHash: null, nav: slow.nav });
    const second = adoptBrand(B, { first: false, bootHash: null, nav: slow.nav });
    await Promise.all([first, second]);
    expect(lastKnownBrand()?.hash).toBe(B.hash);
  });
});
