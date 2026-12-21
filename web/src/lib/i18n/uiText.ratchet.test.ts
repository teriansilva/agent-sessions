/** The English-literal ratchet (#2614): copy a screen shows that no catalog holds yet, counted per
 *  area (`uiText.ts` says what counts). It reads English in every language, so the L1 extraction
 *  PRs move it into catalogs, area by area, until every count is zero. A count may only go down;
 *  when it does, lower `uiText.baseline.json` to the printed value in the same PR, so the gain
 *  can't be spent again. A new screen's copy goes into a catalog from the start. */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { expect, test } from "vitest";
import baseline from "./uiText.baseline.json";
import { countUiText, uiTextArea } from "./uiText";

const SRC = resolve(process.cwd(), "src");
/** Not product copy: the i18n tooling itself, test helpers, and the release notes, which stay
 *  English (#2614 Out of scope). */
const EXEMPT_DIRS = ["lib/i18n/", "test/", "whatsnew/"];

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return sources(full);
    return /\.(ts|tsx)$/.test(name) && !/\.(test|spec)\.tsx?$/.test(name) && !name.endsWith(".d.ts") ? [full] : [];
  });
}

function count(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const f of sources(SRC)) {
    const rel = relative(SRC, f).replace(/\\/g, "/");
    if (EXEMPT_DIRS.some((d) => rel.startsWith(d))) continue;
    const n = countUiText(rel, readFileSync(f, "utf8"));
    if (n) out[uiTextArea(rel)] = (out[uiTextArea(rel)] ?? 0) + n;
  }
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

const now = count();
const base = baseline as Record<string, number>;

test("no area shows more English copy outside the catalogs", () => {
  const grown = Object.entries(now).filter(([area, n]) => n > (base[area] ?? 0));
  expect(grown, `put the copy in a catalog (src/locales/en/…) and read it with t(); counts now ${JSON.stringify(grown)}`).toEqual([]);
});

test("the baseline is tight: a count that went down is lowered in the same PR", () => {
  expect(base, "set src/lib/i18n/uiText.baseline.json to this").toEqual(now);
});

test("the ratchet is not vacuous: it counts copy and spares code", () => {
  const texts: string[] = [];
  const n = countUiText(
    "x.tsx",
    `import x from "Some Module";
     type K = "Not Copy";
     // A comment, Never counted
     const a = { label: "Sessions", id: "Sessions", Title: 1 };
     if (e.key === "Escape") setError("Couldn't save the file.");
     switch (k) { case "Running": break; }
     console.log("Debug Line");
     document.querySelector("Some Selector");
     export const C = () => (
       <p className={on ? "Active" : ""} title="Open the file" data-x="Not Copy" aria-label={\`Close \${name}\`}>
         Your files {busy ? "Saving…" : "Save"} {t("files.title")} <Trans id="files.Intro" />
       </p>
     );`,
    texts,
  );
  expect(texts).toEqual(["Sessions", "Couldn't save the file.", "Open the file", "Close", "Your files", "Saving…", "Save"]);
  expect(n).toBe(7);
  expect(uiTextArea("components/hq/HqPane.tsx")).toBe("components/hq");
  expect(uiTextArea("routes/Settings.tsx")).toBe("routes/Settings");
  expect(uiTextArea("routes/projects/ProjectsIndex.tsx")).toBe("routes/projects");
  expect(uiTextArea("lib/api.ts")).toBe("lib");
});
