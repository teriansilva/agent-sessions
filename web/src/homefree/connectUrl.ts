/** Where the address bar goes once the relay connects (#1735).
 *
 *  The public connect page is served under `/connect/`, and the app it mounts routes under the same
 *  base, so a deep path (`/connect/s/<engine>/<id>`, `/connect/mission?m=<id>`) is the route the
 *  operator reloaded on. It is kept, so that after the connect gate the app opens there again.
 *  A box's own `/connect.html` keeps its old behaviour: its app is the local build at `/`.
 *
 *  Only the query keys that are app ROUTE state survive (an allowlist). Nothing else in the query
 *  or the hash is carried into the app's address bar: the shell reads no credential from the URL,
 *  but a stray credential-shaped parameter must never outlive the connect. */

import { type PublicConnect, parsePublicConnect } from "./connectPublic";

/** What this build of the connect page treats as public (#2551 W6, `connectPublic.ts`). A value
 *  that does not parse failed the connect build already; if one reaches the page anyway (another
 *  build that set the variables), nothing is public and no relay is prefilled: never BattleLab's. */
export const PUBLIC_CONNECT: PublicConnect = (() => {
  try {
    return parsePublicConnect(
      import.meta.env.VITE_CONNECT_PUBLIC_RELAY as string | undefined,
      import.meta.env.VITE_CONNECT_PUBLIC_HOSTS as string | undefined,
    );
  } catch {
    return { relay: "", hosts: [] };
  }
})();

/** The public connect page's hosts: BattleLab's own build answers for battlelabos.com, and still
 *  battlelab.superstatus.io (plus its subdomains), which installs before the move printed; a
 *  partner's build answers for exactly the hosts it was built with. On these the page prefills and
 *  locks the public relay and restores a saved session with it. Exact names only: a look-alike such
 *  as `battlelabos.com.example` or `evilbattlelabos.com` is not public. */
export function isPublicConnectHost(
  hostname: string,
  config: PublicConnect = PUBLIC_CONNECT,
): boolean {
  if (config.hosts) return config.hosts.includes(hostname.toLowerCase());
  return (
    hostname === "battlelabos.com" ||
    hostname === "battlelab.superstatus.io" ||
    hostname.endsWith(".battlelab.superstatus.io")
  );
}

/** Query keys that are route state: `m` is the mission (`/mission?m=<id>`). */
export const ROUTE_QUERY_KEYS: readonly string[] = ["m"];

export function connectedUrl(
  loc: { pathname: string; search: string },
  publicDeploy: boolean,
): string {
  const underBase = loc.pathname === "/connect" || loc.pathname.startsWith("/connect/");
  if (!underBase) return publicDeploy ? "/connect/" : "/connect.html";
  const path =
    loc.pathname === "/connect" || loc.pathname === "/connect/index.html"
      ? "/connect/"
      : loc.pathname;
  const from = new URLSearchParams(loc.search);
  const kept = new URLSearchParams();
  for (const key of ROUTE_QUERY_KEYS) {
    const value = from.get(key);
    if (value !== null) kept.set(key, value);
  }
  const query = kept.toString();
  return query ? `${path}?${query}` : path;
}
