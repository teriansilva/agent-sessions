/** The connect page reads the visitor's language, never the operator's (#2614 L1).
 *
 *  `connect.html` is a public page: the Home Free sign-in before anything is connected. It follows
 *  the public viewers' rules (`lib/i18n/publicI18n.test.ts`), with one difference this test spells
 *  out: once connected the page mounts the operator's own app over the tunnel, so it wires the
 *  app's request seam (`appMount.ts` → `lib/api.ts`), and the operator's message runtime is in its
 *  static graph. That runtime chooses no language at import (it starts in English); the choosing
 *  code (the provider, the boot, the stored choice) arrives only with the app's own chunk, after
 *  the visitor connected. So this test pins:
 *  - the static graph holds none of the operator's language-choosing modules, and no module in it
 *    outside `lib/i18n/` activates a language;
 *  - the page's own modules take messages only from the viewer runtime and name only public
 *    namespaces, and the page starts its language with `startVisitorLanguage` alone (which reads
 *    only `navigator.languages` and fetches without credentials, `viewer.test.ts`);
 *  - the English the HTML paints first is the catalog's English, so a rewrite never changes it. */
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { STOCK_BRAND } from "../app/brand";
import { namespacesNamedIn } from "../lib/i18n/catalogPlugin";
import PUBLIC_NAMESPACES from "../lib/i18n/publicNamespaces.json";
import { applyPageText } from "./pageText";

const SRC = resolve(__dirname, "..");
const ENTRY = "homefree/connect.main.ts";
const HTML = readFileSync(join(SRC, "..", "connect.html"), "utf8");
/** The catalogs as written (an import would hand over the compiled form). */
const catalog = (lang: string): Record<string, string> =>
  JSON.parse(readFileSync(join(SRC, "locales", lang, "connect.json"), "utf8")) as Record<string, string>;
const en = catalog("en");
const de = catalog("de");

/** The operator's language choice: the provider, the boot, the stored choice, its `useT`, and
 *  the credentialed catalog fetch. */
const CHOOSERS = [
  "lib/i18n/LanguageProvider.tsx",
  "lib/i18n/boot.ts",
  "lib/i18n/languageStore.ts",
  "lib/i18n/useT.ts",
  "lib/i18n/fetchCatalog.ts",
];

/** Static imports only: a dynamic `import()` is the streamed app's chunk, loaded after connecting. */
const SPEC = /(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|import\s*["']([^"']+)["']/g;

function walk(entry: string): string[] {
  const seen = new Set<string>();
  const todo = [join(SRC, entry)];
  while (todo.length) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (/\.(json|svg|css)$/.test(file)) continue;
    for (const m of readFileSync(file, "utf8").matchAll(SPEC)) {
      const spec = m[1] ?? m[2];
      if (!spec?.startsWith(".")) continue;
      const base = resolve(dirname(file), spec.replace(/\?.*$/, ""));
      const hit = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")].find(
        (c) => existsSync(c) && statSync(c).isFile(),
      );
      if (!hit) throw new Error(`unresolved import ${spec} from ${relative(SRC, file)}`);
      todo.push(hit);
    }
  }
  return [...seen].map((f) => relative(SRC, f).split("\\").join("/"));
}

const files = walk(ENTRY);
const code = (f: string) => readFileSync(join(SRC, f), "utf8");
const own = files.filter((f) => f.startsWith("homefree/") && f.endsWith(".ts"));

describe("the connect page's language", () => {
  test("its static graph holds none of the operator's language choice", () => {
    expect(files.filter((f) => CHOOSERS.includes(f))).toEqual([]);
    const activating = files.filter(
      (f) => /\.tsx?$/.test(f) && !f.startsWith("lib/i18n/") && /\b(activateLanguage|keepActiveLanguage|activatePseudoLocale|loadLanguage)\(/.test(code(f)),
    );
    expect(activating).toEqual([]);
    // The walk works: it found the page's own modules and the viewer runtime.
    expect(files).toContain("homefree/connectState.ts");
    expect(files).toContain("lib/i18n/viewer.ts");
  });

  test("its own modules take messages from the viewer runtime only", () => {
    for (const f of own) {
      const i18nImports = [...code(f).matchAll(/(?:from|import)\s*["']([^"']*lib\/i18n\/[^"']+)["']/g)].map((m) => m[1].replace(/^.*lib\/i18n\//, ""));
      // `asIs` (#2614 L1): the marker for text shown as it is in every language, an identity function.
      expect(i18nImports.filter((m) => m !== "viewer" && m !== "said" && m !== "asIs"), f).toEqual([]);
    }
  });

  test("it names only public namespaces", () => {
    const keys = new Map(
      readdirSync(join(SRC, "locales", "en"))
        .filter((f) => f.endsWith(".json"))
        .map((f) => [f.slice(0, -5), Object.keys(JSON.parse(readFileSync(join(SRC, "locales", "en", f), "utf8")))] as const),
    );
    const named = new Set(own.flatMap((f) => namespacesNamedIn(code(f), keys, [])));
    for (const m of HTML.matchAll(/data-i18n(?:-[a-z-]+)?="([a-zA-Z]+)\./g)) named.add(m[1]);
    expect([...named]).toEqual(["connect"]);
    expect(PUBLIC_NAMESPACES).toContain("connect");
  });

  test("it starts the visitor's language and reads no stored one", () => {
    expect(code(ENTRY)).toMatch(/startVisitorLanguage\(\["connect"\], undefined, undefined, \(\) => pageOwnsLanguage\)/);
    // Hermes reviews 10610 / 10619: the page gives the language up at the operator app's first
    // render, inside the render `mount` calls after the relay and the key exchange, so a failure
    // before it keeps the visitor's language; it is set in that one place only.
    const entry = code(ENTRY);
    const handOver = entry.indexOf("pageOwnsLanguage = false");
    expect(handOver).toBeGreaterThan(entry.indexOf("await mount(ws, key, captcha"));
    expect(handOver).toBeLessThan(entry.indexOf("return renderRealApp(rootId)"));
    expect(entry.indexOf("pageOwnsLanguage = false", handOver + 1)).toBe(-1);
    const all = own.map(code).join("\n");
    expect(all).not.toMatch(/readStoredLanguage|resolveLanguage|LANGUAGE_STORAGE_KEY|tr-ui-language|ui_language/);
  });
});

describe("connect.html", () => {
  const doc = new DOMParser().parseFromString(HTML, "text/html");
  const norm = (s: string | null | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
  const product = STOCK_BRAND.name;
  const english = (id: string) => {
    const msg = en[id.replace(/^connect\./, "")];
    if (msg === undefined) throw new Error(`${id} is not in en/connect.json`);
    return msg.replace(/\{product\}/g, product).replace(/<\/?\d+>/g, "");
  };

  test("paints the catalog's English", () => {
    const marked = [...doc.querySelectorAll("[data-i18n]")];
    expect(marked.length).toBeGreaterThan(30);
    for (const el of marked) expect(norm(el.textContent), el.getAttribute("data-i18n")!).toBe(norm(english(el.getAttribute("data-i18n")!)));
    for (const name of ["aria-label", "placeholder", "title"]) {
      for (const el of doc.querySelectorAll(`[data-i18n-${name}]`)) {
        expect(el.getAttribute(name)).toBe(english(el.getAttribute(`data-i18n-${name}`)!));
      }
    }
    // What the script writes later, as the HTML has it before the script runs.
    const written: Record<string, string> = {
      "uplink-label": "connect.uplink.offline",
      status: "connect.status.start",
      "gate-hold-label": "connect.gate.hold",
      "gate-state-label": "connect.gate.hold",
      "session-name": "connect.session.connected",
      "session-status": "connect.session.reload",
    };
    for (const [id, key] of Object.entries(written)) expect(norm(doc.getElementById(id)?.textContent), id).toBe(english(key));
    expect(doc.title).toBe(english("connect.page.title"));
  });

  test("reads German once the catalog lands, keeping its own <b> and <em>", () => {
    const page = doc.cloneNode(true) as Document;
    const german = (id: string) => de[id.replace(/^connect\./, "")].replace(/\{product\}/g, product);
    applyPageText(page.body, german);
    expect(norm(page.querySelector(".connect-kicker")?.textContent)).toBe("Home Free // Blinde Relay-Anmeldung");
    expect(page.querySelector(".connect-kicker b")?.textContent).toBe("// Blinde Relay-Anmeldung");
    expect(page.querySelector(".modal-lede em")?.textContent).toBe("durch");
    expect(page.querySelector("#key")?.getAttribute("placeholder")).toBe("Zugangspasswort");
    expect(page.querySelector("#connect")?.textContent).toBe("Verbinden ▸");
    // The countdown the script updates is the HTML's own element, untouched.
    expect(page.querySelector(".session-clock #countdown")?.textContent).toBe("--:--");
  });
});
