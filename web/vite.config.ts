import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/** The public share viewer (#1404) is not the app: VitePWA links the app manifest into EVERY html
 *  entry, which would offer a visitor "Install BattleLab" (the operator's app, whose
 *  `handle_links` would then capture public links). Drop it from share.html, and from the public
 *  artifact viewer (#2068), artifact.html, and its signed-in twin, artifact-own.html. */
function shareViewerWithoutManifest(): Plugin {
  return {
    name: "share-viewer-without-manifest",
    enforce: "post",
    // On the emitted file, after every other plugin has written to it (VitePWA adds the link in
    // its own late hooks).
    generateBundle(_options, bundle) {
      for (const name of ["share.html", "artifact.html", "artifact-own.html"]) {
        const page = bundle[name];
        if (page && page.type === "asset" && typeof page.source === "string") {
          page.source = page.source.replace(/\s*<link rel="manifest"[^>]*>/g, "");
        }
      }
    },
  };
}
/** The service worker's brand-neutral copy of the app's page (#2551 W1, `src/pwaShell.ts`): made
 *  from the emitted `index.html` after every other plugin wrote to it (VitePWA's manifest link
 *  included), and precached in its place. */
function brandNeutralShell(): Plugin {
  return {
    name: "brand-neutral-shell",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const index = bundle["index.html"];
      if (!index || index.type !== "asset" || typeof index.source !== "string") return;
      this.emitFile({ type: "asset", fileName: SHELL_HTML, source: shellFromIndex(index.source) });
    },
  };
}
import { VitePWA } from "vite-plugin-pwa";
import { existsSync, readFileSync } from "node:fs";
import { SHELL_HTML, shellFromIndex } from "./src/pwaShell";
import {
  isLazyOnlyChunk,
  LAZY_CHUNK_DIR,
  lazyOnlyPackages,
  type Lockfile,
} from "./src/pwaLazyChunks";
import {
  CATALOG_PATH,
  checkCatalogBudget,
  compileCatalog,
  i18nCatalogs,
  isServerNamespace,
  LANGUAGE_CHUNK_DIR,
  type CatalogSize,
} from "./src/lib/i18n/catalogPlugin";
import { gzipSync } from "node:zlib";
import { readdirSync } from "node:fs";

// #2114: packages only a lazy feature (Mermaid) needs. Their chunks are written under
// LAZY_CHUNK_DIR, which the precache ignores (src/pwaLazyChunks.ts says why).
/** #2114: fails the BUILD if a lazy-only package's code lands in a precached chunk, or if the
 *  service worker's manifest names anything under LAZY_CHUNK_DIR. Checked on the built output (the
 *  real chunk graph and the real sw.js), because a config that only looks right is how the whole of
 *  Mermaid would silently ride along in every install. */
function lazyChunksStayOutOfPrecache(): Plugin {
  let outDir = "dist";
  return {
    name: "lazy-chunks-stay-out-of-precache",
    apply: "build",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    generateBundle(_options, bundle) {
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== "chunk") continue;
        const lazyCode = chunk.moduleIds.some((id) => id.replace(/\\/g, "/").includes("/node_modules/mermaid/"));
        if (lazyCode && !chunk.fileName.startsWith(`${LAZY_CHUNK_DIR}/`)) {
          this.error(`${chunk.fileName} holds Mermaid code but is outside ${LAZY_CHUNK_DIR}/, so it would be precached`);
        }
      }
    },
    closeBundle: {
      order: "post",
      sequential: true,
      handler() {
        const sw = new URL(`./${outDir}/sw.js`, import.meta.url);
        if (!existsSync(sw)) return;
        const text = readFileSync(sw, "utf8");
        if (text.includes(`${LAZY_CHUNK_DIR}/`)) {
          throw new Error(`sw.js precaches ${LAZY_CHUNK_DIR}/ — the globIgnores entry is not applied`);
        }
      },
    },
  };
}

/** #2614 L0: a language other than English stays out of the install. Fails the BUILD if one of its
 *  catalogs is bundled into a chunk (it would be precached, and a failed import can't be retried)
 *  or if sw.js precaches anything under LANGUAGE_CHUNK_DIR, and holds every catalog to its gzip
 *  budget (`CATALOG_BUDGET`), printing the sizes. */
function languageChunksStayLazy(): Plugin {
  let outDir = "dist";
  return {
    name: "language-chunks-stay-lazy",
    apply: "build",
    configResolved(config) {
      outDir = config.build.outDir;
    },
    generateBundle(_options, bundle) {
      const sizes: CatalogSize[] = [];
      // The English the app's entry loads before its first paint: the catalogs in the chunks it
      // imports statically (`englishRegistry.ts` puts each namespace beside the code naming it).
      const chunks = new Map(Object.values(bundle).flatMap((f) => (f.type === "chunk" ? [[f.fileName, f] as const] : [])));
      const entry = [...chunks.values()].find((c) => c.isEntry && /\/web\/index\.html$/.test(c.facadeModuleId?.replace(/\\/g, "/") ?? ""));
      const englishEntry = new Set<string>();
      const walk = (name: string, seenChunks = new Set<string>()) => {
        const c = chunks.get(name);
        if (!c || seenChunks.has(name)) return;
        seenChunks.add(name);
        for (const id of c.moduleIds) {
          const hit = CATALOG_PATH.exec(id.replace(/\\/g, "/").split("?")[0]);
          if (hit?.[1] === "en") englishEntry.add(hit[2]);
        }
        for (const next of c.imports) walk(next, seenChunks);
      };
      if (entry) walk(entry.fileName);
      else this.error("i18n catalog budget (#2614): the app entry (index.html) is not in the bundle");
      for (const file of Object.values(bundle)) {
        if (file.type === "chunk") {
          const ids = file.moduleIds.map((id) => id.replace(/\\/g, "/").split("?")[0]);
          const m = ids.map((id) => CATALOG_PATH.exec(id)).find((hit) => hit && hit[1] !== "en");
          if (m) this.error(`${file.fileName} bundles the ${m[1]} catalog ${m[2]}: load it through virtual:i18n-catalogs`);
          const server = ids.map((id) => CATALOG_PATH.exec(id)).find((hit) => hit && isServerNamespace(hit[2]));
          if (server) this.error(`${file.fileName} bundles the server catalog ${server[1]}/${server[2]}: only the server renders it`);
          continue;
        }
        const m = new RegExp(`^${LANGUAGE_CHUNK_DIR}/([^/]+)/(.+)-[0-9a-f]{10}\\.json$`).exec(file.fileName);
        // The server's namespaces never ship (#2614 comment 171286): the server renders them.
        if (m && isServerNamespace(m[2])) this.error(`${file.fileName}: the server namespace ${m[2]} is in the browser build`);
        if (m && m[1] !== "en") sizes.push({ lang: m[1], ns: m[2], gzip: gzipSync(file.source, { level: 9 }).length });
      }
      // Every English namespace, measured as it ships; the entry's share is checked on its own.
      const en = new URL("./src/locales/en/", import.meta.url);
      for (const name of readdirSync(en).filter((n) => n.endsWith(".json") && !isServerNamespace(n.slice(0, -5)))) {
        const compiled = compileCatalog(JSON.parse(readFileSync(new URL(name, en), "utf8")), name);
        sizes.push({ lang: "en", ns: name.slice(0, -5), gzip: gzipSync(JSON.stringify(compiled), { level: 9 }).length });
      }
      const { report, errors } = checkCatalogBudget(sizes, undefined, undefined, englishEntry);
      for (const line of report) console.log(`i18n catalogs: ${line}`);
      if (errors.length) this.error(`i18n catalog budget (#2614):\n${errors.join("\n")}`);
    },
    closeBundle: {
      order: "post",
      sequential: true,
      handler() {
        const sw = new URL(`./${outDir}/sw.js`, import.meta.url);
        if (!existsSync(sw)) return;
        // The manifest's entries, not the worker's code: its cache route names the folder. A
        // manifest this can't read fails too, so a format change can't make the check vacuous.
        const text = readFileSync(sw, "utf8");
        if (!text.includes(`"url":"${SHELL_HTML}"`)) throw new Error(`sw.js: no precache manifest entry for ${SHELL_HTML} found`);
        // The network page names the product; only the brand-neutral shell is kept (#2551 W1).
        if (text.includes(`"url":"index.html"`)) throw new Error("sw.js precaches index.html — the globIgnores entry is not applied");
        if (text.includes(`"url":"${LANGUAGE_CHUNK_DIR}/`)) {
          throw new Error(`sw.js precaches ${LANGUAGE_CHUNK_DIR}/ — the globIgnores entry is not applied`);
        }
      },
    },
  };
}

const LAZY_ONLY = lazyOnlyPackages(
  JSON.parse(readFileSync(new URL("./package-lock.json", import.meta.url), "utf8")) as Lockfile,
);

// https://vite.dev/config/
export default defineConfig({
  // Absolute base so /assets/* resolve correctly under deep client routes
  // (e.g. /s/claude/<uuid>) when FastAPI serves index.html as the SPA fallback.
  base: "/",
  // Release version stamped into the bundle (#661). install.sh's build_web() sets
  // AGENT_SESSIONS_VERSION from the just-installed package, so EVERY release changes dist
  // content → new SW precache revisions → the cached PWA shell refreshes even for
  // server-only releases. Unstamped (dev/CI) builds get "dev", which disables the
  // footer's version-mismatch prompt.
  define: {
    __APP_VERSION__: JSON.stringify(process.env.AGENT_SESSIONS_VERSION || "dev"),
  },
  preview: {
    // The connect-page E2E maps battlelab.superstatus.io to the local preview server so the
    // public-host credential behavior is exercised in a real browser.
    allowedHosts: ["battlelab.superstatus.io"],
  },
  // A modern cssTarget so esbuild keeps `backdrop-filter` as authored. With the default
  // cssTarget (which includes old Safari) esbuild collapses a dual `backdrop-filter` +
  // `-webkit-backdrop-filter` declaration to the `-webkit-` form ONLY and DROPS the standard
  // property — so the frost didn't render where the unprefixed property is needed and DevTools
  // flagged the prefixed-only rule. These targets all support unprefixed `backdrop-filter`, so
  // the standard property survives; the redundant hand-written `-webkit-backdrop-filter`
  // declarations were removed from the CSS (the `@supports` feature tests stay).
  build: {
    outDir: "dist",
    cssTarget: ["chrome111", "firefox128", "safari18", "edge111"],
    // Multi-entry: the SPA (index.html) + the standalone Home Free connect page
    // (connect.html). connect.html is NOT linked from the app — a dark page for
    // reaching a box through the blind relay. share.html is the public share viewer (#1404),
    // which the server answers at /p/<token> and /p/: its own small bundle, none of the
    // operator app's code.
    rollupOptions: {
      input: {
        main: "index.html",
        connect: "connect.html",
        share: "share.html",
        // A reply link (#1956), served at /r/<id>: one sealed reply, opened in the page.
        reply: "reply.html",
        // A publicly shared artifact (#2068), served at /artifacts/p/<id>/: the BattleLab header
        // above the artifact, framed in a sandbox from ~/.
        artifact: "artifact.html",
        // The signed-in operator's own artifact view, served at /artifacts/o/<view token>/: the same
        // page plus Share in its header. Its own entry, so no visitor's bundle holds operator code.
        artifactOwn: "artifact-own.html",
      },
      output: {
        chunkFileNames: (chunk) =>
          isLazyOnlyChunk(chunk.moduleIds, LAZY_ONLY)
            ? `${LAZY_CHUNK_DIR}/[name]-[hash].js`
            : "assets/[name]-[hash].js",
      },
    },
  },
  plugins: [
    // The UI catalogs ship compiled (#2614): the message compiler stays at build time.
    i18nCatalogs(),
    react(),
    VitePWA({
      registerType: "autoUpdate",
      // injectManifest, not generateSW (#726 Phase 3): Web Push needs a `push` listener, and
      // generateSW offers no seam to add one. The hand-written worker in src/sw.ts reproduces
      // the previous behaviour exactly — precache the shell, navigation-fallback to
      // it (shell.html since #2551 W1), deny that fallback for every server-rendered route. The denylist moved to
      // src/sw-denylist.ts so the SW and its test share one source of truth; dropping an entry
      // there is silent at build AND runtime, and shows up only as someone locked out.
      strategies: "injectManifest",
      srcDir: "src",
      filename: "sw.ts",
      // Registration is explicit (initSWUpdates() in main.tsx via virtual:pwa-register) so a
      // long-lived tab re-checks sw.js hourly + on foreground (#661) — don't ALSO inject the
      // one-shot registerSW.js script.
      injectRegister: null,
      // Precache the built static shell ONLY. Live data + the terminal stay
      // network-only: the SPA navigation fallback explicitly excludes the API,
      // websocket, terminal, auth, and upload paths so they're never served stale
      // from cache (per #64 PWA rule). No runtimeCaching entries for them on purpose.
      injectManifest: {
        // No webm/mp4/jpg: the HQ contact loops and posters (#1525) are never precached, so only the
        // chosen contact's loop loads, on first open (src/components/hq/contacts.test.ts pins it).
        globPatterns: ["**/*.{js,css,html,svg,png,woff2}"],
        // #2114: Mermaid's chunks load on first use, never at install (src/pwaLazyChunks.ts).
        // #2614: a language's catalogs neither; the worker caches the active one on first use.
        // #2551 W1: `index.html` names the product; the worker keeps the brand-neutral `shell.html`.
        globIgnores: [`${LAZY_CHUNK_DIR}/**`, `${LANGUAGE_CHUNK_DIR}/**`, "index.html"],
        // The app chunk (`assets/App-*.js`) carries English, which is eager (#2614): each
        // extracted screen moves its English into it. It was 2.07 MB before L1, near the default
        // 2 MiB limit, past which the worker silently doesn't precache it. English as a whole is
        // capped at 150 kB gzip by the build (`CATALOG_BUDGET.englishEntry`), which is what bounds
        // this file's growth from extraction.
        maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
      },
      manifest: {
        name: "BattleLab",
        short_name: "BattleLab",
        description: "BattleLab — a self-hosted command deck for your AI-coding agents.",
        theme_color: "#0d0e10",
        background_color: "#0d0e10",
        display: "standalone",
        start_url: "./hq", // #2850: `HOME_PATH`. An older install keeps `/dashboard`, which still works
        // Link capture (#1232): the installed app owns its whole origin, and a link into it
        // focuses the open window and is delivered through `window.launchQueue` (handled by
        // `EntryLinks`) instead of opening a browser tab or a second app window. `focus-existing`,
        // not `navigate-existing`: the latter RELOADS the window onto the URL — losing whatever is
        // unsaved in it — where this routes in-app. Chromium honours both fields; other browsers
        // ignore them and fall back to the tab hand-off.
        id: "/",
        scope: "/",
        launch_handler: { client_mode: ["focus-existing", "auto"] },
        handle_links: "preferred",
        icons: [
          { src: "favicon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
          { src: "icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
          { src: "icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
          {
            src: "icon-maskable-512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
    }),
    shareViewerWithoutManifest(),
    brandNeutralShell(),
    lazyChunksStayOutOfPrecache(),
    languageChunksStayLazy(),
  ],
});
