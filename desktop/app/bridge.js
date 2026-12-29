import { createTunnel } from "../../web/src/homefree/tunnel.ts";
if (window === window.top && location.origin === "https://battlelab.localhost") {
  delete Navigator.prototype.serviceWorker;
  const call = (action, data = "") => window.__TAURI_INTERNALS__.invoke("desktop", { action, data });
  const actions = new Set(["login", "enable", "disable", "rotate"]);
  Object.defineProperty(window, "battlelabDesktop", {
    value: Object.freeze({action(name) {return actions.has(name) ? call(name) : Promise.reject();}}),
  });
  let queue = Promise.resolve();
  const tunnel = createTunnel(frame => {
    const data = btoa(String.fromCharCode(...frame));
    queue = queue.then(() => call("frame", data)).catch(() => tunnel.close());
  });
  Object.defineProperty(window, "__battlelabFrame", {
    value: data => tunnel.feed(Uint8Array.from(atob(data), c => c.charCodeAt(0))),
  });
  // The webview hands over a custom-scheme response only once it is complete, so a turn's live
  // progress crosses this channel instead. `wire.rs` (`live_turn`) admits exactly these paths.
  const live = /^\/api\/(?:ask\/conversations|missions)\/[A-Za-z0-9_-]+\/message\/stream$/;
  const nativeFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    if (typeof input === "string" && init?.method === "POST") {
      const u = new URL(input, location.href);
      if (u.origin === location.origin && !u.search && live.test(u.pathname)) {
        return tunnel.liveFetch(u.pathname, init);
      }
    }
    return nativeFetch(input, init);
  };
  const Native = window.WebSocket;
  window.WebSocket = Object.assign(function(url, protocols) {
    const u = new URL(url, location.href);
    if ((u.protocol === "wss:" || u.protocol === "https:") &&
        u.host === location.host && u.pathname.startsWith("/ws/")) {
      return tunnel.wsFactory(u.pathname + u.search);
    }
    return new Native(url, protocols);
  }, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
}
