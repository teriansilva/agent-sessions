/** `npm run i18n:check` (#2614 L0): the shipped catalogs against every rule in `catalogCheck.ts`.
 *  Runs in web-ci's unit run too. Warnings (keys nothing names) are printed, not failed. */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import languages from "../../locales/languages.json";
import { checkCatalogs, idsInSource, type Catalogs, type Meta } from "./catalogCheck";

const SRC = resolve(process.cwd(), "src");
const LOCALES = join(SRC, "locales");

function catalog(lang: string): Record<string, string> {
  const dir = join(LOCALES, lang);
  if (!existsSync(dir)) return {};
  const out: Record<string, string> = {};
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const ns = f.slice(0, -5);
    for (const [k, v] of Object.entries(JSON.parse(readFileSync(join(dir, f), "utf8")) as Record<string, string>)) {
      out[`${ns}.${k}`] = v;
    }
  }
  return out;
}

function used(): Set<string> {
  const ids = new Set<string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) {
        for (const id of idsInSource(readFileSync(full, "utf8"))) ids.add(id);
      }
    }
  };
  walk(SRC);
  return ids;
}

// It reads every catalog and every source file: seconds locally, longer on a loaded runner, where
// Vitest's 5 s default cut it short.
test("the shipped catalogs hold to every rule", { timeout: 60_000 }, async () => {
  const shipped = languages.map((l) => l.code);
  const catalogs: Catalogs = Object.fromEntries(shipped.map((l) => [l, catalog(l)]));
  const meta: Record<string, Meta> = Object.fromEntries(
    shipped.map((l) => {
      const p = join(LOCALES, ".meta", `${l}.json`);
      return [l, existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as Meta) : {}];
    }),
  );
  const { errors, warnings } = await checkCatalogs(catalogs, shipped, meta, used());
  for (const w of warnings) console.warn(`i18n:check warning: ${w}`);
  expect(errors).toEqual([]);
});
