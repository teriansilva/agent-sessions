/** `i18n:check` (#2614 L0): the rules every shipped catalog holds to, as a pure function over
 *  source catalogs so it is tested on fixtures and run on the real ones
 *  (`catalogs.check.test.ts`, part of web-ci's unit run and `npm run i18n:check`).
 *
 *  Messages are compared as LOGICAL messages (a key without its `_neutral` suffix):
 *  - every logical message in English exists in every shipped language;
 *  - a translation is stale when the English it was made from changed (`.meta/<lang>.json`
 *    records a hash of that English per key);
 *  - every message is in the subset, and a plural has exactly its language's categories
 *    (`Intl.PluralRules(<lang>)`), never "the same as English";
 *  - a key English gives a neutral variant has one in every language;
 *  - a translation uses the same placeholders, and the same markup tags (`<0>…</0>`, see
 *    `rich.tsx`), as its English message;
 *  - a key the code names exists in English; a key nothing names is a warning. */
import { parse, type Token } from "@messageformat/parser";
import { checkMessage } from "./messageSubset";
import { NEUTRAL_SUFFIX } from "./runtime";

export type Catalogs = Record<string, Record<string, string>>; // lang → id → message
export interface Meta {
  reviewed?: boolean;
  /** id → hash of the English message the translation was made from. */
  source?: Record<string, string>;
}

export async function englishHash(message: string): Promise<string> {
  const bytes = new TextEncoder().encode(message);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function placeholders(message: string): string[] {
  const names = new Set<string>();
  const walk = (ts: Token[]) => {
    for (const t of ts) {
      if (t.type === "argument" || t.type === "function") names.add(t.arg);
      if (t.type === "plural" || t.type === "select" || t.type === "selectordinal") {
        names.add(t.arg);
        for (const c of t.cases) walk(c.tokens);
      }
    }
  };
  try {
    walk(parse(message, { cardinal: [], ordinal: [] }));
  } catch {
    /* the subset check reports it */
  }
  return [...names].sort();
}

/** The markup tags a message uses (`<0>`, `</0>`), sorted: what `rich()` renders as elements. */
export function richTags(message: string): string[] {
  return [...message.matchAll(/<\/?(\d+)>/g)].map((m) => m[0]).sort();
}

const logical = (id: string) => (id.endsWith(NEUTRAL_SUFFIX) ? id.slice(0, -NEUTRAL_SUFFIX.length) : id);

export interface CheckResult {
  errors: string[];
  warnings: string[];
}

export async function checkCatalogs(
  catalogs: Catalogs,
  shipped: readonly string[],
  meta: Record<string, Meta> = {},
  usedIds: ReadonlySet<string> | null = null,
): Promise<CheckResult> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const en = catalogs.en ?? {};
  for (const lang of shipped) {
    const cat = catalogs[lang] ?? {};
    const cardinal = new Intl.PluralRules(lang).resolvedOptions().pluralCategories;
    for (const [id, msg] of Object.entries(cat)) {
      const err = checkMessage(msg, cardinal);
      if (err) errors.push(`${lang} ${id}: ${err}`);
      if (lang !== "en") {
        if (!(id in en)) {
          errors.push(`${lang} ${id}: not in English (a removed or misspelt key)`);
          continue;
        }
        const want = placeholders(en[id]).join(",");
        const got = placeholders(msg).join(",");
        if (want !== got) errors.push(`${lang} ${id}: placeholders {${got}} differ from English {${want}}`);
        const tagsWant = richTags(en[id]).join("");
        const tagsGot = richTags(msg).join("");
        if (tagsWant !== tagsGot) errors.push(`${lang} ${id}: markup ${tagsGot || "(none)"} differs from English ${tagsWant || "(none)"}`);
        const made = meta[lang]?.source?.[id];
        if (made !== (await englishHash(en[id]))) {
          errors.push(`${lang} ${id}: stale, English changed since it was translated (rerun i18n:translate)`);
        }
      }
    }
    if (lang === "en") continue;
    for (const id of Object.keys(en)) {
      if (!(id in cat)) {
        errors.push(
          id.endsWith(NEUTRAL_SUFFIX)
            ? `${lang} ${logical(id)}: English has a neutral variant, ${lang} has none`
            : `${lang} ${id}: missing`,
        );
      }
    }
  }
  if (usedIds) {
    for (const id of usedIds) if (!(id in en)) errors.push(`en ${id}: used in code, not in English`);
    for (const id of Object.keys(en)) {
      if (!usedIds.has(logical(id))) warnings.push(`en ${id}: nothing in the code names it`);
    }
  }
  return { errors, warnings };
}

/** Message ids the code names literally: `t("…")`, `useT()`'s `t("…")`, the runtime `t` imported as `tr`, a kept message `keep("…")` (`said.ts`), `<Trans id="…">`. */
export function idsInSource(source: string): string[] {
  const out: string[] = [];
  const re = /\b(?:t|tr|keep)\(\s*["'`]([a-z][\w-]*\.[\w.-]+)["'`]|<Trans[^>]*\bid=["']([a-z][\w-]*\.[\w.-]+)["']/g;
  for (const m of source.matchAll(re)) out.push(m[1] ?? m[2]);
  return out;
}
