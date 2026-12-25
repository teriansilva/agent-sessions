import { setupI18n, type Messages } from "@lingui/core";
import { expect, test } from "vitest";
import { compileCatalog } from "./catalogPlugin";
import { pseudoCatalog, pseudoText, PSEUDO_LOCALE } from "./pseudo";

test("text is accented, ~40 % longer, and wraps", () => {
  const out = pseudoText("Secure your deck");
  expect(out.startsWith("Šéçúŕé ýóúŕ ďéçķ ")).toBe(true);
  expect(out.length).toBeGreaterThanOrEqual(Math.round("Secure your deck".length * 1.3));
  expect(out).toMatch(/ ẋ{1,5}( ẋ{1,5})*$/);
});

test("placeholders, plurals and # survive; every message is bracketed", () => {
  const en = compileCatalog({
    hello: "Hello {name}",
    files: "{count, plural, one {# file} other {# files}}",
    plain: "Sessions",
  }) as Messages;
  const i18n = setupI18n({ locale: PSEUDO_LOCALE, messages: { [PSEUDO_LOCALE]: pseudoCatalog(en) } });
  expect(i18n._("hello", { name: "Ada" })).toMatch(/^\[Ĥéĺĺó ẋẋ Ada\]$/);
  expect(i18n._("files", { count: 3 })).toMatch(/^\[3 ƒíĺéš ẋẋ\]$/);
  expect(i18n._("files", { count: 1 })).toMatch(/^\[1 ƒíĺé ẋẋ\]$/);
  expect(i18n._("plain")).toMatch(/^\[Šéššíóñš ẋẋẋẋ\]$/);
});

test("the filler stays outside a tag that opens at the end of a text run", () => {
  const en = compileCatalog({ from: "From the workflow <0>{title}</0>" }) as Messages;
  const i18n = setupI18n({ locale: PSEUDO_LOCALE, messages: { [PSEUDO_LOCALE]: pseudoCatalog(en) } });
  expect(i18n._("from", { title: "Weekly" })).toMatch(/^\[Ƒŕóɱ ţĥé ŵóŕķƒĺóŵ ẋẋẋẋẋ ẋ <0>Weekly<\/0>\]$/);
});
