/** A renamed product for tests (#2551 W1): no docs, its own support link, files under /brand/. */
import type { BrandInfo } from "../app/brand";

export const ACME: BrandInfo = {
  name: "Acme Ops",
  short_name: "Acme",
  tagline: "Ship it",
  links: { site: "https://acme.example/", docs: "", support: "https://acme.example/help", source: "https://acme.example/src" },
  attribution: { based_on: true, upstream: "BattleLab" },
  urls: {
    icon: "/brand/abcd1234/icon.svg",
    lockup_dark: null,
    lockup_light: null,
    og: null,
    manifest: "/brand/abcd1234/manifest.webmanifest",
  },
  hash: "abcd1234",
};
