import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, resolve } from "node:path";

/** The landing vhost's `/connect/` rules, emulated by a loopback server over the public connect
 *  build (#1735): `try_files $uri $uri/ /connect/index.html` for pages, `=404` for
 *  `/connect/assets/`. Shared by the specs that drive the app through the real relay from there. */
const DIST = resolve(process.cwd(), "dist-connect");
const TYPES: Record<string, string> = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".jpg": "image/jpeg", ".webm": "video/webm", ".mp4": "video/mp4",
  ".json": "application/json", ".woff2": "font/woff2", ".webmanifest": "application/manifest+json",
};

/** The landing vhost's `/connect/` locations, served from `dist-connect` (index = connect.html) by
 *  a real loopback server — a routed (fulfilled) page counts as a public origin to Chromium's
 *  local-network checks and could not reach the loopback relay. */
export function vhost(): Promise<{ origin: string; close: () => Promise<void> }> {
  // Built here, every run: the spec grades exactly the bundle it serves, never a stale one.
  execFileSync("npm", ["run", "build:connect"], { stdio: "pipe" });
  if (!existsSync(join(DIST, "connect.html"))) throw new Error("build:connect produced no connect.html");
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    const send = (status: number, file: string | null) => {
      if (file === null) return void res.writeHead(status).end("not found");
      res.writeHead(status, { "content-type": TYPES[extname(file)] ?? "application/octet-stream" });
      res.end(readFileSync(file));
    };
    if (path === "/connect") return void res.writeHead(301, { location: "/connect/" }).end();
    if (!path.startsWith("/connect/")) return send(404, null);
    const rel = normalize(decodeURIComponent(path.slice("/connect/".length)));
    const file = rel && rel !== "." && !rel.startsWith("..") ? join(DIST, rel) : "";
    if (file && existsSync(file) && statSync(file).isFile()) return send(200, file);
    // `location /connect/assets/ { try_files $uri =404; }`
    if (path.startsWith("/connect/assets/")) return send(404, null);
    // `location /connect/ { try_files $uri $uri/ /connect/index.html; }`
    return send(200, join(DIST, "connect.html"));
  });
  return new Promise((ok) =>
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      ok({ origin: `http://127.0.0.1:${port}`, close: () => new Promise((done) => server.close(() => done())) });
    }),
  );
}
