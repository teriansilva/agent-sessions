/** Which public relay the hosted connect page prefills, and on which hosts (#2551 W6).
 *
 *  The connect page is a static page each deployment builds and hosts itself (`npm run
 *  build:connect`), so a partner names its own relay and hosts at build time:
 *  `VITE_CONNECT_PUBLIC_RELAY=https://relay.northwind.example` and
 *  `VITE_CONNECT_PUBLIC_HOSTS=connect.northwind.example`. Set together or not at all; with neither
 *  set, the build is BattleLab's own page. A partner's build never names a BattleLab host, and its
 *  hosts replace BattleLab's, never add to them. `vite.config.connect.ts` runs this on the build's
 *  environment, so a bad value fails the build rather than shipping. Pure: no `import.meta` here,
 *  so the build config can import it. */
import { asIs } from "../lib/i18n/asIs";

export const BATTLELAB_RELAY = "https://relay.battlelab.superstatus.io";

export interface PublicConnect {
  /** The relay prefilled and locked on a public host. */
  relay: string;
  /** The public hosts, exact names. `null`: BattleLab's own (battlelabos.com and the older
   *  battlelab.superstatus.io with its subdomains). */
  hosts: readonly string[] | null;
}

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** A BattleLab-run name: the two public domains and anything under them. */
export function isBattleLabHost(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return ["battlelabos.com", "superstatus.io"].some((d) => h === d || h.endsWith(`.${d}`));
}

export function parsePublicConnect(relay?: string, hosts?: string): PublicConnect {
  const r = (relay ?? "").trim();
  const h = (hosts ?? "").trim();
  if (!r && !h) return { relay: BATTLELAB_RELAY, hosts: null };
  if (!r || !h) {
    throw new Error("set VITE_CONNECT_PUBLIC_RELAY and VITE_CONNECT_PUBLIC_HOSTS together");
  }
  let url: URL;
  try {
    url = new URL(r);
  } catch {
    throw new Error(asIs("VITE_CONNECT_PUBLIC_RELAY must be an https:// URL"));
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error(asIs("VITE_CONNECT_PUBLIC_RELAY must be an https:// URL"));
  }
  if (isBattleLabHost(url.hostname)) {
    throw new Error(asIs("VITE_CONNECT_PUBLIC_RELAY names a stock-edition service; name your own relay"));
  }
  const list = h.split(/[\s,]+/).filter(Boolean).map((x) => x.toLowerCase());
  for (const host of list) {
    if (!HOST.test(host)) throw new Error(asIs(`VITE_CONNECT_PUBLIC_HOSTS: ${host} is not a host name`));
    if (isBattleLabHost(host)) {
      throw new Error(asIs(`VITE_CONNECT_PUBLIC_HOSTS: ${host} is a stock-edition host; name your own`));
    }
  }
  return { relay: url.origin + url.pathname.replace(/\/$/, ""), hosts: list };
}
