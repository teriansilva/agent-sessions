/** The public viewers read the visitor's language, never the operator's (#2614 L1).
 *
 *  `share.html`, `reply.html` and `artifact.html` run for someone with no BattleLab account. Each
 *  bundle test (`shareBundle`, `replyBundle`, `artifactBundle`) holds its import graph to an
 *  allowlist; this one pins the language side of it for all three:
 *  - none of them reaches the operator's message runtime or language state (the runtime, the
 *    provider, the boot, the store, `useT`, the operator's catalog map or English map);
 *  - every catalog id their code names is in a public namespace (`publicNamespaces.json`), so a
 *    viewer never pulls an operator namespace's text in, and the build's public map serves all of
 *    them;
 *  - the language comes from `startVisitorLanguage` alone, which reads only `navigator.languages`
 *    (`viewer.test.ts`), and no viewer module calls the operator's stored-language readers. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, test } from "vitest";
import { namespacesNamedIn } from "./catalogPlugin";
import PUBLIC_NAMESPACES from "./publicNamespaces.json";

const SRC = resolve(__dirname, "../..");
const ENTRIES = { share: "share/main.tsx", reply: "reply/main.tsx", artifact: "artifact/main.tsx" } as const;

/** The operator's language machinery: reaching any of these is reaching the operator's choice. */
const OPERATOR_I18N = [
  "lib/i18n/runtime.ts",
  "lib/i18n/LanguageProvider.tsx",
  "lib/i18n/boot.ts",
  "lib/i18n/languageStore.ts",
  "lib/i18n/useT.ts",
  "lib/i18n/fetchCatalog.ts",
  "lib/i18n/coreNamespaces.ts",
];
const OPERATOR_VIRTUAL = ["virtual:i18n-catalogs", "virtual:i18n-english"];

const SPEC = /(?:import|export)\s[^'"]*?from\s*["']([^"']+)["']|import\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;
const CSS_SPEC = /@import\s+["']([^"']+)["']|composes:[^;]*from\s+["']([^"']+)["']/g;

function walk(entry: string): { files: string[]; packages: string[] } {
  const seen = new Set<string>();
  const packages = new Set<string>();
  const todo = [join(SRC, entry)];
  while (todo.length) {
    const file = todo.pop()!;
    if (seen.has(file)) continue;
    seen.add(file);
    if (file.endsWith(".json") || file.endsWith(".svg")) continue;
    const text = readFileSync(file, "utf8");
    for (const m of text.matchAll(file.endsWith(".css") ? CSS_SPEC : SPEC)) {
      const spec = m[1] ?? m[2] ?? m[3];
      if (!spec) continue;
      if (!spec.startsWith(".")) {
        packages.add(spec);
        continue;
      }
      const base = resolve(dirname(file), spec.replace(/\?.*$/, ""));
      const hit = [base, `${base}.ts`, `${base}.tsx`, join(base, "index.ts"), join(base, "index.tsx")].find(
        (c) => existsSync(c) && statSync(c).isFile(),
      );
      if (!hit) throw new Error(`unresolved import ${spec} from ${relative(SRC, file)}`);
      todo.push(hit);
    }
  }
  return { files: [...seen].map((f) => relative(SRC, f).split("\\").join("/")), packages: [...packages] };
}

const LOCALES = join(SRC, "locales", "en");
const KEYS = new Map(
  readdirSync(LOCALES)
    .filter((f) => f.endsWith(".json"))
    .map((f) => [f.slice(0, -5), Object.keys(JSON.parse(readFileSync(join(LOCALES, f), "utf8")))] as const),
);

describe.each(Object.entries(ENTRIES))("the %s viewer", (_name, entry) => {
  const { files, packages } = walk(entry);
  const code = files.filter((f) => /\.tsx?$/.test(f) && !f.startsWith("lib/i18n/"));

  test("never reaches the operator's language machinery", () => {
    expect(files.filter((f) => OPERATOR_I18N.includes(f))).toEqual([]);
    expect(packages.filter((p) => OPERATOR_VIRTUAL.includes(p))).toEqual([]);
    // The walk works: it found the viewers' own runtime.
    expect(files).toContain("lib/i18n/viewer.ts");
    expect(packages).toContain("virtual:i18n-public-catalogs");
  });

  test("names only public namespaces", () => {
    const named = new Set(code.flatMap((f) => namespacesNamedIn(readFileSync(join(SRC, f), "utf8"), KEYS, [])));
    expect([...named].filter((ns) => !PUBLIC_NAMESPACES.includes(ns))).toEqual([]);
    expect(named.size).toBeGreaterThan(0);
  });

  test("takes its language from the visitor's browser only", () => {
    const entryCode = readFileSync(join(SRC, entry), "utf8");
    expect(entryCode).toMatch(/startVisitorLanguage\(/);
    const all = code.map((f) => readFileSync(join(SRC, f), "utf8")).join("\n");
    expect(all).not.toMatch(/readStoredLanguage|resolveLanguage|LANGUAGE_STORAGE_KEY|tr-ui-language|ui_language/);
  });
});

test("the public namespaces exist in English and German", () => {
  for (const ns of PUBLIC_NAMESPACES) {
    expect(KEYS.has(ns), ns).toBe(true);
    expect(existsSync(join(SRC, "locales", "de", `${ns}.json`)), ns).toBe(true);
  }
});
