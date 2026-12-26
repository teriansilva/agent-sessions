import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { inlineScripts, SHELL_HTML, shellFromIndex } from "./pwaShell";

// vitest runs with cwd = web/.
const INDEX = readFileSync("index.html", "utf8");
/** The emitted page's tail as the build writes it: the bundle's tags, then VitePWA's manifest link. */
const BUILT = INDEX.replace(
  "</head>",
  '    <script type="module" crossorigin src="/assets/main-x.js"></script>\n    <link rel="stylesheet" crossorigin href="/assets/main-x.css">\n  <link rel="manifest" href="/manifest.webmanifest"></head>',
);

describe("the service worker's copy of the page (#2551 W1)", () => {
  test("names no product: an empty title, no link-preview tags, no icon links", () => {
    const shell = shellFromIndex(BUILT);
    expect(shell).not.toMatch(/BattleLab/);
    expect(shell).toContain("<title></title>");
    const tags = shell.replace(/<script>[\s\S]*?<\/script>/, "");
    expect(tags).not.toMatch(/og:|twitter:|rel="icon"|apple-touch-icon|og-image/);
    // Everything else stays: the bundle, its styles and the manifest link.
    expect(shell).toContain('src="/assets/main-x.js"');
    expect(shell).toContain('href="/assets/main-x.css"');
    expect(shell).toContain('<link rel="manifest" href="/manifest.webmanifest">');
  });

  test("keeps index.html's inline script byte for byte (one CSP hash), last in the head", () => {
    const shell = shellFromIndex(BUILT);
    expect(inlineScripts(shell)).toEqual(inlineScripts(BUILT));
    expect(inlineScripts(shell)).toHaveLength(1);
    const head = shell.slice(0, shell.indexOf("</head>"));
    // After the app's stylesheets, so the brand sheet it adds comes after them.
    expect(head.lastIndexOf("<script>")).toBeGreaterThan(head.lastIndexOf('<link rel="stylesheet"'));
    expect(head.lastIndexOf("<script>")).toBeGreaterThan(head.lastIndexOf('<link rel="manifest"'));
  });

  test("index.html itself still names BattleLab as built (the network page, crawlers)", () => {
    expect(INDEX).toContain("<title>BattleLab</title>");
    expect(INDEX).toContain('property="og:title"');
  });

  test("a page without the shape it relies on fails the build", () => {
    expect(() => shellFromIndex(BUILT.replace(/<title>[^<]*<\/title>/, ""))).toThrow(/one <title>/);
    expect(() => shellFromIndex(BUILT.replace("</head>", "<title>x</title></head>"))).toThrow(/one <title>/);
    expect(() => shellFromIndex(BUILT.replace("<script>", "<script data-x>"))).toThrow(/inline script/);
  });

  test("is the page the worker binds its navigations to, and index.html is not precached", () => {
    const sw = readFileSync("src/sw.ts", "utf8");
    expect(sw).toMatch(/createHandlerBoundToURL\(SHELL_HTML\)/);
    expect(sw).toMatch(/new NavigationRoute\(\(options\) => shellHandler\(options\)\.then\(\(res\) => brandShell\(res, self\.caches\)\)/);
    expect(SHELL_HTML).toBe("shell.html");
    const cfg = readFileSync("vite.config.ts", "utf8");
    expect(cfg).toMatch(/globIgnores: \[[^\]]*"index\.html"\]/);
  });
});

/** The inline script, run as the browser runs it in the shell (title empty) or a network page. */
describe("the shell's first paint from the last brand this device saw", () => {
  const script = inlineScripts(INDEX)[0];
  const run = () => new Function(script)();
  const NORTHWIND = {
    name: "Northwind Ops",
    urls: {
      icon: "/brand/abc123/mark.png",
      manifest: "/brand/abc123/manifest.webmanifest",
      accent: "/brand/abc123/accent.css",
    },
  };

  beforeEach(() => {
    document.head.innerHTML = '<title></title><link rel="manifest" href="/manifest.webmanifest">';
    localStorage.clear();
  });
  afterEach(() => localStorage.clear());

  const links = () =>
    [...document.head.querySelectorAll("link")].map((l) => [l.rel, l.getAttribute("href"), l.getAttribute("blocking")]);

  test("paints the title, icon, manifest and accent sheet of the brand it last took on", () => {
    localStorage.setItem("tr-brand", JSON.stringify(NORTHWIND));
    run();
    expect(document.title).toBe("Northwind Ops");
    expect(links()).toEqual([
      ["manifest", "/brand/abc123/manifest.webmanifest", null],
      ["icon", "/brand/abc123/mark.png", null],
      ["apple-touch-icon", "/brand/abc123/mark.png", null],
      ["stylesheet", "/brand/abc123/accent.css", "render"],
    ]);
    expect(document.head.querySelector("link[data-brand-accent]")).not.toBeNull();
  });

  test("the stock brand gets the stock icons; an SVG mark no apple-touch icon", () => {
    localStorage.setItem(
      "tr-brand",
      JSON.stringify({ name: "BattleLab", urls: { icon: "/favicon.svg", manifest: "/manifest.webmanifest", accent: null } }),
    );
    run();
    expect(document.title).toBe("BattleLab");
    expect(links()).toEqual([
      ["manifest", "/manifest.webmanifest", null],
      ["icon", "/favicon.svg", null],
      ["apple-touch-icon", "/apple-touch-icon.png", null],
    ]);
    document.head.innerHTML = "<title></title>";
    localStorage.setItem("tr-brand", JSON.stringify({ ...NORTHWIND, urls: { ...NORTHWIND.urls, icon: "/brand/abc123/icon.svg" } }));
    run();
    expect(links().map((l) => l[0])).toEqual(["icon", "stylesheet"]);
  });

  test("the brand the worker keeps (its x-brand meta) wins over tr-brand (#2826, Hermes on #2827)", () => {
    // tr-brand still names A: the page couldn't write B (storage full), or an older tab's late
    // answer put A back. The worker keeps B's files, and paints its copy as B.
    const kept = { ...NORTHWIND, name: "Contoso Deck", urls: { icon: "/brand/bbb/mark.svg", manifest: "/brand/bbb/manifest.webmanifest", accent: null } };
    const meta = document.createElement("meta");
    meta.name = "x-brand";
    meta.content = JSON.stringify(kept);
    document.head.prepend(meta);
    localStorage.setItem("tr-brand", JSON.stringify(NORTHWIND));
    run();
    expect(document.title).toBe("Contoso Deck");
    expect(links()).toEqual([
      ["manifest", "/brand/bbb/manifest.webmanifest", null],
      ["icon", "/brand/bbb/mark.svg", null],
    ]);
    // Storage that throws on read: the worker's meta still paints.
    document.head.innerHTML = '<title></title><link rel="manifest" href="/manifest.webmanifest">';
    document.head.prepend(meta);
    const getItem = Storage.prototype.getItem;
    Storage.prototype.getItem = () => {
      throw new DOMException("denied", "SecurityError");
    };
    try {
      run();
    } finally {
      Storage.prototype.getItem = getItem;
    }
    expect(document.title).toBe("Contoso Deck");
  });

  test("a network page (it has a title) is left as the server wrote it", () => {
    document.head.innerHTML = "<title>Northwind Ops</title>";
    localStorage.setItem("tr-brand", JSON.stringify({ ...NORTHWIND, name: "Someone else" }));
    run();
    expect(document.title).toBe("Northwind Ops");
    expect(links()).toEqual([]);
  });

  test("nothing remembered, or something odd: the title stays empty and nothing is linked", () => {
    run();
    expect(document.title).toBe("");
    for (const odd of [
      "not json",
      JSON.stringify({ name: 7, urls: {} }),
      JSON.stringify({ name: "X", urls: { icon: "//evil.example/x.png", accent: "https://evil.example/a.css" } }),
      JSON.stringify({ name: "X", urls: { icon: "javascript:alert(1)", accent: "/a.css?<x>" } }),
    ]) {
      document.head.innerHTML = "<title></title>";
      localStorage.setItem("tr-brand", odd);
      run();
      expect(links(), odd).toEqual([]);
    }
  });
});
