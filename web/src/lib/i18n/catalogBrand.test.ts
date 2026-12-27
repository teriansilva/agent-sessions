/** The product's name in the English catalogs (#2551 W1, W6): a message that means the product
 *  says `{product}`, so a renamed instance shows its own name. "BattleLab" stays only where it
 *  names something that is BattleLab's whatever the brand: a protocol header, and BattleLab's own
 *  services. A service message renders the generic words when the brand runs that service itself
 *  (`own_endpoints`, `serviceOf`), and BattleLab's name otherwise: a renamed instance without its
 *  own endpoint has the feature off (`brand.endpoint()` raises `ServiceOff`), so the copy is not
 *  shown there. The SPA ratchet for literals is `app/brandLiterals.test.ts`. */
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

import { serviceOf, STOCK_BRAND, type BrandInfo } from "../../app/brand";
import { relayNote } from "../webhooks";
import { activateLanguage, resetI18nForTests, t } from "./runtime";

const LOCALES = resolve(__dirname, "../../locales");

/** Relay copy (`{relay, select, own {…} other {…}}`): BattleLab's relay by name, else the brand's. */
const RELAY = [
  "artifacts.sharing.uncertain",
  "artifacts.shareDialog.relayCopy",
  "artifacts.shareOptions.relayWhy",
  "errors.artifacts.relayNoOptions",
  "errorsShares.relay.artifactsUnavailable",
  "errorsShares.relay.generic",
  "errorsShares.relay.noRelay",
  "webhooks.relayNote",
];

/** The keys that may say "BattleLab", and why. */
const NAMED: Record<string, string> = {
  "actions.webhook.onceBody": "the X-BattleLab-Signature header: a protocol name, the same for every brand",
  // Shown only while reports go to BattleLab's own collector: a brand that names its own gets
  // `onboarding.analytics.whereProvider` / `settings.analytics.whereHost` instead.
  "onboarding.analytics.whereBody": "BattleLab's own analytics server",
  "settings.analytics.whereTeam": "BattleLab's own analytics server",
  ...Object.fromEntries(RELAY.map((k) => [k, "BattleLab's own relay, in the select's `other` branch"])),
};

function catalog(lang: string): Record<string, string> {
  const out: Record<string, string> = {};
  const dir = join(LOCALES, lang);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    for (const [k, v] of Object.entries(JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, string>)) {
      out[`${f.slice(0, -5)}.${k}`] = v;
    }
  }
  return out;
}

const en = catalog("en");

test('no English message says "BattleLab" outside the named-service keys: say {product}', () => {
  const named = Object.entries(en)
    .filter(([k, v]) => v.includes("BattleLab") && !Object.prototype.hasOwnProperty.call(NAMED, k.replace(/_neutral$/, "")))
    .map(([k]) => k);
  expect(named).toEqual([]);
});

test("every named key still exists and still names BattleLab (the list stays short)", () => {
  for (const k of Object.keys(NAMED)) {
    expect(en[k], k).toBeDefined();
    expect(en[k], k).toContain("BattleLab");
  }
});

test("relay copy names BattleLab's relay only in the branch for BattleLab's own service", () => {
  for (const lang of ["en", "de"]) {
    const cat = catalog(lang);
    for (const k of RELAY) {
      const own = /\{relay, select, own \{([^{}]*)\} other \{([^{}]*)\}\}/.exec(cat[k] ?? "");
      expect(own, `${lang} ${k}`).not.toBeNull();
      expect(own![1], `${lang} ${k}`).not.toContain("BattleLab");
      expect(own![2], `${lang} ${k}`).toContain("BattleLab");
    }
  }
});

test("a brand with its own relay reads the generic words; BattleLab's reads BattleLab's", async () => {
  resetI18nForTests();
  await activateLanguage("en");
  const own: BrandInfo = { ...STOCK_BRAND, name: "Northwind Ops", own_endpoints: { relay: true, analytics: false } };
  expect(serviceOf(STOCK_BRAND, "relay")).toBe("battlelab");
  expect(serviceOf({ ...STOCK_BRAND, own_endpoints: undefined }, "relay")).toBe("battlelab");
  expect(serviceOf(own, "relay")).toBe("own");
  expect(serviceOf(own, "analytics")).toBe("battlelab");

  expect(relayNote()).toMatch(/^Through the BattleLab relay: it forwards/);
  expect(relayNote(serviceOf(own, "relay"))).toMatch(/^Through the relay: it forwards/);
  expect(t("artifacts.sharing.uncertain", { relay: "battlelab" })).toMatch(/^A public copy may be on the BattleLab relay:/);
  expect(t("artifacts.sharing.uncertain", { relay: "own" })).toMatch(/^A public copy may be on the relay:/);
  for (const k of RELAY.filter((k) => !k.startsWith("errors."))) {
    expect(t(k, { relay: "own" }), k).not.toContain("BattleLab");
  }
  // A message that means the product names the brand.
  expect(t("onboarding.security.desktopTitle", { product: "Northwind Ops" })).toBe("Northwind Ops runs under your Windows account");
  expect(t("onboarding.security.desktopTitle", { product: STOCK_BRAND.name })).toBe("BattleLab runs under your Windows account");
});
