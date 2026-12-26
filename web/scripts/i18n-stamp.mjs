#!/usr/bin/env node
/** Records, for each language, which English each NEW translation was made from (#2614):
 *  `src/locales/.meta/<lang>.json` gets the hash of the current English for every key the language
 *  has and the meta file doesn't. A key that already has a hash keeps it, so a translation whose
 *  English changed since stays stale for `i18n:check` until someone re-translates it and removes
 *  its hash (or passes `--restamp <id>…`). Dev-time only. */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LOCALES = new URL("../src/locales/", import.meta.url).pathname;
const restamp = new Set(process.argv.includes("--restamp") ? process.argv.slice(process.argv.indexOf("--restamp") + 1) : []);
const hash = (s) => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 12);

function catalog(lang) {
  const out = {};
  const dir = join(LOCALES, lang);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".json")).sort()) {
    for (const [k, v] of Object.entries(JSON.parse(readFileSync(join(dir, f), "utf8")))) out[`${f.slice(0, -5)}.${k}`] = v;
  }
  return out;
}

const en = catalog("en");
const languages = JSON.parse(readFileSync(join(LOCALES, "languages.json"), "utf8")).map((l) => l.code).filter((c) => c !== "en");
for (const lang of languages) {
  const path = join(LOCALES, ".meta", `${lang}.json`);
  const meta = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { reviewed: false, source: {} };
  const cat = catalog(lang);
  let added = 0;
  const kept = {};
  for (const [id, h] of Object.entries(meta.source)) {
    if (id in cat && id in en) kept[id] = restamp.has(id) ? hash(en[id]) : h;
  }
  for (const id of Object.keys(cat)) {
    if (id in en && !(id in kept)) {
      kept[id] = hash(en[id]);
      added++;
    }
  }
  // Sorted by id, so two branches that stamp different keys touch different lines and merge
  // cleanly; appended at the end, every pair of branches conflicted on the last lines.
  const source = Object.fromEntries(Object.keys(kept).sort().map((id) => [id, kept[id]]));
  writeFileSync(path, JSON.stringify({ ...meta, source }, null, 2) + "\n");
  console.log(`${lang}: ${added} stamped, ${Object.keys(source).length} recorded`);
}
