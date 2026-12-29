import type { Page, Request } from "@playwright/test";

/** A page load that survives another job changing the runner's network (#2926).
 *
 *  Chromium fails every request still waiting for a connection with `net::ERR_NETWORK_CHANGED`
 *  when ANY interface on the host gains or loses an address (`AddressTrackerLinux` →
 *  `TransportClientSocketPool::OnIPAddressChanged` → `FlushWithError`), even when the request
 *  goes to 127.0.0.1. On the shared CI host every container a parallel job starts or stops adds or
 *  removes a veth with an IPv6 link-local address, and every `docker network create/rm` adds or
 *  removes a bridge address, so a page load that queues past Chromium's 6 connections per host
 *  loses those requests and shows "Failed to fetch" or "We couldn't load this part of the app".
 *  Chromium 148 has no switch that turns this off (the one field, `ignore_ip_address_changes`, is
 *  set only for network-bound sessions), and the runner cannot give the browser a network
 *  namespace of its own (unprivileged user namespaces are refused there).
 *
 *  So a load in which a request failed with exactly that error is loaded again, even when
 *  `ready` holds: the page can show what the test waits for and still lack a read it needs (its
 *  `/api/config` and with it the CSRF token, say). Nothing else causes a reload: any other
 *  failure, an HTTP error or an `ERR_ABORTED` included, is the test's own and is thrown as it
 *  came. After the last reload a load is taken as it is. `load` must be a navigation that can be
 *  repeated (a `goto` or a `reload`); `ready(timeout)` waits for what the test needs and throws
 *  when it doesn't come within `timeout`. */
export const NETWORK_CHANGED = "net::ERR_NETWORK_CHANGED";

/** How long `ready` is asked to wait in one go: a change is noticed this soon. */
const SLICE_MS = 5_000;
/** How long the network stays unchanged before the page is loaded again: one container start is
 *  a burst of changes (its address, then the same address once checked). */
const SETTLE_MS = 1_500;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function loadDespiteNetworkChange(
  page: Page,
  load: () => Promise<unknown>,
  ready: (timeout: number) => Promise<unknown>,
  { timeout = 45_000, reloads = 4 }: { timeout?: number; reloads?: number } = {},
): Promise<void> {
  let changed: boolean;
  let lastChange = 0;
  const watch = (r: Request) => {
    if (r.failure()?.errorText !== NETWORK_CHANGED) return;
    changed = true;
    lastChange = Date.now();
  };
  page.on("requestfailed", watch);
  try {
    for (let attempt = 0; ; attempt++) {
      if (attempt > 0) while (Date.now() - lastChange < SETTLE_MS) await sleep(SETTLE_MS);
      changed = false;
      const again = attempt < reloads;
      try {
        await load();
      } catch (e) {
        // The navigation itself can be the request a change failed.
        if (again && String(e).includes(NETWORK_CHANGED)) continue;
        throw e;
      }
      const deadline = Date.now() + timeout;
      for (;;) {
        const slice = Math.max(1, Math.min(SLICE_MS, deadline - Date.now()));
        const asked = Date.now();
        try {
          await ready(slice);
        } catch (e) {
          if (again && changed) break;
          // Out of time, or a failure that is not a wait running out.
          if (Date.now() >= deadline || Date.now() - asked < slice - 100) throw e;
          continue;
        }
        if (again && changed) break;
        return;
      }
    }
  } finally {
    page.off("requestfailed", watch);
  }
}
