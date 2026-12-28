import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, test } from "vitest";

/** The public viewer bundle (#1404 P4) carries none of the operator app.
 *
 *  `share.html` is what an unauthenticated visitor runs. It must not contain the operator's API
 *  client (`lib/api.ts`: the admin CSRF token, every operator route, the login bounce), the app
 *  shell, or anything that registers the service worker. This walks every local import reachable
 *  from the viewer's entry — TS/TSX and CSS `@import`/`composes` — and holds it to an allowlist,
 *  so a convenience import of an operator module fails here instead of shipping. */

const SRC = resolve(__dirname, "..");
const ENTRY = join(SRC, "share", "main.tsx");

/** The only local modules outside `src/share/` the viewer may use: pure formatting, the agent-text
 *  renderer (React elements only, no fetch), and the design tokens / base rules. */
const ALLOWED_OUTSIDE = new Set([
  // The visitor's language (#2614 L1): the viewers' own runtime, the shared `t`, the English
  // registry the build's catalog imports fill, the shipped-language list and the public catalog
  // fetch (no credentials). Never the operator's runtime or its language state
  // (`publicI18n.test.ts`).
  "lib/i18n/viewer.ts",
  "lib/i18n/useViewerT.ts",
  "lib/i18n/translate.ts",
  // Dates and numbers in the visitor's language (#2614 L2): `Intl` and Lingui's instance only.
  "lib/i18n/format.ts",
  "lib/i18n/englishRegistry.ts",
  "lib/i18n/languages.ts",
  "lib/i18n/publicNamespaces.json",
  "lib/i18n/rich.tsx",
  "lib/i18n/said.ts",
  // The marker for text shown as it is in every language (#2614 L1): an identity function.
  "lib/i18n/asIs.ts",
  "locales/languages.json",
  "index.css",
  "tokens.css",
  // The NIGHTJAR design system (#1531), pulled in by index.css and the entry: fonts, the motion
  // rules and the primitives' CSS, plus the framework-free motion mode (localStorage + matchMedia
  // only, no network). None of them reaches the operator's API or the app shell.
  "theme/fonts.css",
  "theme/motion.css",
  "theme/motion.ts",
  "components/hud/nightjar.css",
  // The page theme (#1596: the device's stored choice, else its colour scheme — localStorage and
  // matchMedia only) and two markup-only primitives: the atmosphere and the loader.
  "theme/applyTheme.ts",
  "theme/themes.ts",
  "components/hud/Atmosphere.tsx",
  "components/hud/Loader.tsx",
  // The one button sheet (docs/design.md §6) the viewer's buttons compose: CSS only, no script.
  "components/ui/actionButton.module.css",
  // The brand kit's logo (#1590): an image component and the kit's static SVG files. No script
  // beyond rendering an <img>, no network of its own.
  // The disc beside a message (#1931): markup + a pure name → colour/initial helper, no network.
  "components/chat/Avatar.tsx",
  "components/chat/Avatar.module.css",
  "lib/who.ts",
  // A sent message's symbol (#2866): markup and a pure state mapper, no network.
  "components/chat/Receipt.tsx",
  "components/chat/Receipt.module.css",
  "components/chat/receipt.ts",
  "components/chat/ReadBy.tsx",
  "components/chat/ReadBy.module.css",
  "components/chat/useSeen.ts",
  // The header of every public page (#2068): markup, a sessionStorage flag, and the one
  // battlelabos.com constant (links.ts holds URL constants and pure builders only, no fetch).
  "components/public/PublicBar.tsx",
  "components/public/PublicBar.module.css",
  "lib/links.ts",
  // The product's identity (#2551 W1): read from the page the server rendered (a meta tag),
  // React context and localStorage only, no network.
  "app/brand.ts",
  "components/brand/Brand.tsx",
  "components/brand/Brand.module.css",
  "brand/mark-amber.svg",
  "brand/mark-dark.svg",
  "brand/wordmark-on-dark.svg",
  "brand/wordmark-on-light.svg",
  "brand/logo-horizontal-on-dark.svg",
  "brand/logo-horizontal-on-light.svg",
  "brand/logo-horizontal-notag-on-dark.svg",
  "brand/logo-horizontal-notag-on-light.svg",
  "lib/shareFormat.ts",
  // The composer's sent-message ring (#2518): localStorage only, no imports, no network.
  "lib/sentHistory.ts",
  "components/structured/Markdown.tsx",
  "components/structured/Markdown.module.css",
  // Markdown's own rules and its code block, split out so a live reply shares them (#1727).
  "components/structured/markdownTree.tsx",
  "components/structured/CodeBlock.tsx",
  // A link's call (#2518 P3): the operator's call client and audio, reused. The client talks
  // through the deps it is given (the viewer gives it `/api/public/*` and its one socket), the
  // audio is the browser's microphone and speaker; neither imports a route, a client or the app.
  "components/call/callClient.ts",
  "components/call/callAudio.ts",
  "components/call/captureWorklet.js",
  "components/call/audioDevices.ts",
  "components/call/noiseGate.ts",
  "components/call/pcm.ts",
  "components/call/playbackClock.ts",
  "components/call/playbackMarkers.ts",
  "types/voice.ts",
  "types/hq.ts",
]);

/** The viewer's ONE socket: a link's call, opened here and only here, at `/api/public/voice`. */
const SOCKET_MODULE = "share/usePublicCall.ts";

const SPEC = /(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|import\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
const CSS_SPEC = /@import\s+["']([^"']+)["']|composes:[^;]*from\s+["']([^"']+)["']/g;

function resolveLocal(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null; // a package (react, react-markdown, lucide-react…)
  const base = resolve(dirname(from), spec.replace(/\?.*$/, "")); // `./x.js?url` is the file x.js
  for (const cand of [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")]) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand;
  }
  throw new Error(`unresolved import ${spec} from ${relative(SRC, from)}`);
}

/** The packages the viewer may pull in: React, the Markdown renderer and its GFM plugin, icons.
 *  Never `virtual:pwa-register` or anything else that registers a worker or reaches the app. */
const ALLOWED_PACKAGES = new Set([
  // The message runtime (#2614 L1): Lingui's core and React provider, and the build's map of the
  // public namespaces' catalogs (`catalogPlugin.ts`), never the operator's `virtual:i18n-catalogs`.
  "@lingui/core",
  "@lingui/react",
  "virtual:i18n-public-catalogs",
  "react",
  "react-dom/client",
  "react-markdown",
  "remark-gfm",
  "lucide-react",
  // vitest-only imports in test files are never walked: the walk starts at main.tsx
]);
const packages = new Set<string>();

function walk(): Set<string> {
  const seen = new Set<string>();
  const todo = [ENTRY];
  while (todo.length) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const text = readFileSync(file, "utf8");
    const re = file.endsWith(".css") ? CSS_SPEC : SPEC;
    for (const m of text.matchAll(re)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec) continue;
      const next = resolveLocal(file, spec);
      if (next) todo.push(next);
      else packages.add(spec);
    }
  }
  return seen;
}

describe("the share viewer bundle", () => {
  const reached = [...walk()].map((f) => relative(SRC, f).split("\\").join("/"));

  test("reaches only its own modules and the allowlisted pure ones", () => {
    const outside = reached.filter((f) => !f.startsWith("share/") && !ALLOWED_OUTSIDE.has(f));
    expect(outside).toEqual([]);
  });

  test("pulls in only the allowlisted packages", () => {
    expect([...packages].filter((p) => !ALLOWED_PACKAGES.has(p))).toEqual([]);
  });

  test("never reaches the operator's API client or the service worker", () => {
    expect(reached).not.toContain("lib/api.ts");
    expect(reached.some((f) => /sw|swUpdate|pwa/i.test(f))).toBe(false);
    // The walk itself works: it found the viewer and the renderer it shares with the app.
    expect(reached).toContain("share/publicApi.ts");
    expect(reached).toContain("components/structured/Markdown.tsx");
  });

  test("talks only to /api/public", () => {
    const viewer = reached.filter((f) => /\.tsx?$/.test(f));
    const strip = (f: string) =>
      readFileSync(join(SRC, f), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "") // comments may NAME a route; code may not call one
        .replace(/^\s*\/\/.*$/gm, "");
    const paths = viewer.flatMap((f) =>
      [...strip(f).matchAll(/["'`](\/api\/[^"'`$?]*)/g)].map((m) => m[1]),
    );
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((p) => p !== "/api/public" && !p.startsWith("/api/public/"))).toEqual([]);
    // No other way out: no beacon, operator page or socket path, and no socket but the call's.
    const code = viewer.map(strip).join("\n");
    expect(code).not.toMatch(/sendBeacon|["'`]\/(ws|login|logout|link)\b/);
    // One socket (#2518 P3): a link's call, in its own module, at the public call path.
    expect(viewer.filter((f) => /new WebSocket/.test(strip(f)))).toEqual([SOCKET_MODULE]);
    expect(strip(SOCKET_MODULE)).toMatch(/PUBLIC_CALL_SOCKET/);
    expect(readFileSync(join(SRC, "share/publicApi.ts"), "utf8")).toMatch(
      /PUBLIC_CALL_SOCKET = "\/api\/public\/voice"/,
    );
  });
});
