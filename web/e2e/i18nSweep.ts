/** The language sweep's harness (#2614 L0): boot the app in the `en-XA` pseudo-locale and find
 *  (1) text that overflows its box (German runs 30–40 % longer than English) and (2) text that never
 *  went through the catalog (pseudo text is bracketed; plain English isn't). The L1 extraction PRs
 *  and the language waves run it over the screens they touch, on mobile 390 and desktop 1280. */
import type { Page } from "@playwright/test";

export const PSEUDO_STORAGE_KEY = "tr-pseudo-locale";

/** Every page this test opens boots in the pseudo-locale (set before any script runs). */
export async function usePseudoLocale(page: Page): Promise<void> {
  await page.addInitScript((key) => localStorage.setItem(key, "en-XA"), PSEUDO_STORAGE_KEY);
}

export interface Overflow {
  text: string;
  path: string;
  scrollWidth: number;
  clientWidth: number;
}

/** Elements under `root` whose own text is cut: wider than their box, without an intended
 *  ellipsis, visible, and not inside a horizontally scrolling container (which shows it on
 *  scroll). */
export function findOverflow(page: Page, root = "body"): Promise<Overflow[]> {
  return page.evaluate((sel) => {
    const out: { text: string; path: string; scrollWidth: number; clientWidth: number }[] = [];
    const scope = document.querySelector(sel);
    if (!scope) return out;
    const pathOf = (el: Element) => {
      const bits: string[] = [];
      for (let e: Element | null = el; e && e !== document.body && bits.length < 4; e = e.parentElement) {
        const id = e.getAttribute("data-testid");
        bits.unshift(id ? `[data-testid=${id}]` : e.tagName.toLowerCase());
      }
      return bits.join(" > ");
    };
    const scrolls = (el: Element) => {
      for (let e = el.parentElement; e; e = e.parentElement) {
        const ox = getComputedStyle(e).overflowX;
        if ((ox === "auto" || ox === "scroll") && e.scrollWidth > e.clientWidth) return true;
      }
      return false;
    };
    for (const el of scope.querySelectorAll<HTMLElement>("*")) {
      const own = [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim());
      if (!own || !el.checkVisibility?.()) continue;
      // A screen-reader-only label (the 1 px clipped box) is meant to have no visible width. A
      // `<legend>` keeps its own inline padding inside that box, so the clip is what says so.
      if (el.clientWidth <= 1 && el.clientHeight <= 1) continue;
      const cs = getComputedStyle(el);
      if (cs.clipPath === "inset(50%)") continue;
      if (cs.textOverflow === "ellipsis") continue;
      if (el.scrollWidth > el.clientWidth + 1 && cs.overflowX !== "visible" && !scrolls(el)) {
        out.push({ text: el.textContent!.trim().slice(0, 80), path: pathOf(el), scrollWidth: el.scrollWidth, clientWidth: el.clientWidth });
      } else if (cs.overflowX === "visible") {
        // visible overflow: the text spills past its box, measured against the box itself
        const r = document.createRange();
        r.selectNodeContents(el);
        const w = r.getBoundingClientRect().width;
        const box = el.getBoundingClientRect().width;
        if (box > 0 && w > box + 1 && cs.whiteSpace.startsWith("nowrap") && !scrolls(el)) {
          out.push({ text: el.textContent!.trim().slice(0, 80), path: pathOf(el), scrollWidth: Math.round(w), clientWidth: Math.round(box) });
        }
      }
    }
    return out;
  }, root);
}

/** Visible text under `root` outside any `[…]`: text the catalog never saw. A pseudo message is
 *  one bracketed span that may cross inline elements (`[Ĥéĺĺó <b>Ada</b>]`), so brackets are
 *  counted across the text nodes of each block (the nearest ancestor that isn't `display: inline`),
 *  in document order, and only the characters outside every span are checked: a translated
 *  message next to an untranslated tail or sibling still reports the tail. Numbers, symbols and
 *  `ignore` matches (user data, names, paths) don't count. */
export function findUntranslated(page: Page, root = "body", ignore: RegExp[] = []): Promise<string[]> {
  return page.evaluate(
    ({ sel, ignored }) => {
      const res = ignored.map(([source, flags]) => new RegExp(source, flags));
      const scope = document.querySelector(sel);
      if (!scope) return [];
      const out: string[] = [];
      const depth = new Map<Element, number>();
      const blockOf = (el: Element): Element => {
        for (let e: Element | null = el; e && e !== scope; e = e.parentElement) {
          if (getComputedStyle(e).display !== "inline") return e;
        }
        return scope;
      };
      const walker = document.createTreeWalker(scope, NodeFilter.SHOW_TEXT);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const el = n.parentElement;
        if (!el || el.closest("script,style")) continue;
        // Count brackets even in hidden text, so a hidden part can't unbalance the block.
        const block = blockOf(el);
        let d = depth.get(block) ?? 0;
        let outside = "";
        for (const ch of n.textContent ?? "") {
          if (ch === "[") d += 1;
          else if (ch === "]") d = Math.max(0, d - 1);
          else if (d === 0) outside += ch;
        }
        depth.set(block, d);
        if (!el.checkVisibility?.() || el.closest("[aria-hidden=true]")) continue;
        const text = outside.replace(/\s+/g, " ").trim();
        if (!/[A-Za-z]{2,}/.test(text)) continue;
        if (res.some((r) => r.test(text))) continue;
        out.push(text.slice(0, 80));
      }
      return [...new Set(out)];
    },
    // Each pattern crosses into the page as source AND flags: without `u`, `\p{L}` is no letter.
    { sel: root, ignored: ignore.map((r) => [r.source, r.flags] as [string, string]) },
  );
}
