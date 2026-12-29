import type { ReactNode } from "react";

/** Inline formatter for MODEL-DERIVED text (#744) — the session brief's chronological recap, and
 *  (through `blockMarkup`) the NEEDS YOU last words and Ask's answers. It maps a deliberately tiny
 *  markdown subset onto React elements:
 *
 *    `**bold**`   → <strong>   (the step's leading action verb)
 *    `*italic*`   → <em>       (stress in a sentence — "what I *can't* do")
 *    `` `code` `` → <code>     (file names, commands, identifiers)
 *    `[label](url)` / a bare URL → <a> (http(s) / mailto targets only — see below)
 *
 *  Everything else stays a plain string. That is the whole design: there is NO html sink here —
 *  no `dangerouslySetInnerHTML`, no markdown library — so React's escaping still owns the output
 *  and any other markup the model emits (an image tag, a script tag, a heading) renders as the
 *  literal characters it is, exactly as the previous `white-space: pre-wrap` block did.
 *
 *  This matters because the recap is written by a model summarising a TRANSCRIPT — text the model
 *  doesn't control either. Prompt-injected markup in a session's output must never become live
 *  markup in the app's chrome, so the safe subset is enumerated rather than sanitised.
 *
 *  Tokens are single-line by construction (`[^*\n]` / `` [^`\n] ``): an unclosed `**` or backtick
 *  can't run away and swallow the rest of the recap.
 *
 *  Links are the one element that carries a target, and it is the house SAFE LINK rendering
 *  (#2685 — the same rule `components/structured/markdownTree.tsx` renders structured replies
 *  with): a `[label](url)` or a bare URL becomes an <a> only when the target is an `http:` /
 *  `https:` / `mailto:` URL with no space, quote, angle bracket, paren or backslash in it
 *  (trailing sentence punctuation stays outside a bare URL). It opens in a new tab with
 *  `rel="noopener noreferrer"` and its label is plain text. Any other target — `javascript:`,
 *  `data:`, a protocol-relative `//…`, anything unparseable — still renders as the literal
 *  characters, so injected text can't smuggle a live `javascript:` into the chrome. (Before
 *  #2685 the rule was narrower — only pages on `DOCS_HOME_URL` linked — which left every issue
 *  or PR an answer cites as raw `[title](url)` markdown.)
 *
 *  The link-shaped token is consumed WHOLE before it is judged: a refused `[label](…)` swallows
 *  its `(...)` content, so a malformed target (`[x](see https://evil)`, `[x](javascript:https://evil)`,
 *  an unclosed `[x](https://partial` mid-stream) can never leak a partial bare-URL anchor from
 *  inside it. A markdown image `![alt](url)` is not in the subset and stays literal. */
/** A link target: an `http(s)` / `mailto` scheme, then any run of URL characters that doesn't end
 *  in sentence punctuation. No whitespace, quotes, brackets, parens or backslashes. */
const SAFE_URL =
  String.raw`(?:https?://|mailto:)[^\s()<>"'\\[\]` +
  "`" +
  String.raw`]*[^\s()<>"'\\[\]` +
  "`" +
  String.raw`.,;:!?*_]`;
/** The whole `(...)` content of a link-shaped token must be this — anything else is refused. */
const SAFE_URL_RE = new RegExp(`^(?:${SAFE_URL})$`);
/** A label: anything but a newline or a bare `]`; `\]` is a literal bracket. */
const LABEL = String.raw`((?:[^\]\n]|\\\])+)`;
/** A closed `[label](target)` — group 1 the whole token, 2 the label, 3 the target. */
const LINK = String.raw`(\[${LABEL}\]\(([^)\n]*)\))`;
/** An UNCLOSED `[label](…` to the end of its line — group 4, kept literal (a streamed half-link
 *  must not flash a partial anchor before its `)` arrives). */
const OPEN = String.raw`(\[(?:[^\]\n]|\\\])+\]\([^)\n]*)`;
/** A bare URL — group 5. Trailing sentence punctuation stays outside it. */
const BARE = `(${SAFE_URL})`;
/** Belt and braces on top of the pattern: the parsed URL is http(s) or mailto, and for a
 *  `[label](…)` the whole target is the URL — no leftover characters either side. */
function safeHref(raw: string): string | null {
  if (!SAFE_URL_RE.test(raw)) return null;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" || u.protocol === "http:" || u.protocol === "mailto:"
      ? u.href
      : null;
  } catch {
    return null;
  }
}
const TOKEN = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g;
/** `*italic*` is flanked like CommonMark's: the opening star is followed by a non-space and the
 *  closing one preceded by one; the opening star follows no word character, star or `/`, and the
 *  closing one precedes no word character or star — so `2 * 3 * 4`, `a*b*c` and globs like
 *  `src/*.ts … lib/*.ts` stay literal. The flank before the opening star
 *  is CAPTURED (its own group) rather than looked behind: lookbehind is a SyntaxError on older Safari,
 *  and this module loads with the app shell. */
const ITALIC = /(^|[^\w*/])(\*[^\s*](?:[^*\n]*[^\s*])?\*)(?![\w*])/g;
const ANY = new RegExp(`${LINK}|${OPEN}|${BARE}|${TOKEN.source}|${ITALIC.source}`, "g");

export function inlineMarkup(text: string): ReactNode[] {
  // Walk the actual MATCHES rather than splitting and re-sniffing the pieces: a leftover plain
  // run can legitimately open and close with the same marker (`"**one\ntwo**"` — no match,
  // because the token can't cross the newline), and re-testing it with startsWith/endsWith would
  // wrongly promote it to an element. Only something the pattern matched becomes markup.
  const out: ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  for (const m of text.matchAll(ANY)) {
    // Groups: 1–3 a closed markdown link (token, label, target), 4 an unclosed link-shaped tail,
    // 5 a bare URL, 6 bold/code, 7–8 an italic (its flank, its token). An italic match starts at
    // its flank, which stays plain.
    const token = m[1] ?? m[4] ?? m[5] ?? m[6] ?? m[8];
    const at = m.index + (m[7] !== undefined ? m[7].length : 0);
    if (at > cursor) out.push(text.slice(cursor, at));
    if (m[1] !== undefined) {
      // A markdown link. A bare URL counts only on its own — after whitespace, an opening
      // bracket/quote or the start — never as the tail of some other URL
      // (`https://evil/?https://docs…`). Checked here, not looked behind: lookbehind is a
      // SyntaxError on older Safari. A markdown image `![alt](url)` is not in the subset.
      const image = at > 0 && text[at - 1] === "!";
      const href = image ? null : safeHref(m[3]);
      out.push(
        href ? (
          <a key={key++} href={href} target="_blank" rel="noopener noreferrer">
            {m[2].replace(/\\\]/g, "]")}
          </a>
        ) : (
          token
        ),
      );
    } else if (m[4] !== undefined) {
      out.push(token); // an unclosed link-shaped tail, literal
    } else if (m[5] !== undefined) {
      const standalone = at === 0 || /[\s(["'<]/.test(text[at - 1]);
      const href = standalone ? safeHref(m[5]) : null;
      out.push(
        href ? (
          <a key={key++} href={href} target="_blank" rel="noopener noreferrer">
            {token}
          </a>
        ) : (
          token
        ),
      );
    } else if (m[6] !== undefined) {
      out.push(
        token.startsWith("`") ? (
          <code key={key++}>{token.slice(1, -1)}</code>
        ) : (
          <strong key={key++}>{token.slice(2, -2)}</strong>
        ),
      );
    } else {
      // An italic can hold a code span (`*run `npm ci` first*`); its content has no star, so
      // only `code` can match inside.
      out.push(<em key={key++}>{inlineMarkup(token.slice(1, -1))}</em>);
    }
    cursor = at + token.length;
  }
  if (cursor < text.length) out.push(text.slice(cursor));
  return out;
}
