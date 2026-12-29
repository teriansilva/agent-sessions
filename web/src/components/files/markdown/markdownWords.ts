import ENGLISH from "./markdownWords.json";

/** The hosted Markdown renderer's own words (#2970): its code blocks, image placeholders and the
 *  remote-image notice. The renderer runs in the artifact sandbox without the i18n runtime (it can't
 *  load a catalog there), so the server's page carries them in the visitor's language
 *  (`routes/artifacts.py`, `markdown_words`, as `data-words` on `#md-source`), and the operator's
 *  file viewer passes its own from `useT()`. `{alt}` and `{host}` are left in each template for
 *  `fillWords`. Missing or malformed words are English: this file's JSON, which a test holds equal
 *  to `server.markdown.*` in the English catalog. */
export type MarkdownWords = Readonly<Record<keyof typeof ENGLISH, string>>;

export const ENGLISH_WORDS: MarkdownWords = ENGLISH;

/** The page's `data-words`, word by word over English: an unknown key, a non-string or a page from
 *  before the attribute changes nothing. */
export function readWords(raw: string | undefined | null): MarkdownWords {
  if (!raw) return ENGLISH_WORDS;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return ENGLISH_WORDS;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return ENGLISH_WORDS;
  const given = parsed as Record<string, unknown>;
  const out: Record<string, string> = { ...ENGLISH_WORDS };
  for (const key of Object.keys(ENGLISH_WORDS)) {
    const v = given[key];
    if (typeof v === "string" && v) out[key] = v;
  }
  return out as MarkdownWords;
}

/** A template with its `{alt}` / `{host}` filled in one pass, so a value is never read again. */
export function fillWords(template: string, values: { alt?: string; host?: string }): string {
  return template.replace(/\{(alt|host)\}/g, (_, k: "alt" | "host") => values[k] ?? "");
}
