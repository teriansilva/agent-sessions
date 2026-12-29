/** The ICU subset a catalog message may use (#2614), checked at build and by `i18n:check`.
 *
 *  Lingui's compiler is lenient: a message it cannot parse ships as its raw text, braces and all,
 *  and a plural without `other` compiles. The server's resolver (`src/agent_sessions/i18n.py`)
 *  implements only this subset. So every message is parsed strictly here, and refused unless it
 *  is plain text, `{name}`, `{n, plural, …}` with `#`, or `{x, select, …}`:
 *
 *  - every plural and select has an `other` case;
 *  - no `offset:`, no `selectordinal`, no formatter (`{n, number}`, `{d, date}`) — formatting is
 *    `lib/i18n/format.ts`'s, applied before the value reaches the message;
 *  - nothing nested INSIDE a plural's case (a plural inside a select is fine): `#` and `'#'`
 *    inside such nesting mean different things to different ICU parsers;
 *  - with `cardinal`, a plural's keys are exactly that language's categories (plus `=N`). */
import { parse, type Token } from "@messageformat/parser";

export function checkMessage(src: string, cardinal?: readonly string[]): string | null {
  let tokens: Token[];
  try {
    tokens = parse(src, { cardinal: [], ordinal: [] });
  } catch (e) {
    return (e as Error).message.split("\n")[0];
  }
  const walk = (ts: Token[], inPlural: boolean): string | null => {
    for (const tok of ts) {
      switch (tok.type) {
        case "content":
        case "argument":
        case "octothorpe":
          continue;
        case "function":
          return `{${tok.arg}, ${tok.key}} is a formatter; format the value before it reaches the message`;
        case "selectordinal":
          return `{${tok.arg}, selectordinal} is not supported`;
        case "plural":
        case "select": {
          if (inPlural) return `{${tok.arg}, ${tok.type}} is nested inside a plural`;
          if (tok.pluralOffset) return `{${tok.arg}, plural} uses offset`;
          const keys = tok.cases.map((c) => c.key);
          if (!keys.includes("other")) return `{${tok.arg}, ${tok.type}} has no "other" case`;
          if (tok.type === "plural" && cardinal) {
            const cats = keys.filter((k) => !k.startsWith("="));
            const missing = cardinal.filter((c) => !cats.includes(c));
            const extra = cats.filter((c) => !cardinal.includes(c));
            if (missing.length || extra.length) {
              return `{${tok.arg}, plural} needs exactly ${cardinal.join("/")}${
                missing.length ? `; missing ${missing.join("/")}` : ""
              }${extra.length ? `; has ${extra.join("/")}` : ""}`;
            }
          }
          for (const c of tok.cases) {
            const err = walk(c.tokens, tok.type === "plural");
            if (err) return err;
          }
          continue;
        }
        default:
          return "unsupported syntax";
      }
    }
    return null;
  };
  return walk(tokens, false);
}
