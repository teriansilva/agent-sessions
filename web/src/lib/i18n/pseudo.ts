/** The `en-XA` pseudo-locale (#2614 L0): English, accented, about 40 % longer and bracketed, so a
 *  real-browser sweep can see two things no unit test can: text that overflows its box when a
 *  language runs long (German runs 30–40 % longer), and text that never went through the catalog
 *  (it has no brackets). Built from the COMPILED English at runtime, so it ships no catalog files;
 *  this module is loaded only when the sweep asks for it (`PSEUDO_STORAGE_KEY`). */
import type { Messages } from "@lingui/core";

export const PSEUDO_LOCALE = "en-XA";

const ACCENTS: Record<string, string> = {
  a: "á", b: "ƀ", c: "ç", d: "ď", e: "é", f: "ƒ", g: "ğ", h: "ĥ", i: "í", j: "ĵ", k: "ķ", l: "ĺ",
  m: "ɱ", n: "ñ", o: "ó", p: "þ", q: "ǫ", r: "ŕ", s: "š", t: "ţ", u: "ú", v: "ṽ", w: "ŵ", x: "ẋ",
  y: "ý", z: "ž", A: "Á", B: "Ɓ", C: "Ç", D: "Ď", E: "É", F: "Ƒ", G: "Ğ", H: "Ĥ", I: "Í", J: "Ĵ",
  K: "Ķ", L: "Ĺ", M: "Ṁ", N: "Ñ", O: "Ó", P: "Þ", Q: "Ǫ", R: "Ŕ", S: "Š", T: "Ţ", U: "Ú", V: "Ṽ",
  W: "Ŵ", X: "Ẋ", Y: "Ý", Z: "Ž",
};

/** Accent a text run and lengthen it by ~40 % with filler words, which wrap like real text. */
export function pseudoText(text: string): string {
  const accented = [...text].map((c) => ACCENTS[c] ?? c).join("");
  const pad = Math.ceil(text.replace(/[^A-Za-z]/g, "").length * 0.4);
  if (!pad) return accented;
  const words: string[] = [];
  for (let left = pad; left > 0; left -= 5) words.push("ẋ".repeat(Math.min(5, left)));
  // the filler goes after the words, before any trailing space a placeholder follows, and before
  // a tag that opens around it (`… <0>{title}</0>`): the filler is never part of the tagged value
  const [, lead, core, trail] = /^(\s*)([\s\S]*?)(\s*(?:<\d+>\s*)*)$/.exec(accented)!;
  return `${lead}${core} ${words.join(" ")}${trail}`;
}

type Compiled = string | Compiled[] | { [k: string]: Compiled | number };

/** A compiled token list: text, "#", or an argument `[name]` / `[name, type, cases]`. */
function list(tokens: Compiled[]): Compiled[] {
  return tokens.map((t) => {
    if (typeof t === "string") return t === "#" ? t : pseudoText(t);
    if (Array.isArray(t) && t.length >= 3 && t[2] && typeof t[2] === "object") {
      const cases = t[2] as Record<string, Compiled | number>;
      const mapped = Object.fromEntries(
        Object.entries(cases).map(([k, v]) => [
          k,
          typeof v === "number" ? v : Array.isArray(v) ? list(v) : typeof v === "string" ? pseudoText(v) : v,
        ]),
      );
      return [t[0], t[1], mapped];
    }
    return t;
  });
}

/** One compiled message, pseudo-localised and bracketed. */
export function pseudoMessage(msg: unknown): unknown {
  const body = typeof msg === "string" ? [pseudoText(msg)] : Array.isArray(msg) ? list(msg as Compiled[]) : [msg as Compiled];
  return ["[", ...body, "]"];
}

export function pseudoCatalog(english: Messages): Messages {
  return Object.fromEntries(Object.entries(english).map(([id, m]) => [id, pseudoMessage(m)])) as Messages;
}
