/** The product's identity in the SPA (#2551 W1): the stock brand is BattleLab as built, a custom one
 *  comes only from the server (config or the page's `x-brand` meta), shape-checked, own paths only. */
import { afterEach, beforeEach, expect, test } from "vitest";

import {
  applyBrandHead,
  brandFromPage,
  docsUrl,
  hostOf,
  isBattleLab,
  isCustom,
  lastKnownBrand,
  parseBrand,
  rememberBrand,
  STOCK_BRAND,
} from "./brand";
import { ACME } from "../test/brandFixture";


beforeEach(() => localStorage.clear());
afterEach(() => {
  document.head.querySelectorAll('meta[name="x-brand"], link[rel="manifest"]').forEach((e) => e.remove());
});

test("the stock brand is BattleLab, not custom; a renamed one is both custom and not BattleLab", () => {
  expect(isCustom(STOCK_BRAND)).toBe(false);
  expect(isBattleLab(STOCK_BRAND)).toBe(true);
  expect(isCustom(ACME)).toBe(true);
  expect(isBattleLab(ACME)).toBe(false);
});

test("parseBrand accepts the server's shape and refuses odd or foreign ones", () => {
  expect(parseBrand(ACME)).toEqual(ACME);
  expect(parseBrand(STOCK_BRAND)).toEqual(STOCK_BRAND);
  expect(parseBrand(null)).toBeNull();
  expect(parseBrand({ ...ACME, name: 1 })).toBeNull();
  expect(parseBrand({ ...ACME, links: { site: "" } })).toBeNull();
  expect(parseBrand({ ...ACME, attribution: { based_on: "yes", upstream: "BattleLab" } })).toBeNull();
  // A stored path is the app's own, never another origin's.
  expect(parseBrand({ ...ACME, urls: { ...ACME.urls, icon: "https://evil.example/i.svg" } })).toBeNull();
  expect(parseBrand({ ...ACME, urls: { ...ACME.urls, icon: "//evil.example/i.svg" } })).toBeNull();
  expect(parseBrand({ ...ACME, urls: { ...ACME.urls, og: "javascript:alert(1)" } })).toBeNull();
});

test("the last brand round-trips through localStorage; a tampered one is ignored", () => {
  expect(lastKnownBrand()).toBeNull();
  rememberBrand(ACME);
  expect(lastKnownBrand()).toEqual(ACME);
  localStorage.setItem("tr-brand", "{not json");
  expect(lastKnownBrand()).toBeNull();
  localStorage.setItem("tr-brand", JSON.stringify({ ...ACME, urls: { ...ACME.urls, manifest: "https://x/" } }));
  expect(lastKnownBrand()).toBeNull();
});

test("docs links: under the brand's docs, none when it has none", () => {
  expect(docsUrl(STOCK_BRAND, "guide/memory")).toBe("https://docs.battlelabos.com/guide/memory");
  expect(docsUrl(ACME, "guide/memory")).toBeNull();
  expect(hostOf("https://docs.example.com/x")).toBe("docs.example.com");
  expect(hostOf("")).toBe("");
  expect(hostOf("not a url")).toBe("");
});

test("brandFromPage reads the server's meta, shape-checked; none means null", () => {
  expect(brandFromPage()).toBeNull();
  const meta = document.createElement("meta");
  meta.name = "x-brand";
  meta.content = JSON.stringify(ACME);
  document.head.append(meta);
  expect(brandFromPage()).toEqual(ACME);
  meta.content = JSON.stringify({ ...ACME, urls: { ...ACME.urls, icon: "https://evil.example/" } });
  expect(brandFromPage()).toBeNull();
  meta.content = "{";
  expect(brandFromPage()).toBeNull();
});

test("applyBrandHead renames the shell's title and manifest, never a route's own title", () => {
  const link = document.createElement("link");
  link.rel = "manifest";
  link.href = "/manifest.webmanifest";
  document.head.append(link);
  document.title = "BattleLab";
  applyBrandHead(ACME);
  expect(document.title).toBe("Acme Ops");
  expect(link.getAttribute("href")).toBe("/brand/abcd1234/manifest.webmanifest");
  // A pop-out's own title stays the pop-out's.
  document.title = "my-session · Acme Ops";
  applyBrandHead(ACME);
  expect(document.title).toBe("my-session · Acme Ops");
  // Back to stock: the name this put there is replaced.
  document.title = "Acme Ops";
  applyBrandHead(STOCK_BRAND);
  expect(document.title).toBe("BattleLab");
  expect(link.getAttribute("href")).toBe("/manifest.webmanifest");
});
