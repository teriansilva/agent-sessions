/** The service worker's copy of the app's page (#2551 W1, the epic's cache contract).
 *
 *  The worker answers every SPA navigation from one precached page, so whatever that page says is
 *  what an installed app shows first, online and offline, until the bundle runs. The built
 *  `index.html` names BattleLab: its title, its link-preview tags, its icons. That is right for
 *  the network copy (the stock edition serves it as built, a custom brand gets it rewritten by
 *  the server, `brand_html.rebrand`), and wrong for a copy kept on a device whose instance may be
 *  renamed later. So the build writes a second page, `shell.html`, which names no product: an
 *  empty `<title>`, no link-preview tags and no icon links. The worker precaches that one and
 *  binds its navigation fallback to it, and `index.html` stays out of the precache.
 *
 *  Its inline theme-init script is byte for byte `index.html`'s, so the one CSP hash the server
 *  computes from `index.html` (`security_headers.inline_script_hashes`) covers both. That script
 *  paints the shell as the last brand this device saw (`tr-brand`) before the bundle runs; it does
 *  so only where the title is empty, which is only here. In the shell it sits last in the head,
 *  after the app's stylesheets, so the brand's accent sheet it adds comes after them and wins on
 *  equal specificity, as the server places it on a network page (`brand_html.rebrand`). The
 *  head is still being parsed then, so the sheet can block the first paint (`blocking="render"`).
 *
 *  Pure: `vite.config.ts` hands in the emitted `index.html`; `pwaShell.test.ts` pins the rules. */

export const SHELL_HTML = "shell.html";

const TITLE = /<title>[^<]*<\/title>/g;
/** One whole line holding a tag that names the product or its kit. */
const DROPPED: RegExp[] = [
  /^[ \t]*<meta (?:property|name)="(?:og|twitter):[a-z_]+"[^>]*>[ \t]*\r?\n/gm,
  /^[ \t]*<link rel="(?:icon|apple-touch-icon)"[^>]*>[ \t]*\r?\n/gm,
];
/** The head's one inline script (the theme-init), on its own lines. */
const INLINE_SCRIPT = /^[ \t]*<script>[\s\S]*?<\/script>[ \t]*\r?\n/gm;
/** An HTML comment (taken out after the script, so only those between tags are left). */
const COMMENT = /^[ \t]*<!--[\s\S]*?-->[ \t]*\r?\n/gm;

/** The inline scripts of a page (no `src`), verbatim: what a CSP hash is computed over. */
export function inlineScripts(html: string): string[] {
  return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1]);
}

/** `index.html` as the brand-neutral shell. Throws when the page doesn't have the shape this
 *  relies on (one title), so a changed `index.html` fails the build instead of shipping a shell
 *  that still names BattleLab. */
export function shellFromIndex(index: string): string {
  const titles = index.match(TITLE) ?? [];
  if (titles.length !== 1) throw new Error(`index.html: expected one <title>, found ${titles.length}`);
  const end = index.indexOf("</head>");
  if (end < 0) throw new Error("index.html: no </head>");
  let head = index.slice(0, end);
  const inline = head.match(INLINE_SCRIPT) ?? [];
  if (inline.length !== 1) throw new Error(`index.html: expected one inline script in the head, found ${inline.length}`);
  head = head.replace(INLINE_SCRIPT, "");
  // The head's comments describe the tags they sit above, and some are gone here.
  head = head.replace(TITLE, "<title></title>").replace(COMMENT, "");
  for (const re of DROPPED) head = head.replace(re, "");
  const script = inline[0].trim();
  const out = `${head.replace(/[ \t]*$/, "")}${head.endsWith("\n") ? "" : "\n"}    ${script}\n  ${index.slice(end)}`;
  if (inlineScripts(out).join("\0") !== inlineScripts(index).join("\0")) {
    throw new Error("shell.html: its inline scripts must stay byte for byte index.html's (one CSP hash)");
  }
  return out;
}
